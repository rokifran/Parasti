#!/usr/bin/env node
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import * as fs from 'node:fs';
import * as path from 'node:path';

// Read config from env or .dev.vars
function getEnvConfig() {
  const env = process.env;
  let url = env.PARASTI_URL || 'http://localhost:3000';
  let apiToken = env.PARASTI_API_TOKEN || env.PARASTI_TOKEN;
  let username = env.PARASTI_USERNAME || env.AUTH_USERNAME;
  let password = env.PARASTI_PASSWORD || env.AUTH_PASSWORD;

  if (!apiToken && (!username || !password)) {
    const searchPaths = [
      path.resolve(process.cwd(), '.dev.vars'),
      path.resolve(process.cwd(), '.env'),
      path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Z]:)/, '$1')), '..', '.dev.vars'),
      path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Z]:)/, '$1')), '..', '.env'),
    ];
    for (const p of searchPaths) {
      if (fs.existsSync(p)) {
        const text = fs.readFileSync(p, 'utf8');
        for (const line of text.split(/\r?\n/)) {
          const trimmed = line.trim();
          if (!trimmed || trimmed.startsWith('#')) continue;
          const m = trimmed.match(/^([A-Z0-9_]+)\s*=\s*(.*)$/);
          if (!m) continue;
          const [, k, vRaw] = m;
          let v = vRaw.trim();
          if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
            v = v.slice(1, -1);
          }
          if (k === 'PARASTI_API_TOKEN' && !apiToken) apiToken = v;
          if (k === 'AUTH_USERNAME' && !username) username = v;
          if (k === 'AUTH_PASSWORD' && !password) password = v;
          if (k === 'PARASTI_URL' && env.PARASTI_URL === undefined) url = v;
        }
      }
    }
  }

  return {
    url: url.replace(/\/+$/, ''),
    apiToken: apiToken || null,
    username: username || 'admin',
    password: password || 'admin',
  };
}

const config = getEnvConfig();
let cachedToken: string | null = config.apiToken;
let tokenExpiresAt = config.apiToken ? Infinity : 0;

// PARASTI_API_TOKEN wins when present: each account has its own token and only
// sees its owner's data. The username/password path stays as a fallback for
// local runs that have not created a token yet.
async function getAuthToken(): Promise<string> {
  if (config.apiToken) {
    return config.apiToken;
  }

  const now = Date.now();
  if (cachedToken && tokenExpiresAt > now + 60000) {
    return cachedToken;
  }

  const res = await fetch(`${config.url}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      username: config.username,
      password: config.password,
    }),
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Parasti authentication failed (${res.status}): ${errText}`);
  }

  const data = (await res.json()) as { token: string; expiresAt?: number };
  cachedToken = data.token;
  tokenExpiresAt = data.expiresAt ? data.expiresAt * 1000 : now + 24 * 60 * 60 * 1000;
  return cachedToken;
}

