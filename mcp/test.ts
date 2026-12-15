import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';

// The cleanup calls below go straight to the REST API (there is no delete-page
// MCP tool). Resolve the same local configuration the MCP server uses.
function readDevVars(): Record<string, string> {
  const file = path.resolve(process.cwd(), '.dev.vars');
  if (!fs.existsSync(file)) return {};

  const values: Record<string, string> = {};
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = line.trim().match(/^([A-Z0-9_]+)\s*=\s*(.*)$/);
    if (!m) continue;
    let value = m[2].trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    values[m[1]] = value;
  }
  return values;
}

function getApiConfig() {
  const devVars = readDevVars();
  return {
    url: (process.env.PARASTI_URL || devVars.PARASTI_URL || 'http://localhost:3000').replace(/\/+$/, ''),
    token: process.env.PARASTI_API_TOKEN || process.env.PARASTI_TOKEN || devVars.PARASTI_API_TOKEN || null,
    username: process.env.PARASTI_USERNAME || process.env.AUTH_USERNAME || devVars.AUTH_USERNAME || 'admin',
    password: process.env.PARASTI_PASSWORD || process.env.AUTH_PASSWORD || devVars.AUTH_PASSWORD || 'admin',
  };
}

// Login once; the rate limiter allows only 5 logins/min/IP, so the cleanup
// loop must reuse the token instead of calling the login endpoint per page.
let cachedApiToken: string | null = null;