async function apiRequest<T>(endpoint: string, options: RequestInit = {}): Promise<T> {
  let token = await getAuthToken();
  const headers = new Headers(options.headers);
  headers.set('Authorization', `Bearer ${token}`);
  if (options.body && typeof options.body === 'string' && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }

  let res = await fetch(`${config.url}${endpoint}`, {
    ...options,
    headers,
  });

  // Retry once if token expired
  if (res.status === 401) {
    cachedToken = null;
    token = await getAuthToken();
    headers.set('Authorization', `Bearer ${token}`);
    res = await fetch(`${config.url}${endpoint}`, {
      ...options,
      headers,
    });
  }

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Parasti API error [${res.status}] ${endpoint}: ${text}`);
  }

  return (await res.json()) as T;
}

// Label IDs go straight to the REST API, which replaces the whole set.
const labelIdsParam = z
  .array(z.string())
  .max(20)
  .optional()
  .describe('Label IDs from list_labels (max 20). Replaces the whole label set; pass [] to clear. Omit to keep the current labels (on create: no labels).');

function labelErrorHint(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  return message.includes('Label not found') ? '. Run list_labels to get valid label IDs.' : '';
}

async function setPageLabels(pageId: string, labelIds: string[]): Promise<void> {
  await apiRequest(`/api/pages/${encodeURIComponent(pageId)}`, {
    method: 'PUT',
    body: JSON.stringify({ label_ids: labelIds }),
  });
}

async function currentItemLabels(itemType: 'page' | 'task' | 'event', itemId: string): Promise<{ id: string }[]> {
  if (itemType === 'page') {
    const res = await apiRequest<{ page: { labels?: { id: string }[] } }>(`/api/pages/${encodeURIComponent(itemId)}`);
    return res.page.labels || [];
  }
  if (itemType === 'task') {
    const res = await apiRequest<{ tasks: { id: string; labels?: { id: string }[] }[] }>('/api/tasks?due=all&status=all');
    const task = (res.tasks || []).find(t => t.id === itemId);
    if (!task) throw new Error('Task not found');
    return task.labels || [];
  }
  const res = await apiRequest<{ events: { id: string; labels?: { id: string }[] }[] }>('/api/events');
  const event = (res.events || []).find(e => e.id === itemId);
  if (!event) throw new Error('Event not found');
  return event.labels || [];
}

async function applyItemLabels(itemType: 'page' | 'task' | 'event', itemId: string, labelIds: string[]): Promise<void> {
  if (itemType === 'page') {
    await setPageLabels(itemId, labelIds);
  } else if (itemType === 'task') {
    await apiRequest(`/api/tasks/${encodeURIComponent(itemId)}`, {
      method: 'PATCH',
      body: JSON.stringify({ label_ids: labelIds }),
    });
  } else {
    // PUT /events/:id is a full replace, so read the current event first.
    const res = await apiRequest<{ events: any[] }>('/api/events');
    const event = (res.events || []).find(e => e.id === itemId);
    if (!event) throw new Error('Event not found');
    await apiRequest(`/api/events/${encodeURIComponent(itemId)}`, {
      method: 'PUT',
      body: JSON.stringify({
        title: event.title,
        event_date: event.event_date,
        start_time: event.start_time,
        end_time: event.end_time,
        label_ids: labelIds,
      }),
    });
  }
}

// Supported image types for upload_image. The server stores the multipart
// part's MIME type, and the UI picks an image block from it.
const IMAGE_MIME_TYPES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.bmp': 'image/bmp',
  '.avif': 'image/avif',
};

const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;

interface UploadedFile {
  id: string;
  name: string;
  mime_type: string;
  size: number;
  page_id?: string | null;
  created_at?: string;
  url: string;
}

// POST /api/files/upload is multipart, which the JSON-only apiRequest cannot
// send. Auth still comes from getAuthToken, and a 401 retries once like above.
async function uploadFile(filePath: string, pageId: string | null): Promise<UploadedFile> {
  const resolved = path.resolve(filePath);
  if (!fs.existsSync(resolved)) {
    throw new Error(`File not found: ${filePath}`);
  }

  const ext = path.extname(resolved).toLowerCase();
  const mime = IMAGE_MIME_TYPES[ext];
  if (!mime) {
    throw new Error(`Unsupported image type: ${ext || '(no extension)'}`);
  }

  const bytes = fs.readFileSync(resolved);
  if (bytes.length > MAX_UPLOAD_BYTES) {
    throw new Error('File too large (max 25MB)');
  }

  const buildForm = () => {
    const form = new FormData();
    form.append('file', new Blob([bytes], { type: mime }), path.basename(resolved));
    if (pageId) form.append('page_id', pageId);
    return form;
  };

  const send = async () => {
    const token = await getAuthToken();
    return fetch(`${config.url}/api/files/upload`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: buildForm(),
    });
  };

  let res = await send();
  if (res.status === 401) {
    cachedToken = null;
    res = await send();
  }

  if (!res.ok) {
    throw new Error(`Parasti API error [${res.status}] /api/files/upload: ${await res.text()}`);
  }

  const data = (await res.json()) as { file: UploadedFile };
  return data.file;
}

// Same insertion rules as src/utils/blockTree.ts positionBetween, so images
// land where the editor itself would put them.
function positionBetween(prev?: number, next?: number): number {
  if (prev === undefined && next === undefined) return 1000;
  if (prev === undefined) return next! - 1000;
  if (next === undefined) return prev + 1000;
  return (prev + next) / 2;
}

// Create MCP server instance
const packageVersion = (() => {
  for (const rel of ['./package.json', '../package.json']) {
    try {
      return JSON.parse(fs.readFileSync(new URL(rel, import.meta.url), 'utf8')).version as string;
    } catch {
      // Try the next location (source vs compiled dist/).
    }
  }
  return '0.0.0';
})();

const server = new McpServer({
  name: 'parasti-mcp',
  version: packageVersion,
});

// Tool: import_markdown
server.tool(
  'import_markdown',
  'Import raw Markdown content into Parasti as a new page with parsed blocks.',
  {
    markdown: z.string().describe('The markdown content to import'),
    title: z.string().optional().describe('Optional title for the page. If omitted, will be extracted from the first # H1 header or titled "Untitled"'),
    parentId: z.string().optional().describe('Optional parent page ID to nest this page under. Omit for root level.'),
  },
  async ({ markdown, title, parentId }) => {
    try {
      const res = await apiRequest<{ page: any }>('/api/pages/import', {
        method: 'POST',
        body: JSON.stringify({
          markdown,
          title: title || undefined,
          parent_id: parentId || null,
        }),
      });

      const page = res.page;
      return {
        content: [
          {
            type: 'text',
            text: `Successfully created page "${page.title}" (ID: ${page.id}) in Parasti with ${page.blocks?.length || 0} blocks.\nView at: ${config.url}/page/${page.id}`,
          },
        ],
      };
    } catch (err: any) {
      return {
        isError: true,
        content: [{ type: 'text', text: `Failed to import markdown: ${err.message}` }],
      };
    }
  }
);

// Tool: import_markdown_file
server.tool(
  'import_markdown_file',
  'Read a local .md file and import it into Parasti as a new page.',
  {
    filePath: z.string().describe('Absolute or relative path to the .md file'),
    title: z.string().optional().describe('Optional title for the page. If omitted, uses the filename without extension or first header.'),
    parentId: z.string().optional().describe('Optional parent page ID to nest under. Omit for root level.'),
  },
  async ({ filePath, title, parentId }) => {
    try {
      const resolved = path.resolve(filePath);
      if (!fs.existsSync(resolved)) {
        return {
          isError: true,
          content: [{ type: 'text', text: `File not found: ${filePath}` }],
        };
      }

      const content = fs.readFileSync(resolved, 'utf8');
      const inferredTitle = title || path.basename(resolved, path.extname(resolved));

      const res = await apiRequest<{ page: any }>('/api/pages/import', {
        method: 'POST',
        body: JSON.stringify({
          markdown: content,
          title: inferredTitle,
          parent_id: parentId || null,
        }),
      });

      const page = res.page;
      return {
        content: [
          {
            type: 'text',
            text: `Successfully imported file "${path.basename(resolved)}" as page "${page.title}" (ID: ${page.id}) with ${page.blocks?.length || 0} blocks.\nView at: ${config.url}/page/${page.id}`,
          },
        ],
      };
    } catch (err: any) {
      return {
        isError: true,
        content: [{ type: 'text', text: `Failed to import markdown file: ${err.message}` }],
      };
    }
  }
);

// Tool: list_pages
server.tool(
  'list_pages',
  'List all pages in Parasti workspace to inspect the hierarchy and obtain page IDs.',
  {},
  async () => {
    try {
      const res = await apiRequest<{ pages: any[] }>('/api/pages');
      const pages = res.pages || [];
      if (pages.length === 0) {
        return {
          content: [{ type: 'text', text: 'No pages found in the workspace.' }],
        };
      }

      const lines = pages.map((p) => {
        const icon = p.icon || '📄';
        const projectTag = p.is_project ? ' [project]' : '';
        const parentInfo = p.parent_id ? ` (parent: ${p.parent_id})` : ' (root)';
        return `- ${icon} [${p.title}] (ID: ${p.id})${projectTag}${parentInfo}`;
      });

      return {
        content: [
          {
            type: 'text',
            text: `Workspace pages (${pages.length}):\n${lines.join('\n')}`,
          },
        ],
      };
    } catch (err: any) {
      return {
        isError: true,
        content: [{ type: 'text', text: `Failed to list pages: ${err.message}` }],
      };
    }
  }
);

// Tool: search_pages
server.tool(
  'search_pages',
  'Search page titles, block contents and label names in Parasti.',
  {
    query: z.string().describe('Search query string'),
  },
  async ({ query }) => {
    try {
      const res = await apiRequest<{ results: any[] }>(`/api/search?q=${encodeURIComponent(query)}`);
      const results = res.results || [];
      if (results.length === 0) {
        return {
          content: [{ type: 'text', text: `No results found for "${query}".` }],
        };
      }

      const formatted = results.map((r) => {
        if (r.match_type === 'label') {
          return `- [Label: ${r.title || 'Untitled'}] (Label ID: ${r.id})`;
        }
        const kind = r.match_type === 'block'
          ? (r.block_type ? `block ${r.block_type}` : 'block')
          : 'page';
        const pageId = r.page_id ? `, Page ID: ${r.page_id}` : '';
        return `- [${r.title || 'Untitled'}] (${kind}${pageId})\n  Match: ${r.snippet || ''}`;
      });

      return {
        content: [
          {
            type: 'text',
            text: `Search results for "${query}" (${results.length}):\n\n${formatted.join('\n\n')}`,
          },
        ],
      };
    } catch (err: any) {
      return {
        isError: true,
        content: [{ type: 'text', text: `Failed to search pages: ${err.message}` }],
      };
    }
  }
);

// Tool: get_page
server.tool(
  'get_page',
  'Get details and blocks of a specific page by ID.',
  {
    pageId: z.string().describe('ID of the page to retrieve'),
  },
  async ({ pageId }) => {
    try {
      const res = await apiRequest<{ page: any }>(`/api/pages/${pageId}`);
      const page = res.page;
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(page, null, 2),
          },
        ],
      };
    } catch (err: any) {
      return {
        isError: true,
        content: [{ type: 'text', text: `Failed to get page: ${err.message}` }],
      };
    }
  }
);

// Tool: create_event
server.tool(
  'create_event',
  'Create a calendar event in Parasti. Times are wall-clock HH:MM strings; omit both for an all-day event.',
  {
    title: z.string().describe('Event title'),
    event_date: z.string().describe('Event date in YYYY-MM-DD format'),
    start_time: z.string().optional().describe('Start time in HH:MM (24h). Omit for an all-day event.'),
    end_time: z.string().optional().describe('End time in HH:MM (24h). Omit for an all-day event.'),
    labelIds: labelIdsParam,
  },
  async ({ title, event_date, start_time, end_time, labelIds }) => {
    try {
      const res = await apiRequest<{ event: any }>('/api/events', {
        method: 'POST',
        body: JSON.stringify({
          title,
          event_date,
          start_time: start_time?.trim() || null,
          end_time: end_time?.trim() || null,
          ...(labelIds !== undefined ? { label_ids: labelIds } : {}),
        }),
      });

      const event = res.event;
      const time = event.start_time
        ? event.end_time
          ? `${event.start_time}-${event.end_time}`
          : event.start_time
        : 'all-day';
      return {
        content: [
          {
            type: 'text',
            text: `Created event "${event.title}" on ${event.event_date} at ${time} (ID: ${event.id})`,
          },
        ],
      };
    } catch (err: any) {
      return {
        isError: true,
          content: [{ type: 'text', text: `Failed to create event: ${err.message}${labelErrorHint(err)}` }],
      };
    }
  }
);

// Tool: list_events
server.tool(
  'list_events',
  'List calendar events in Parasti. Provide both from and to (YYYY-MM-DD) to filter a date range, or omit both to list every event. Output includes each event\'s label names.',
  {
    from: z.string().optional().describe('Start date of the range, inclusive, in YYYY-MM-DD format. Requires to.'),
    to: z.string().optional().describe('End date of the range, inclusive, in YYYY-MM-DD format. Requires from.'),
  },
  async ({ from, to }) => {
    try {
      const hasFrom = Boolean(from && from.trim());
      const hasTo = Boolean(to && to.trim());
      // The API rejects a range with only one bound, so ask for both instead of
      // passing through a guaranteed 400.
      if (hasFrom !== hasTo) {
        return {
          isError: true,
          content: [{ type: 'text', text: 'Provide both "from" and "to" (YYYY-MM-DD), or omit both to list every event.' }],
        };
      }

      const query = hasFrom
        ? `?from=${encodeURIComponent(from!.trim())}&to=${encodeURIComponent(to!.trim())}`
        : '';
      const res = await apiRequest<{ events: any[] }>(`/api/events${query}`);
      const events = res.events || [];
      if (events.length === 0) {
        return {
          content: [{ type: 'text', text: 'No events found.' }],
        };
      }

      const lines = events.map((e) => {
        const time = e.start_time
          ? e.end_time
            ? `${e.start_time}-${e.end_time}`
            : e.start_time
          : 'all-day';
        const labels = (e.labels || []).map((l: { name: string }) => l.name);
        const labelSuffix = labels.length ? ` [${labels.join(', ')}]` : '';
        return `- ${e.event_date} ${time} ${e.title}${labelSuffix} (ID: ${e.id})`;
      });

      return {
        content: [
          {
            type: 'text',
            text: `Events (${events.length}):\n${lines.join('\n')}`,
          },
        ],
      };
    } catch (err: any) {
      return {
        isError: true,
        content: [{ type: 'text', text: `Failed to list events: ${err.message}` }],
      };
    }
  }
);

// Tool: update_event
server.tool(
  'update_event',
  'Update a calendar event in Parasti. Replace total: semua field harus diisi. Bukan partial update. Labels are replaced only when labelIds is passed; omit it to keep the current labels.',
  {
    eventId: z.string().describe('ID of the event to update'),
    title: z.string().describe('New event title'),
    event_date: z.string().describe('New event date in YYYY-MM-DD format'),
    start_time: z.string().optional().describe('New start time in HH:MM (24h). Omit for an all-day event.'),
    end_time: z.string().optional().describe('New end time in HH:MM (24h). Omit for an all-day event.'),
    labelIds: labelIdsParam,
  },
  async ({ eventId, title, event_date, start_time, end_time, labelIds }) => {
    try {
      const res = await apiRequest<{ event: any }>(`/api/events/${encodeURIComponent(eventId)}`, {
        method: 'PUT',
        body: JSON.stringify({
          title,
          event_date,
          start_time: start_time?.trim() || null,
          end_time: end_time?.trim() || null,
          ...(labelIds !== undefined ? { label_ids: labelIds } : {}),
        }),
      });

      const event = res.event;
      const time = event.start_time
        ? event.end_time
          ? `${event.start_time}-${event.end_time}`
          : event.start_time
        : 'all-day';
      return {
        content: [
          {
            type: 'text',
            text: `Updated event "${event.title}" on ${event.event_date} at ${time} (ID: ${event.id})`,
          },
        ],
      };
    } catch (err: any) {
      return {
        isError: true,
          content: [{ type: 'text', text: `Failed to update event: ${err.message}${labelErrorHint(err)}` }],
      };
    }
  }
);

// Tool: delete_event
server.tool(
  'delete_event',
  'Delete a calendar event permanently. DESTRUKTIF dan permanen. Hanya panggil setelah user mengkonfirmasi.',
  {
    eventId: z.string().describe('ID of the event to delete'),
  },
  async ({ eventId }) => {
    try {
      const res = await apiRequest<{ success: boolean; deleted: number }>(
        `/api/events/${encodeURIComponent(eventId)}`,
        { method: 'DELETE' }
      );
      return {
        content: [
          {
            type: 'text',
            text: `Deleted event ${eventId}. Response: ${JSON.stringify(res)}`,
          },
        ],
      };
    } catch (err: any) {
      return {
        isError: true,
        content: [{ type: 'text', text: `Failed to delete event: ${err.message}` }],
      };
    }
  }
);

// Tool: list_tasks
server.tool(
  'list_tasks',
  'List tasks in Parasti. Can work through overdue tasks and today\'s tasks, or list tasks in a due-date range with from/to (YYYY-MM-DD). "Today" follows the institution\'s TIMEZONE, not the server clock or the caller\'s timezone. Each task includes its priority, labels, the time window (due_time → end_time, when set) and the date span (start_date → end_date, when the task stretches across days; both null = single-day task anchored on due_date).',
  {
    due: z.enum(['overdue', 'today', 'upcoming', 'actionable', 'all']).optional().describe('Bucket to list. "actionable" = overdue + today. Defaults to actionable, or to "all" when from/to is given. Ignored buckets still respect from/to when both are set.'),
    status: z.enum(['open', 'done', 'cancelled', 'all']).optional().describe('Status filter. Default: open for dated buckets, all when due is "all".'),
    from: z.string().optional().describe('Start of a due-date range, inclusive, in YYYY-MM-DD format. Requires to. With a range, the default bucket becomes "all".'),
    to: z.string().optional().describe('End of a due-date range, inclusive, in YYYY-MM-DD format. Requires from. With a range, the default bucket becomes "all".'),
  },
  async ({ due, status, from, to }) => {
    try {
      const hasFrom = Boolean(from && from.trim());
      const hasTo = Boolean(to && to.trim());
      // The API rejects a range with only one bound, so ask for both instead of
      // passing through a guaranteed 400.
      if (hasFrom !== hasTo) {
        return {
          isError: true,
          content: [{ type: 'text', text: 'Provide both "from" and "to" (YYYY-MM-DD), or omit both to use buckets.' }],
        };
      }
      const query = new URLSearchParams();
      // A date range speaks for itself; only fall back to the actionable
      // bucket when the caller did not ask for a range.
      query.set('due', due || (hasFrom ? 'all' : 'actionable'));
      if (status) query.set('status', status);
      if (hasFrom) {
        query.set('from', from!.trim());
        query.set('to', to!.trim());
      }
      const res = await apiRequest<{ tasks: any[]; today: string; timezone: string }>(
        `/api/tasks?${query.toString()}`
      );
      return {
        content: [{ type: 'text', text: JSON.stringify(res, null, 2) }],
      };
    } catch (err: any) {
      return {
        isError: true,
        content: [{ type: 'text', text: `Failed to list tasks: ${err.message}` }],
      };
    }
  }
);

// Tool: list_labels
server.tool(
  'list_labels',
  'List all labels in Parasti. Labels are per-user and can be attached to pages, tasks and events; use the returned IDs with the label items endpoint.',
  {},
  async () => {
    try {
      const res = await apiRequest<{ labels: Array<{ id: string; name: string; color: string | null }> }>('/api/labels');
      if (res.labels.length === 0) {
        return { content: [{ type: 'text', text: 'No labels found.' }] };
      }
      return {
        content: [
          {
            type: 'text',
            text: res.labels.map(label => `- ${label.name} (ID: ${label.id}, color: ${label.color || 'none'})`).join('\n'),
          },
        ],
      };
    } catch (err: any) {
      return {
        isError: true,
        content: [{ type: 'text', text: `Failed to list labels: ${err.message}` }],
      };
    }
  }
);


// Tool: create_label
server.tool(
  'create_label',
  'Create a new label in Parasti. Labels are per-user and can then be attached to pages, tasks and events (use the returned ID with add_labels or set_labels).',
  {
    name: z.string().describe('Label name, 1-40 characters after trim. Unique per user (case-insensitive).'),
    color: z.enum(['terracotta', 'biru', 'olive', 'plum', 'teal', 'cokelat']).optional().describe('Optional palette color. Omit for the default (no color).'),
  },
  async ({ name, color }) => {
    try {
      const res = await apiRequest<{ label: { id: string; name: string; color: string | null } }>('/api/labels', {
        method: 'POST',
        body: JSON.stringify({ name, color }),
      });
      const label = res.label;
      return {
        content: [
          {
            type: 'text',
            text: `Created label "${label.name}" (ID: ${label.id}, color: ${label.color || 'none'})`,
          },
        ],
      };
    } catch (err: any) {
      const message = err instanceof Error ? err.message : String(err);
      const hint = message.includes('409') || message.includes('already exists')
        ? '. Label names are unique per user (case-insensitive): run list_labels to find the existing one.'
        : message.includes('Invalid color')
          ? '. Valid colors: terracotta, biru, olive, plum, teal, cokelat.'
          : '';
      return {
        isError: true,
        content: [{ type: 'text', text: `Failed to create label: ${message}${hint}` }],
      };
    }
  }
);

// Tool: find_by_label
server.tool(
  'find_by_label',
  'Find everything carrying a label: pages, tasks and events grouped together. Matches the label name exactly (case-insensitive).',
  {
    name: z.string().describe('Label name, e.g. "diet"'),
  },
  async ({ name }) => {
    try {
      const { labels } = await apiRequest<{ labels: Array<{ id: string; name: string }> }>('/api/labels');
      const wanted = name.trim().toLowerCase();
      const label = labels.find(item => item.name.toLowerCase() === wanted);
      if (!label) {
        return {
          isError: true,
          content: [{ type: 'text', text: 'Label not found. Use list_labels to see the exact names.' }],
        };
      }

      const items = await apiRequest<any>(`/api/labels/${encodeURIComponent(label.id)}/items`);
      const summary = [
        `Label: ${items.label.name} (ID: ${items.label.id})`,
        `Pages: ${items.pages.length}`,
        `Tasks: ${items.tasks.length}`,
        `Events: ${items.events.length}`,
      ].join('\n');
      return {
        content: [{ type: 'text', text: `${summary}\n\n${JSON.stringify(items, null, 2)}` }],
      };
    } catch (err: any) {
      return {
        isError: true,
        content: [{ type: 'text', text: `Failed to find items for label: ${err.message}` }],
      };
    }
  }
);

// Tool: set_labels
server.tool(
  'set_labels',
  'Replace the whole label set on one item (page, task or event). Pass itemType, itemId and labelIds; pass [] to clear all labels. Use list_labels to find label IDs.',
  {
    itemType: z.enum(['page', 'task', 'event']).describe('Kind of item: page (includes projects), task, or event.'),
    itemId: z.string().describe('ID of the page, task or event'),
    labelIds: z.array(z.string()).max(20).describe('Label IDs from list_labels (max 20). Replaces the whole set; [] clears all labels.'),
  },
  async ({ itemType, itemId, labelIds }) => {
    try {
      await applyItemLabels(itemType, itemId, labelIds);
      const summary = labelIds.length ? `${labelIds.length} label(s)` : 'no labels';
      return {
        content: [{ type: 'text', text: `Set ${itemType} ${itemId} labels to ${summary}: ${labelIds.join(', ') || '(none)'}` }],
      };
    } catch (err: any) {
      return {
        isError: true,
        content: [{ type: 'text', text: `Failed to set labels: ${err.message}${labelErrorHint(err)}` }],
      };
    }
  }
);

// Tool: add_labels
server.tool(
  'add_labels',
  'Add one or more labels to an existing page (including projects), task or event without removing labels it already has. Existing labels are kept; duplicates are ignored. Use list_labels to find label IDs.',
  {
    itemType: z.enum(['page', 'task', 'event']).describe('Kind of item: page (includes projects), task, or event.'),
    itemId: z.string().describe('ID of the page, task or event'),
    labelIds: z.array(z.string()).min(1).max(20).describe('Label IDs from list_labels to add (max 20). Existing labels stay attached.'),
  },
  async ({ itemType, itemId, labelIds }) => {
    try {
      const current = await currentItemLabels(itemType, itemId);
      const merged = [...new Set([...current.map(l => l.id), ...labelIds])];
      if (merged.length > 20) {
        return {
          isError: true,
          content: [{ type: 'text', text: `Too many labels: item would have ${merged.length} (max 20). Remove some first with set_labels.` }],
        };
      }
      const added = labelIds.filter(id => !current.some(l => l.id === id));
      await applyItemLabels(itemType, itemId, merged);
      const names = added.length ? added.join(', ') : '(none, already present)';
      return {
        content: [{ type: 'text', text: `Added ${added.length} label(s) to ${itemType} ${itemId}: ${names}. Now ${merged.length} label(s): ${merged.join(', ') || '(none)'}` }],
      };
    } catch (err: any) {
      const text = err instanceof Error ? err.message : String(err);
      const hint = text.includes('Task not found')
        ? '. Run list_tasks to get valid task IDs.'
        : text.includes('Event not found')
          ? '. Run list_events to get valid event IDs.'
          : labelErrorHint(err);
      return {
        isError: true,
        content: [{ type: 'text', text: `Failed to add labels: ${err.message}${hint}` }],
      };
    }
  }
);

// Tool: create_task
server.tool(
  'create_task',
  'Create a task in Parasti with a due date and an optional time. Tasks belong to the token\'s owner.',
  {
    title: z.string().describe('Task title, 1-200 characters'),
    due_date: z.string().describe('Due date in YYYY-MM-DD format'),
    startDate: z.string().optional().describe('Optional start date YYYY-MM-DD of the task span, on or before the due date. Omit to start on the due date.'),
    endDate: z.string().optional().describe('Optional end date YYYY-MM-DD of the task span, on or after the due date. Omit to end on the due date.'),
    due_time: z.string().optional().describe('Optional start time in HH:MM (24h). Omit for an all-day task.'),
    endTime: z.string().optional().describe('Optional end time in HH:MM (24h), after the start time. Requires due_time. Omit for no end.'),
    pageId: z.string().optional().describe('Optional page ID to link the task to. The page must belong to the token owner (run list_pages to get IDs). Omit for an unlinked task.'),
    labelIds: labelIdsParam,
  },
  async ({ title, due_date, startDate, endDate, due_time, endTime, pageId, labelIds }) => {
    try {
      const res = await apiRequest<{ task: any }>('/api/tasks', {
        method: 'POST',
        body: JSON.stringify({
          title,
          due_date,
          start_date: startDate?.trim() || null,
          end_date: endDate?.trim() || null,
          due_time: due_time?.trim() || null,
          end_time: endTime?.trim() || null,
          page_id: pageId?.trim() || null,
          ...(labelIds !== undefined ? { label_ids: labelIds } : {}),
        }),
      });
      const task = res.task;
      const span = task.start_date || task.end_date
        ? `, span ${task.start_date ?? task.due_date} → ${task.end_date ?? task.due_date}`
        : '';
      const time = task.due_time
        ? ` at ${task.due_time}${task.end_time ? `–${task.end_time}` : ''}`
        : '';
      const linked = task.page_id ? `, linked to page ${task.page_id}` : '';
      return {
        content: [
          {
            type: 'text',
            text: `Created task "${task.title}" due ${task.due_date}${span}${time}${linked} (ID: ${task.id})`,
          },
        ],
      };
    } catch (err: any) {
      const hint =
        (err.message.includes('Page not found')
          ? '. The pageId was not found or is not yours: run list_pages to get valid IDs.'
          : '') + labelErrorHint(err);
      return {
        isError: true,
        content: [{ type: 'text', text: `Failed to create task: ${err.message}${hint}` }],
      };
    }
  }
);

// Tool: complete_task
server.tool(
  'complete_task',
  'Mark a Parasti task as done.',
  {
    id: z.string().describe('ID of the task to complete'),
  },
  async ({ id }) => {
    try {
      const res = await apiRequest<{ task: any }>(`/api/tasks/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        body: JSON.stringify({ status: 'done' }),
      });
      return {
        content: [
          {
            type: 'text',
            text: `Completed task "${res.task.title}" (ID: ${res.task.id})`,
          },
        ],
      };
    } catch (err: any) {
      return {
        isError: true,
        content: [{ type: 'text', text: `Failed to complete task: ${err.message}` }],
      };
    }
  }
);

// Tool: update_task
server.tool(
  'update_task',
  'Update a Parasti task: rename it, reschedule it, reopen it, cancel it, link/unlink a page, or replace its labels. Partial update: only the fields you pass are changed.',
  {
    id: z.string().describe('ID of the task to update'),
    title: z.string().optional().describe('New title, 1-200 characters. Omit to keep the current one.'),
    due_date: z.string().optional().describe('New due date in YYYY-MM-DD format. Must stay inside the task span (see startDate/endDate). Omit to keep the current one.'),
    startDate: z.string().optional().describe('New span start date YYYY-MM-DD, on or before the due date. Pass an empty string to clear it. Omit to keep the current one.'),
    endDate: z.string().optional().describe('New span end date YYYY-MM-DD, on or after the due date. Pass an empty string to clear it. Omit to keep the current one.'),
    due_time: z.string().optional().describe('New start time in HH:MM (24h). Pass an empty string to clear the time (all-day task; also clears the end time). Omit to keep the current one.'),
    endTime: z.string().optional().describe('New end time in HH:MM (24h), after the start time. Requires a start time. Pass an empty string to clear it. Omit to keep the current one.'),
    status: z.enum(['open', 'done', 'cancelled']).optional().describe("New status. 'open' reopens a done or cancelled task, 'cancelled' abandons it. Omit to keep the current one."),
    pageId: z.string().optional().describe('Page ID to link the task to (must belong to the token owner). Pass an empty string to unlink. Omit to keep the current link.'),
    labelIds: labelIdsParam,
  },
  async ({ id, title, due_date, startDate, endDate, due_time, endTime, status, pageId, labelIds }) => {
    try {
      const body: Record<string, unknown> = {};
      if (title !== undefined) body.title = title;
      if (due_date !== undefined) body.due_date = due_date;
      if (startDate !== undefined) body.start_date = startDate === '' ? null : startDate;
      if (endDate !== undefined) body.end_date = endDate === '' ? null : endDate;
      // An empty string explicitly clears the time; the server treats it as null.
      if (due_time !== undefined) body.due_time = due_time === '' ? null : due_time;
      if (endTime !== undefined) body.end_time = endTime === '' ? null : endTime;
      if (status !== undefined) body.status = status;
      if (pageId !== undefined) body.page_id = pageId === '' ? null : pageId;
      if (labelIds !== undefined) body.label_ids = labelIds;

      if (Object.keys(body).length === 0) {
        return {
          isError: true,
          content: [
            {
              type: 'text',
              text: 'Nothing to update: pass at least one of title, due_date, startDate, endDate, due_time, endTime, status, pageId, labelIds.',
            },
          ],
        };
      }

      const res = await apiRequest<{ task: any }>(`/api/tasks/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        body: JSON.stringify(body),
      });
      const task = res.task;
      const span = task.start_date || task.end_date
        ? `, span ${task.start_date ?? task.due_date} → ${task.end_date ?? task.due_date}`
        : '';
      const time = task.due_time
        ? ` at ${task.due_time}${task.end_time ? `–${task.end_time}` : ''}`
        : '';
      const linked = task.page_id ? `, linked to page ${task.page_id}` : ', unlinked';
      return {
        content: [
          {
            type: 'text',
            text: `Updated task "${task.title}" (ID: ${task.id}): due ${task.due_date}${span}${time}, status ${task.status}${linked}`,
          },
        ],
      };
    } catch (err: any) {
      const hint =
        (err.message.includes('Page not found')
          ? '. The pageId was not found or is not yours: run list_pages to get valid IDs.'
          : '') + labelErrorHint(err);
      return {
        isError: true,
        content: [{ type: 'text', text: `Failed to update task: ${err.message}${hint}` }],
      };
    }
  }
);

// Tool: delete_task
server.tool(
  'delete_task',
  'Delete a task permanently. DESTRUKTIF dan permanen. Hanya panggil setelah user mengkonfirmasi.',
  {
    id: z.string().describe('ID of the task to delete'),
  },
  async ({ id }) => {
    try {
      const res = await apiRequest<{ success: boolean }>(`/api/tasks/${encodeURIComponent(id)}`, {
        method: 'DELETE',
      });
      return {
        content: [
          {
            type: 'text',
            text: `Deleted task ${id}. Response: ${JSON.stringify(res)}`,
          },
        ],
      };
    } catch (err: any) {
      return {
        isError: true,
        content: [{ type: 'text', text: `Failed to delete task: ${err.message}` }],
      };
    }
  }
);

// Tool: get_config
// GET /api/config is public (the client reads it before login), so this call
// works without a valid token too — which is exactly what makes it useful for
// diagnosing an instance that disabled a module (e.g. FEATURES=none).
server.tool(
  'get_config',
  'Read the Parasti instance configuration: which modules are enabled (features), the institution timezone that decides "today" for tasks, and whether Google sync is configured. No authentication required.',
  {},
  async () => {
    try {
      const res = await fetch(`${config.url}/api/config`);
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}: ${await res.text()}`);
      }
      const data = await res.json();
      return {
        content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
      };
    } catch (err: any) {
      return {
        isError: true,
        content: [{ type: 'text', text: `Failed to read config: ${err.message}` }],
      };
    }
  }
);