async function getApiToken(): Promise<string> {
  if (cachedApiToken) return cachedApiToken;
  const cfg = getApiConfig();
  if (cfg.token) {
    cachedApiToken = cfg.token;
    return cachedApiToken;
  }

  const res = await fetch(`${cfg.url}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: cfg.username, password: cfg.password }),
  });
  if (!res.ok) {
    throw new Error(`Cleanup login failed (${res.status}): ${await res.text()}`);
  }
  const data = (await res.json()) as { token: string };
  cachedApiToken = data.token;
  return cachedApiToken;
}

async function deletePagePermanently(pageId: string): Promise<void> {
  const cfg = getApiConfig();
  const token = await getApiToken();
  const res = await fetch(`${cfg.url}/api/pages/${encodeURIComponent(pageId)}/permanent`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!res.ok) {
    throw new Error(`Cleanup failed for page ${pageId} (${res.status}): ${await res.text()}`);
  }
}

// Local calendar date as YYYY-MM-DD. toISOString() would shift the day for
// users east or west of UTC, so build it from the local parts.
function localDate(offsetDays = 0): string {
  const d = new Date();
  d.setDate(d.getDate() + offsetDays);
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function extractId(text: string): string | null {
  const match = text.match(/ID: ([0-9a-fA-F-]+)/);
  return match ? match[1] : null;
}

// Helper to communicate with the MCP server over stdio
async function runMcpSession() {
  console.log('Starting Parasti MCP test suite...\n');

  const npxCmd = process.platform === 'win32' ? 'npx.cmd' : 'npx';
  const child = spawn(npxCmd, ['tsx', 'mcp/index.ts'], {
    cwd: process.cwd(),
    stdio: ['pipe', 'pipe', 'inherit'],
    shell: true,
  });

  let messageId = 1;
  const pendingRequests = new Map<number, (res: any) => void>();
  let buffer = '';

  child.stdout.on('data', (data) => {
    buffer += data.toString();
    const lines = buffer.split('\n');
    buffer = lines.pop() || '';

    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const json = JSON.parse(line);
        if (json.id && pendingRequests.has(json.id)) {
          const resolve = pendingRequests.get(json.id)!;
          pendingRequests.delete(json.id);
          resolve(json);
        }
      } catch (e) {
        // ignore
      }
    }
  });

  function sendRequest(method: string, params: any = {}): Promise<any> {
    const id = messageId++;
    return new Promise((resolve) => {
      pendingRequests.set(id, resolve);
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }

  function sendNotification(method: string, params: any = {}) {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
  }

  async function callTool(name: string, args: any = {}): Promise<string> {
    const res = await sendRequest('tools/call', { name, arguments: args });
    const result = res.result;
    const text = result?.content?.[0]?.text || '';
    if (!result) throw new Error(`${name} returned no result`);
    if (result.isError) throw new Error(`${name} failed: ${text}`);
    return text;
  }

  // Pages created by this run are removed at the end via the REST API.
  const createdPageIds: string[] = [];

  // 1. Initialize
  const initRes = await sendRequest('initialize', {
    protocolVersion: '2024-11-05',
    capabilities: {},
    clientInfo: { name: 'test-suite', version: '1.0.0' },
  });
  console.log('[1/17] MCP server initialized:', initRes.result.serverInfo.name, 'v' + initRes.result.serverInfo.version);
  sendNotification('notifications/initialized');

  // 2. list_pages
  const listRes = await sendRequest('tools/call', {
    name: 'list_pages',
    arguments: {},
  });
  console.log('[2/17] list_pages executed successfully.');
  console.log('Current workspace pages:');
  console.log(listRes.result.content[0].text.split('\n').map((l: string) => '     ' + l).join('\n'));

  // 3. import_markdown with rich content
  console.log('\n[3/17] Creating rich page with H1, H2, table, code, tasks, and quotes...');
  const richMarkdown = `# Parasti Architecture Guide

> Parasti is a self-hosted, block-based open-source note-taking workspace.

---

## Core Features

Overview of implemented capabilities:

- [x] Local development with Express and SQLite
- [x] Production deployment on Cloudflare Pages and D1
- [x] Model Context Protocol (MCP) server for AI assistants
- [ ] Real-time multi-user collaboration

## Technical Comparison

| Feature | Local Dev | Cloudflare Prod |
| :--- | :--- | :--- |
| Server | Express 5 | Hono (Edge) |
| Database | SQLite 3 | Cloudflare D1 |
| Storage | Local file system | Cloudflare R2 |

## Code Example

\`\`\`typescript
export function welcome(user: string) {
  console.log(\`Welcome to Parasti, \${user}!\`);
}
\`\`\`

## KaTeX Math Equation

$$f(x) = \\int_{-\\infty}^{\\infty} \\hat{f}(\\xi)\\,e^{2 \\pi i \\xi x}\\,d\\xi$$
`;

  const importRes = await sendRequest('tools/call', {
    name: 'import_markdown',
    arguments: {
      title: 'Parasti Architecture Guide',
      markdown: richMarkdown,
    },
  });
  console.log('[3/17] import_markdown executed successfully.');
  console.log('Result:', importRes.result.content[0].text);

  // Extract created page ID
  const parentPageId = extractId(importRes.result.content[0].text);
  if (parentPageId) createdPageIds.push(parentPageId);

  // 4. import_markdown_file creating a nested subpage
  if (parentPageId) {
    console.log(`\n[4/17] Creating local file and importing as subpage under ID: ${parentPageId}...`);
    const tempFilePath = path.resolve(process.cwd(), 'mcp', 'sample_subpage.md');
    fs.writeFileSync(
      tempFilePath,
      `# MCP Internal Architecture

This is a **subpage** created from a local \`.md\` file on disk.

### Components:
1. **StdioServerTransport**: Bidirectional communication via JSON-RPC 2.0.
2. **Auto-authentication**: Automatic bearer token exchange and renewal.
3. **Shared Parser**: Deterministic Markdown conversion to Parasti blocks.
`,
      'utf8'
    );

    const importFileRes = await sendRequest('tools/call', {
      name: 'import_markdown_file',
      arguments: {
        filePath: tempFilePath,
        parentId: parentPageId,
      },
    });
    console.log('[4/17] import_markdown_file executed successfully.');
    console.log('Result:', importFileRes.result.content[0].text);

    const importedFilePageId = extractId(importFileRes.result.content[0].text);
    if (importedFilePageId) createdPageIds.push(importedFilePageId);

    // Clean up temporary file
    if (fs.existsSync(tempFilePath)) fs.unlinkSync(tempFilePath);
  }

  // 5. search_pages
  console.log('\n[5/17] Testing search_pages...');
  const searchRes = await sendRequest('tools/call', {
    name: 'search_pages',
    arguments: { query: 'Architecture' },
  });
  console.log('[5/17] search_pages executed successfully.');
  console.log('Result:', searchRes.result.content[0].text);

  // 6. get_page
  if (parentPageId) {
    console.log(`\n[6/17] Fetching page details via get_page...`);
    const getPageRes = await sendRequest('tools/call', {
      name: 'get_page',
      arguments: { pageId: parentPageId },
    });
    const parsedPage = JSON.parse(getPageRes.result.content[0].text);
    console.log(`[6/17] get_page executed. Title: "${parsedPage.title}", Block count: ${parsedPage.blocks?.length}`);
  }

  // 7. create_project
  console.log('\n[7/17] Testing create_project...');
  const projectTitle = `MCP Test Project ${Date.now()}`;
  const projectText = await callTool('create_project', { title: projectTitle, icon: '🧪' });
  const projectId = extractId(projectText);
  if (!projectId) throw new Error(`create_project did not return an ID: ${projectText}`);
  createdPageIds.push(projectId);
  console.log('[7/17] create_project executed successfully.');
  console.log('Result:', projectText);

  // 8. list_projects
  console.log('\n[8/17] Testing list_projects...');
  const projectsText = await callTool('list_projects');
  if (!projectsText.includes(projectId)) {
    throw new Error(`list_projects did not include the new project ${projectId}: ${projectsText}`);
  }
  console.log('[8/17] list_projects executed successfully and contains the new project.');

  // 9. create_page as a sub-page of the project
  console.log('\n[9/17] Testing create_page with parentId...');
  const subPageText = await callTool('create_page', {
    title: `MCP Test Subpage ${Date.now()}`,
    parentId: projectId,
  });
  const subPageId = extractId(subPageText);
  if (!subPageId) throw new Error(`create_page did not return an ID: ${subPageText}`);
  if (!subPageText.includes(`under parent ${projectId}`)) {
    throw new Error(`create_page did not report the parent: ${subPageText}`);
  }
  createdPageIds.push(subPageId);
  console.log('[9/17] create_page executed successfully.');
  console.log('Result:', subPageText);

  // 10. upload_image: append to the project page
  console.log('\n[10/17] Testing upload_image (append)...');
  const image1Path = path.resolve('/tmp/opencode', 'qa-image-1.png');
  const image2Path = path.resolve('/tmp/opencode', 'qa-image-2.png');
  const pngBytes = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAFgwJ/lK3Q6wAAAABJRU5ErkJggg==',
    'base64'
  );
  fs.writeFileSync(image1Path, pngBytes);
  fs.writeFileSync(image2Path, pngBytes);
  const uploadText = await callTool('upload_image', { filePath: image1Path, pageId: projectId });
  if (!uploadText.includes('as image block')) {
    throw new Error(`upload_image did not report a block: ${uploadText}`);
  }
  const imageBlockMatch = uploadText.match(/image block ([0-9a-f-]+)/);
  const imageFileMatch = uploadText.match(/\/api\/files\/([0-9a-f-]+)/);
  if (!imageBlockMatch || !imageFileMatch) {
    throw new Error(`upload_image response is missing IDs: ${uploadText}`);
  }
  const firstImageBlockId = imageBlockMatch[1];
  const imageFileId = imageFileMatch[1];
  console.log('[10/17] upload_image executed successfully.');
  console.log('Result:', uploadText);

  // 11. verify the block, then insert the second image after it
  console.log('\n[11/17] Testing upload_image placement with afterBlockId...');
  const pageWithImage = JSON.parse(await callTool('get_page', { pageId: projectId }));
  const firstImage = (pageWithImage.blocks || []).find((b: any) => b.id === firstImageBlockId);
  if (!firstImage || firstImage.type !== 'image' || firstImage.content !== imageFileId) {
    throw new Error(`get_page did not show the uploaded image block: ${JSON.stringify(firstImage)}`);
  }
  const uploadText2 = await callTool('upload_image', {
    filePath: image2Path,
    pageId: projectId,
    afterBlockId: firstImageBlockId,
    caption: 'Test caption',
  });
  const imageBlockMatch2 = uploadText2.match(/image block ([0-9a-f-]+)/);
  if (!imageBlockMatch2) {
    throw new Error(`upload_image did not report the second block: ${uploadText2}`);
  }
  const secondImageBlockId = imageBlockMatch2[1];
  const pageWithBoth = JSON.parse(await callTool('get_page', { pageId: projectId }));
  const ordered = pageWithBoth.blocks || [];
  const firstIndex = ordered.findIndex((b: any) => b.id === firstImageBlockId);
  const secondImage = ordered[firstIndex + 1];
  if (!secondImage || secondImage.id !== secondImageBlockId || secondImage.props?.caption !== 'Test caption') {
    throw new Error(`the second image was not inserted right after the first: ${JSON.stringify(ordered)}`);
  }
  const nextAfterSecond = ordered[firstIndex + 2];
  if (
    nextAfterSecond &&
    !(secondImage.position > ordered[firstIndex].position && secondImage.position < nextAfterSecond.position)
  ) {
    throw new Error(
      `the second image position is outside its neighbours: ${firstImage.position}, ${secondImage.position}, ${nextAfterSecond.position}`
    );
  }
  console.log('[11/17] upload_image placement verified.');

  // 12. negative: unknown page
  console.log('\n[12/17] Testing upload_image with an unknown pageId...');
  let rejectedUnknownPage = false;
  try {
    await callTool('upload_image', { filePath: image1Path, pageId: '00000000-0000-4000-8000-000000000000' });
  } catch (err: any) {
    rejectedUnknownPage = String(err.message).includes('tidak ditemukan');
  }
  if (!rejectedUnknownPage) throw new Error('upload_image accepted an unknown pageId');
  console.log('[12/17] upload_image rejected the unknown page as expected.');

  // 13. create_event
  console.log('\n[13/17] Testing create_event...');
  const today = localDate(0);
  const inSevenDays = localDate(7);
  const eventTitle = `MCP Test Event ${Date.now()}`;
  const eventText = await callTool('create_event', {
    title: eventTitle,
    event_date: today,
    start_time: '09:00',
    end_time: '09:30',
  });
  const eventId = extractId(eventText);
  if (!eventId) throw new Error(`create_event did not return an ID: ${eventText}`);
  console.log('[13/17] create_event executed successfully.');
  console.log('Result:', eventText);

  // 14. list_events over today .. +7 days
  console.log('\n[14/17] Testing list_events over today..+7 days...');
  const eventsText = await callTool('list_events', { from: today, to: inSevenDays });
  if (!eventsText.includes(eventId)) {
    throw new Error(`list_events did not include the new event ${eventId}: ${eventsText}`);
  }
  console.log('[14/17] list_events executed successfully and contains the new event.');

  // 15. update_event
  console.log('\n[15/17] Testing update_event...');
  const updatedTitle = `${eventTitle} updated`;
  const updateText = await callTool('update_event', {
    eventId,
    title: updatedTitle,
    event_date: today,
    start_time: '09:00',
    end_time: '09:30',
  });
  if (!updateText.includes(updatedTitle)) {
    throw new Error(`update_event did not report the new title: ${updateText}`);
  }
  console.log('[15/17] update_event executed successfully.');
  console.log('Result:', updateText);

  // 16. delete_event
  console.log('\n[16/17] Testing delete_event...');
  const deleteText = await callTool('delete_event', { eventId });
  if (!deleteText.includes('"success":true')) {
    throw new Error(`delete_event did not confirm success: ${deleteText}`);
  }
  console.log('[16/17] delete_event executed successfully.');
  console.log('Result:', deleteText);

  // 16b. list_tasks with a due-date range (from/to)
  console.log('\n[16b/17] Testing list_tasks with from/to range...');
  const inTwoDays = localDate(2);
  const taskTitle = `MCP Range Task ${Date.now()}`;
  const taskText = await callTool('create_task', { title: taskTitle, due_date: inTwoDays });
  if (!taskText.includes(taskTitle)) {
    throw new Error(`create_task did not confirm the task: ${taskText}`);
  }
  const rangeText = await callTool('list_tasks', { from: today, to: inSevenDays });
  if (!rangeText.includes(taskTitle)) {
    throw new Error(`list_tasks range did not include the task: ${rangeText}`);
  }
  console.log('[16b/17] list_tasks range includes the task created for +2 days.');

  // 16c. negative: a range with only one bound must be rejected by the tool,
  // not passed through to a guaranteed 400 from the API.
  console.log('\n[16c/17] Testing list_tasks with a one-bound range...');
  let rejectedOneBound = false;
  try {
    const oneBound = await callTool('list_tasks', { from: today });
    rejectedOneBound = oneBound.includes('Provide both "from" and "to"');
  } catch (err: any) {
    rejectedOneBound = String(err.message).includes('Provide both "from" and "to"');
  }
  if (!rejectedOneBound) throw new Error('list_tasks accepted a one-bound range');
  console.log('[16c/17] list_tasks rejected the one-bound range as expected.');

  // 16d. remove the task created for the range test
  const createdTaskId = /ID: ([0-9a-f-]+)/.exec(taskText)?.[1];
  if (createdTaskId) {
    await callTool('delete_task', { id: createdTaskId });
  }

  // 16e. update_page, update_block, delete_block, delete_page (soft)
  console.log('\n[16e/17] Testing update_page / update_block / delete_block / delete_page...');
  const scratchPageText = await callTool('import_markdown', {
    title: `MCP Edit/Delete Scratch ${Date.now()}`,
    markdown: '# Scratch Page\n\nFirst paragraph to delete.\n\n- [ ] Todo to edit\n',
  });
  const scratchPageId = extractId(scratchPageText);
  if (!scratchPageId) throw new Error(`import_markdown did not return an ID: ${scratchPageText}`);
  createdPageIds.push(scratchPageId);

  const scratchPage = JSON.parse(await callTool('get_page', { pageId: scratchPageId }));
  const scratchBlocks: any[] = scratchPage.blocks || [];
  const paragraphBlock = scratchBlocks.find((b: any) => b.type === 'paragraph' && b.content.includes('First paragraph'));
  const todoBlock = scratchBlocks.find((b: any) => b.type === 'todo');
  if (!paragraphBlock || !todoBlock) {
    throw new Error(`import_markdown did not produce the expected blocks: ${JSON.stringify(scratchBlocks)}`);
  }

  const updatedBlockText = await callTool('update_block', {
    blockId: todoBlock.id,
    content: 'Todo was edited by MCP',
    checked: true,
  });
  if (!updatedBlockText.includes(todoBlock.id)) {
    throw new Error(`update_block did not confirm the block: ${updatedBlockText}`);
  }
  const afterBlockEdit = JSON.parse(await callTool('get_page', { pageId: scratchPageId }));
  const editedTodo = (afterBlockEdit.blocks || []).find((b: any) => b.id === todoBlock.id);
  if (!editedTodo || editedTodo.checked !== true || editedTodo.content !== 'Todo was edited by MCP') {
    throw new Error(`update_block did not persist: ${JSON.stringify(editedTodo)}`);
  }

  await callTool('delete_block', { blockId: paragraphBlock.id });
  const afterBlockDelete = JSON.parse(await callTool('get_page', { pageId: scratchPageId }));
  if ((afterBlockDelete.blocks || []).some((b: any) => b.id === paragraphBlock.id)) {
    throw new Error('delete_block did not remove the paragraph');
  }

  const updatedPageText = await callTool('update_page', {
    pageId: scratchPageId,
    title: `MCP Edit/Delete Scratch (renamed)`,
    icon: '📝',
    fullWidth: true,
    cover: '',
    isFavorite: true,
  });
  if (!updatedPageText.includes('(renamed)')) {
    throw new Error(`update_page did not report the new title: ${updatedPageText}`);
  }
  const afterPageEdit = JSON.parse(await callTool('get_page', { pageId: scratchPageId }));
  if (
    afterPageEdit.title !== 'MCP Edit/Delete Scratch (renamed)' ||
    afterPageEdit.icon !== '📝' ||
    afterPageEdit.full_width !== true ||
    afterPageEdit.cover !== null ||
    afterPageEdit.is_favorite !== true
  ) {
    throw new Error(`update_page did not persist: ${JSON.stringify({
      title: afterPageEdit.title,
      icon: afterPageEdit.icon,
      full_width: afterPageEdit.full_width,
      cover: afterPageEdit.cover,
      is_favorite: afterPageEdit.is_favorite,
    })}`);
  }

  let getDeletedFailed = false;
  try {
    await callTool('delete_page', { pageId: scratchPageId });
    await callTool('get_page', { pageId: scratchPageId });
  } catch (err: any) {
    getDeletedFailed = String(err.message).includes('404');
  }
  if (!getDeletedFailed) throw new Error('delete_page (soft) did not take the page out of get_page');
  console.log('[16e/17] update_page, update_block, delete_block and delete_page (soft) verified.');

  // 16f. labels: labelIds on create/update, set_labels, and clear via []
  console.log('\n[16f/17] Testing labelIds parameters and set_labels...');
  const labelName = `MCP Label ${Date.now()}`;
  let labelId = '';
  try {
    const created = await callTool('create_label', { name: labelName, color: 'biru' });
    labelId = extractId(created) || '';
    if (!labelId || !created.includes('color: biru')) {
      throw new Error(`create_label returned unexpected output: ${created}`);
    }
    let duplicateRejected = false;
    try {
      await callTool('create_label', { name: labelName.toUpperCase() });
    } catch (err: any) {
      duplicateRejected = String(err.message).includes('already exists') || String(err.message).includes('409');
    }
    if (!duplicateRejected) throw new Error('create_label accepted a duplicate name');

    const labeledTaskText = await callTool('create_task', {
      title: `MCP Labeled Task ${Date.now()}`,
      due_date: localDate(1),
      labelIds: [labelId],
    });
    const labeledTaskId = extractId(labeledTaskText);
    if (!labeledTaskId) throw new Error(`create_task with labelIds returned no ID: ${labeledTaskText}`);
    const tasksJson = JSON.parse(await callTool('list_tasks', { due: 'all' }));
    const createdTask = (tasksJson.tasks as Array<{ id: string; labels?: Array<{ id: string }> }>).find(t => t.id === labeledTaskId);
    if (!createdTask || !(createdTask.labels || []).some(l => l.id === labelId)) {
      throw new Error(`create_task labelIds did not persist: ${JSON.stringify(createdTask)}`);
    }

    const created2 = await callTool('create_label', { name: `${labelName} B` });
    const labelId2 = extractId(created2) || '';
    if (!labelId2) throw new Error(`second create_label returned no ID: ${created2}`);
    try {
      // add_labels keeps the old label (labelId) and adds labelId2; adding labelId2 again is a no-op.
      await callTool('add_labels', { itemType: 'task', itemId: labeledTaskId, labelIds: [labelId2] });
      await callTool('add_labels', { itemType: 'task', itemId: labeledTaskId, labelIds: [labelId2] });
      const tasksAfterAdd = JSON.parse(await callTool('list_tasks', { due: 'all' }));
      const taskWithTwo = (tasksAfterAdd.tasks as Array<{ id: string; labels?: Array<{ id: string }> }>).find(t => t.id === labeledTaskId);
      const ids = (taskWithTwo?.labels || []).map(l => l.id).sort();
      if (ids.length !== 2 || !ids.includes(labelId) || !ids.includes(labelId2)) {
        throw new Error(`add_labels did not keep/add labels exactly once: ${JSON.stringify(ids)}`);
      }
    } finally {
      await fetch(`${getApiConfig().url}/api/labels/${encodeURIComponent(labelId2)}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${await getApiToken()}` },
      });
    }

    await callTool('set_labels', { itemType: 'task', itemId: labeledTaskId, labelIds: [] });
    const tasksAfterClear = JSON.parse(await callTool('list_tasks', { due: 'all' }));
    const clearedTask = (tasksAfterClear.tasks as Array<{ id: string; labels?: unknown[] }>).find(t => t.id === labeledTaskId);
    if (clearedTask?.labels?.length !== 0) {
      throw new Error(`set_labels with [] did not clear labels: ${JSON.stringify(clearedTask)}`);
    }
    await callTool('delete_task', { id: labeledTaskId });
    console.log('[16f/17] labelIds on create/update and set_labels verified.');
  } finally {
    if (labelId) {
      await fetch(`${getApiConfig().url}/api/labels/${encodeURIComponent(labelId)}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${await getApiToken()}` },
      });
    }
  }

  // 17. Remove the pages created by this run (cascade: subpages and uploads too)
  console.log('\n[17/17] Cleaning up test pages...');
  for (const pageId of [...createdPageIds].reverse()) {
    await deletePagePermanently(pageId);
  }
  for (const imagePath of [image1Path, image2Path]) {
    if (fs.existsSync(imagePath)) fs.unlinkSync(imagePath);
  }
  console.log(`[17/17] Removed ${createdPageIds.length} test pages.`);

  console.log('\nAll MCP test cases completed successfully.');
  child.kill();
  process.exit(0);
}

runMcpSession().catch((err) => {
  console.error('Error during test execution:', err);
  process.exit(1);
});