// Tool: create_project
server.tool(
  'create_project',
  'Create a project in Parasti: a root page flagged as a project.',
  {
    title: z.string().describe('Project title'),
    icon: z.string().max(32).optional().describe('Optional emoji or icon, max 32 characters. Defaults to 📁.'),
    labelIds: labelIdsParam,
  },
  async ({ title, icon, labelIds }) => {
    try {
      const res = await apiRequest<{ page: any }>('/api/pages', {
        method: 'POST',
        body: JSON.stringify({
          title,
          icon: icon || '📁',
          parent_id: null,
        }),
      });

      const page = res.page;
      try {
        // POST /api/pages cannot set is_project or label_ids; only PUT accepts them.
        await apiRequest(`/api/pages/${encodeURIComponent(page.id)}`, {
          method: 'PUT',
          body: JSON.stringify({
            is_project: true,
            ...(labelIds !== undefined ? { label_ids: labelIds } : {}),
          }),
        });
      } catch (err: any) {
        return {
          isError: true,
          content: [
            {
              type: 'text',
              text: `Page "${page.title}" was created as a normal page (ID: ${page.id}), but marking it as a project or setting labels failed: ${err.message}${labelErrorHint(err)}`,
            },
          ],
        };
      }

      return {
        content: [
          {
            type: 'text',
            text: `Created project "${page.title}" (ID: ${page.id})\nView at: ${config.url}/page/${page.id}`,
          },
        ],
      };
    } catch (err: any) {
      return {
        isError: true,
        content: [{ type: 'text', text: `Failed to create project: ${err.message}` }],
      };
    }
  }
);

// Tool: list_projects
server.tool(
  'list_projects',
  'List all projects in Parasti (root pages flagged as projects).',
  {},
  async () => {
    try {
      const res = await apiRequest<{ pages: any[] }>('/api/pages');
      const projects = (res.pages || []).filter((p) => p.is_project === true && p.parent_id === null);
      if (projects.length === 0) {
        return {
          content: [{ type: 'text', text: 'No projects found.' }],
        };
      }

      const lines = projects.map((p) => `- ${p.icon || '📁'} ${p.title} (ID: ${p.id})`);
      return {
        content: [
          {
            type: 'text',
            text: `Projects (${projects.length}):\n${lines.join('\n')}`,
          },
        ],
      };
    } catch (err: any) {
      return {
        isError: true,
        content: [{ type: 'text', text: `Failed to list projects: ${err.message}` }],
      };
    }
  }
);

// Tool: create_page
server.tool(
  'create_page',
  'Create an empty page in Parasti. Pass parentId to make it a sub-page of a project or private page; omit parentId for a root page.',
  {
    title: z.string().describe('Page title'),
    icon: z.string().max(32).optional().describe('Optional emoji or icon, max 32 characters.'),
    parentId: z.string().optional().describe('Optional parent page ID. Omit to create a root page.'),
    labelIds: labelIdsParam,
  },
  async ({ title, icon, parentId, labelIds }) => {
    try {
      const parent = parentId?.trim() || null;
      if (parent) {
        try {
          await apiRequest(`/api/pages/${encodeURIComponent(parent)}`);
        } catch {
          return {
            isError: true,
            content: [
              {
                type: 'text',
                text: 'Parent page ID tidak ditemukan. Jalankan list_pages atau list_projects dulu untuk mengambil ID yang benar.',
              },
            ],
          };
        }
      }

      const res = await apiRequest<{ page: any }>('/api/pages', {
        method: 'POST',
        body: JSON.stringify({
          title,
          icon: icon || undefined,
          parent_id: parent,
        }),
      });

      const page = res.page;
      if (labelIds !== undefined) {
        try {
          // POST /api/pages does not accept label_ids; only PUT does.
          await setPageLabels(page.id, labelIds);
        } catch (err: any) {
          return {
            isError: true,
            content: [
              {
                type: 'text',
                text: `Page "${page.title}" was created (ID: ${page.id}), but setting labels failed: ${err.message}${labelErrorHint(err)}`,
              },
            ],
          };
        }
      }
      const location = parent ? `under parent ${parent}` : 'at root level';
      return {
        content: [
          {
            type: 'text',
            text: `Created page "${page.title}" (ID: ${page.id}) ${location}\nView at: ${config.url}/page/${page.id}`,
          },
        ],
      };
    } catch (err: any) {
      return {
        isError: true,
        content: [{ type: 'text', text: `Failed to create page: ${err.message}` }],
      };
    }
  }
);

// Tool: update_page
server.tool(
  'update_page',
  'Update a Parasti page: rename it, change its icon, toggle full-width, set or clear the cover, favorite/unfavorite it, or replace its labels. Partial update: only the fields you pass are changed. Moving a page is done with move_page.',
  {
    pageId: z.string().describe('ID of the page to update'),
    title: z.string().optional().describe('New page title. Omit to keep the current one.'),
    icon: z.string().max(32).optional().describe('New emoji or icon, max 32 characters. Omit to keep the current one.'),
    fullWidth: z.boolean().optional().describe('Toggle the page layout between full width and normal. Omit to keep the current one.'),
    cover: z.string().optional().describe('Cover image: a gradient/URL string. Pass an empty string to remove the cover. Omit to keep the current one.'),
    isFavorite: z.boolean().optional().describe('Add to or remove from favorites. Omit to keep the current one.'),
    labelIds: labelIdsParam,
  },
  async ({ pageId, title, icon, fullWidth, cover, isFavorite, labelIds }) => {
    try {
      const body: Record<string, unknown> = {};
      if (title !== undefined) body.title = title;
      if (icon !== undefined) body.icon = icon;
      if (fullWidth !== undefined) body.full_width = fullWidth;
      if (cover !== undefined) body.cover = cover;
      if (isFavorite !== undefined) body.is_favorite = isFavorite;
      if (labelIds !== undefined) body.label_ids = labelIds;

      if (Object.keys(body).length === 0) {
        return {
          isError: true,
          content: [
            {
              type: 'text',
              text: 'Nothing to update: pass at least one of title, icon, fullWidth, cover, isFavorite, labelIds.',
            },
          ],
        };
      }

      const res = await apiRequest<{ page: any }>(`/api/pages/${encodeURIComponent(pageId)}`, {
        method: 'PUT',
        body: JSON.stringify(body),
      });
      const page = res.page;
      return {
        content: [
          {
            type: 'text',
            text: `Updated page "${page.title}" (ID: ${page.id}).\nView at: ${config.url}/page/${page.id}`,
          },
        ],
      };
    } catch (err: any) {
      return {
        isError: true,
        content: [{ type: 'text', text: `Failed to update page: ${err.message}${labelErrorHint(err)}` }],
      };
    }
  }
);

// Tool: delete_page
server.tool(
  'delete_page',
  'Delete a page. Default: soft delete — the page and all its sub-pages move to Trash and can be restored from the UI. With permanent=true: the page, sub-pages, blocks and uploaded files are gone forever. DESTRUKTIF dan permanen pada permanent=true. Hanya panggil setelah user mengkonfirmasi.',
  {
    pageId: z.string().describe('ID of the page to delete'),
    permanent: z.boolean().optional().describe('Pass true for an irreversible delete that also removes sub-pages, blocks and files. Omit (or false) to move the page to Trash instead.'),
  },
  async ({ pageId, permanent }) => {
    try {
      const endpoint = permanent
        ? `/api/pages/${encodeURIComponent(pageId)}/permanent`
        : `/api/pages/${encodeURIComponent(pageId)}`;
      const res = await apiRequest<{ success: boolean; deletedPages?: number; deletedFiles?: number }>(
        endpoint,
        { method: 'DELETE' }
      );
      const scope = permanent
        ? `Permanently deleted page ${pageId} (+${(res.deletedPages || 1) - 1} sub-pages, ${res.deletedFiles || 0} files).`
        : `Moved page ${pageId} (+${(res.deletedPages || 1) - 1} sub-pages) to Trash. Restore it from the UI if needed.`;
      return {
        content: [{ type: 'text', text: `${scope} Response: ${JSON.stringify(res)}` }],
      };
    } catch (err: any) {
      return {
        isError: true,
        content: [{ type: 'text', text: `Failed to delete page: ${err.message}` }],
      };
    }
  }
);

// Tool: update_block
server.tool(
  'update_block',
  'Update a single block: rewrite its content, change its type, check/uncheck a todo, set a code-block language, or replace its props. Partial update: only the fields you pass are changed.',
  {
    blockId: z.string().describe('ID of the block to update (run get_page to see block IDs)'),
    content: z.string().optional().describe('New block content. For image/file blocks this is the file ID, not text. Omit to keep the current one.'),
    type: z.string().optional().describe('New block type, e.g. paragraph, heading, todo, code, quote, divider, table, image, math, embed. Omit to keep the current one.'),
    checked: z.boolean().optional().describe('Check or uncheck a todo block. Omit to keep the current one.'),
    language: z.string().optional().describe('Language for a code block (e.g. "ts") or alt text for an image. Omit to keep the current one.'),
    props: z.record(z.any()).optional().describe('Replaces the whole props object (e.g. caption, align, width), like the editor does. Omit to keep the current one.'),
  },
  async ({ blockId, content, type, checked, language, props }) => {
    try {
      const body: Record<string, unknown> = {};
      if (content !== undefined) body.content = content;
      if (type !== undefined) body.type = type;
      if (checked !== undefined) body.checked = checked;
      if (language !== undefined) body.language = language;
      if (props !== undefined) body.props = props;

      if (Object.keys(body).length === 0) {
        return {
          isError: true,
          content: [
            {
              type: 'text',
              text: 'Nothing to update: pass at least one of content, type, checked, language, props.',
            },
          ],
        };
      }

      const res = await apiRequest<{ block: any }>(`/api/blocks/${encodeURIComponent(blockId)}`, {
        method: 'PUT',
        body: JSON.stringify(body),
      });
      const block = res.block;
      return {
        content: [
          {
            type: 'text',
            text: `Updated block ${block.id} (page ${block.page_id}): type ${block.type}`,
          },
        ],
      };
    } catch (err: any) {
      return {
        isError: true,
        content: [{ type: 'text', text: `Failed to update block: ${err.message}` }],
      };
    }
  }
);

// Tool: delete_block
server.tool(
  'delete_block',
  'Delete a single block permanently. For image/file blocks the uploaded file is also removed from storage when no other block references it. DESTRUKTIF dan permanen. Hanya panggil setelah user mengkonfirmasi.',
  {
    blockId: z.string().describe('ID of the block to delete (run get_page to see block IDs)'),
  },
  async ({ blockId }) => {
    try {
      const res = await apiRequest<{ success: boolean }>(`/api/blocks/${encodeURIComponent(blockId)}`, {
        method: 'DELETE',
      });
      return {
        content: [
          {
            type: 'text',
            text: `Deleted block ${blockId}. Response: ${JSON.stringify(res)}`,
          },
        ],
      };
    } catch (err: any) {
      return {
        isError: true,
        content: [{ type: 'text', text: `Failed to delete block: ${err.message}` }],
      };
    }
  }
);

// Tool: move_page
server.tool(
  'move_page',
  'Move a page (with its sub-pages) to a new parent: from the private area into a project, between projects, under another page, or back to the root. Project roots stay at the top level and cannot be moved.',
  {
    pageId: z.string().describe('ID of the page to move'),
    parentId: z.string().optional().describe('Destination parent page or project ID. Pass an empty string to move the page back to the root (private area). Omit to keep the current parent.'),
    position: z.number().int().min(0).optional().describe('Position among the destination siblings. Omit to keep the current position.'),
  },
  async ({ pageId, parentId, position }) => {
    try {
      let pageRes: { page: any };
      try {
        pageRes = await apiRequest<{ page: any }>(`/api/pages/${encodeURIComponent(pageId)}`);
      } catch {
        return {
          isError: true,
          content: [
            {
              type: 'text',
              text: 'Page ID tidak ditemukan. Jalankan list_pages dulu untuk mengambil ID yang benar.',
            },
          ],
        };
      }
      const currentPage = pageRes.page;

      // Mirrors the app: project roots stay in the Projects section, so the
      // move tool refuses to nest them under another page.
      if (currentPage.is_project && !currentPage.parent_id) {
        return {
          isError: true,
          content: [
            {
              type: 'text',
              text: 'Project roots stay at the top level and cannot be moved. Move its sub-pages instead.',
            },
          ],
        };
      }

      // An empty string explicitly sends parent_id = null, i.e. back to the root.
      const parent = parentId === undefined ? undefined : parentId.trim() || null;
      let parentTitle: string | null = null;
      if (parent) {
        try {
          const parentRes = await apiRequest<{ page: any }>(`/api/pages/${encodeURIComponent(parent)}`);
          parentTitle = parentRes.page?.title ?? null;
        } catch {
          return {
            isError: true,
            content: [
              {
                type: 'text',
                text: 'Parent page ID tidak ditemukan. Jalankan list_pages atau list_projects dulu untuk mengambil ID yang benar.',
              },
            ],
          };
        }
      }

      const body: Record<string, unknown> = {};
      if (parent !== undefined) body.parent_id = parent;
      if (position !== undefined) body.position = position;
      if (Object.keys(body).length === 0) {
        return {
          isError: true,
          content: [
            {
              type: 'text',
              text: 'Nothing to move: pass parentId (empty string = root/private area) and/or position.',
            },
          ],
        };
      }

      const res = await apiRequest<{ page: any }>(`/api/pages/${encodeURIComponent(pageId)}`, {
        method: 'PUT',
        body: JSON.stringify(body),
      });
      const moved = res.page;
      const destination = moved.parent_id
        ? `under "${parentTitle || moved.parent_id}"`
        : 'to the root (private area)';
      return {
        content: [
          {
            type: 'text',
            text: `Moved page "${moved.title}" (ID: ${moved.id}) ${destination}.\nView at: ${config.url}/page/${moved.id}`,
          },
        ],
      };
    } catch (err: any) {
      const hint = err.message.includes('Invalid parent')
        ? '. The parentId is not yours, is trashed, or would create a cycle: run list_pages to get valid IDs.'
        : '';
      return {
        isError: true,
        content: [{ type: 'text', text: `Failed to move page: ${err.message}${hint}` }],
      };
    }
  }
);

// Tool: upload_image
server.tool(
  'upload_image',
  'Upload a local image file into a Parasti page as an image block. Insert it after a given block, at an index, or append it at the end.',
  {
    filePath: z.string().describe('Path to a local image file (png, jpg, jpeg, gif, webp, svg, bmp, avif)'),
    pageId: z.string().describe('ID of the page that will receive the image'),
    afterBlockId: z.string().optional().describe('Insert the image right after this block ID'),
    positionIndex: z.number().int().min(0).optional().describe('Insert the image before the block at this 0-based index'),
    caption: z.string().optional().describe('Optional caption stored in props.caption'),
    alt: z.string().optional().describe('Optional alt text stored in the block language field'),
  },
  async ({ filePath, pageId, afterBlockId, positionIndex, caption, alt }) => {
    try {
      let pageRes: { page: any };
      try {
        pageRes = await apiRequest<{ page: any }>(`/api/pages/${encodeURIComponent(pageId)}`);
      } catch {
        return {
          isError: true,
          content: [
            {
              type: 'text',
              text: 'Page ID tidak ditemukan. Jalankan list_pages dulu untuk mengambil ID yang benar.',
            },
          ],
        };
      }

      const blocks: any[] = pageRes.page?.blocks || [];
      let position: number;
      if (afterBlockId) {
        const index = blocks.findIndex((b) => b.id === afterBlockId);
        if (index === -1) {
          return {
            isError: true,
            content: [
              {
                type: 'text',
                text: 'Block ID tidak ditemukan di halaman ini. Jalankan get_page untuk melihat ID blok yang valid.',
              },
            ],
          };
        }
        position = positionBetween(blocks[index].position, blocks[index + 1]?.position);
      } else if (positionIndex !== undefined) {
        const index = Math.min(positionIndex, blocks.length);
        position = positionBetween(blocks[index - 1]?.position, blocks[index]?.position);
      } else {
        position = positionBetween(blocks[blocks.length - 1]?.position, undefined);
      }

      const file = await uploadFile(filePath, pageId);
      const props: Record<string, unknown> = {};
      if (caption) props.caption = caption;

      const blockRes = await apiRequest<{ block: any }>(`/api/pages/${encodeURIComponent(pageId)}/blocks`, {
        method: 'POST',
        body: JSON.stringify({
          type: 'image',
          content: file.id,
          position,
          language: alt || '',
          props,
        }),
      });

      return {
        content: [
          {
            type: 'text',
            text: `Uploaded image "${file.name}" (${file.size} bytes) into page ${pageId} as image block ${blockRes.block.id} at position ${position}.\nImage URL: ${config.url}${file.url}\nView page: ${config.url}/page/${pageId}`,
          },
        ],
      };
    } catch (err: any) {
      return {
        isError: true,
        content: [{ type: 'text', text: `Failed to upload image: ${err.message}` }],
      };
    }
  }
);

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error('[parasti-mcp] Server running on stdio');
}

main().catch((err) => {
  console.error('[parasti-mcp] Fatal error:', err);
  process.exit(1);
});
