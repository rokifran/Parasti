// Pure helpers for the Notion export importer (no React, no API calls).
// Notion export layout: "Title <32hex>.md" next to a "Title <32hex>/" folder
// holding its subpages. Everything here works on browser `File` objects with
// `webkitRelativePath`, so the whole thing stays testable in Node
// (scripts/check-notion-import.ts).

export interface NotionNode {
  /** File name minus extension and minus the trailing uuid. */
  title: string;
  /** First uuid found in the file/folder name, null if none. */
  uuid: string | null;
  /** The .md file backing this page; null for a folder page without its own md. */
  file: File | null;
  /** Path of the folder this node lives in, relative to the chosen export root. */
  dirKey: string;
  children: NotionNode[];
}

export interface NotionStats {
  pageCount: number;
  maxDepth: number;
  imageCount: number;
  ignoredCount: number;
}

// Notion writes export uuids WITHOUT dashes; dashed form kept as fallback.
const BARE_UUID_RE = /[0-9a-f]{32}/i;
const DASHED_UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

export function extractUuid(name: string): string | null {
  const bare = name.match(BARE_UUID_RE);
  if (bare) return bare[0].toLowerCase();
  const dashed = name.match(DASHED_UUID_RE);
  return dashed ? dashed[0].toLowerCase() : null;
}

// Strips a trailing " <uuid>" (either form). Extension handling stays with
// the caller — cleanTitle is the one that also drops the extension.
export function stripUuidSuffix(name: string): string {
  return name
    .replace(/\s+[0-9a-f]{32}\s*$/i, '')
    .replace(/\s+[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\s*$/i, '')
    .trim();
}

/** File name -> title: drops the extension and the trailing uuid. */
export function cleanTitle(name: string): string {
  return stripUuidSuffix(name.replace(/\.[^.]+$/, ''));
}

// hrefs NOT local files are kept as-is (D7).
const EXTERNAL_HREF_RE = /^(https?:|data:|\/api\/)/i;

/** Same extension set the preview counts as "local images". */
export const IMAGE_EXT_RE = /\.(png|jpe?g|gif|webp|svg|avif|bmp)$/i;

// Mirror of the parser in server/shared/markdown.ts:279-293 — a standalone
// image line and an inline <img> tag.
const IMG_MD_LINE_RE = /^!\[[^\]]*\]\(([^)\s]+)\)$/;
const IMG_TAG_RE = /<img\s[^>]*src=["']([^"']+)["']/i;

/** Raw (still-encoded) hrefs of local images referenced by the markdown. */
export function localImageRefs(markdown: string): string[] {
  const out: string[] = [];
  for (const line of markdown.split('\n')) {
    const m = line.trim().match(IMG_MD_LINE_RE);
    if (m && !EXTERNAL_HREF_RE.test(m[1]) && !out.includes(m[1])) out.push(m[1]);
  }
  const tagRe = new RegExp(IMG_TAG_RE.source, 'gi');
  let tm: RegExpExecArray | null;
  while ((tm = tagRe.exec(markdown)) !== null) {
    if (!EXTERNAL_HREF_RE.test(tm[1]) && !out.includes(tm[1])) out.push(tm[1]);
  }
  return out;
}

/** Raw (still-encoded) .md link targets, for the pass-2 relink. */
export function mdLinkTargets(markdown: string): string[] {
  const out: string[] = [];
  const re = /\]\(([^)\s]+\.md)\)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(markdown)) !== null) {
    if (!out.includes(m[1])) out.push(m[1]);
  }
  return out;
}

/** Replaces the raw (encoded exactly as in the markdown) href everywhere. */
export function rewriteImageHref(markdown: string, rawHref: string, fileId: string): string {
  const target = `/api/files/${fileId}`;
  return markdown
    .split(`(${rawHref})`).join(`(${target})`)
    .split(`src="${rawHref}"`).join(`src="${target}"`)
    .split(`src='${rawHref}'`).join(`src='${target}'`);
}

/**
 * dirKey -> Map<filename, File> for the image files of the export, so the
 * importer can resolve relative hrefs like `../Shared/pic.png`.
 */
export function imageFileIndex(files: File[]): Map<string, Map<string, File>> {
  const index = new Map<string, Map<string, File>>();
  for (const f of files) {
    const rel = f.webkitRelativePath || f.name;
    const segs = rel.split('/').filter(Boolean);
    if (segs.length < 2) continue; // the chosen root folder itself
    segs.shift(); // drop the chosen folder name
    const name = segs[segs.length - 1];
    if (!IMAGE_EXT_RE.test(name)) continue;
    const dirKey = segs.slice(0, -1).join('/');
    let bucket = index.get(dirKey);
    if (!bucket) {
      bucket = new Map();
      index.set(dirKey, bucket);
    }
    bucket.set(name, f);
  }
  return index;
}

/**
 * Builds the page tree from a `webkitdirectory` FileList.
 * - Every .md file becomes a page node (title = cleanTitle).
 * - A folder whose stripped name matches a sibling .md holds that node's
 *   children; a folder with .md descendants but no matching .md still
 *   becomes a page node with `file: null` so its children keep a parent.
 * - Directories (extension-less entries) and non-image non-md files are
 *   ignored, the latter counted in stats.
 */
export function buildNotionTree(files: File[]): { roots: NotionNode[]; stats: NotionStats } {
  // dirKey -> md files directly inside it.
  const mdByDir = new Map<string, Map<string, NotionNode>>();
  let imageCount = 0;
  let ignoredCount = 0;

  for (const f of files) {
    const rel = f.webkitRelativePath || f.name;
    const segs = rel.split('/').filter(Boolean);
    if (segs.length < 2) continue; // the chosen root folder itself
    segs.shift(); // drop the chosen folder name
    const name = segs[segs.length - 1];
    if (!name.includes('.')) continue; // directory entry
    const dirKey = segs.slice(0, -1).join('/');
    if (/\.md$/i.test(name)) {
      let bucket = mdByDir.get(dirKey);
      if (!bucket) {
        bucket = new Map();
        mdByDir.set(dirKey, bucket);
      }
      bucket.set(name, {
        title: cleanTitle(name),
        uuid: extractUuid(name),
        file: f,
        dirKey,
        children: [],
      });
    } else if (IMAGE_EXT_RE.test(name)) {
      imageCount++;
    } else {
      ignoredCount++;
    }
  }

  const roots: NotionNode[] = [];

  // The page node representing a directory: the md sibling at the folder's
  // PARENT level with the same stripped name (that node owns this folder's
  // children), else a null-file node created on demand (also for missing
  // ancestors, so deep nesting never leaves orphans). A matched md node is
  // consumed here and skipped by the attach loop below.
  const dirNode = new Map<string, NotionNode | null>();
  const consumed = new Set<NotionNode>();
  const nodeForDir = (dirKey: string): NotionNode | null => {
    if (dirKey === '') return null;
    const cached = dirNode.get(dirKey);
    if (cached !== undefined) return cached;
    const dirName = dirKey.split('/').pop() as string;
    // Top-level folder keys have no '/'; slice(0, -1) would chop the last
    // character instead of yielding ''.
    const parentKey = dirKey.includes('/') ? dirKey.slice(0, dirKey.lastIndexOf('/')) : '';
    const parent = nodeForDir(parentKey);
    const want = stripUuidSuffix(dirName).toLowerCase();
    let node: NotionNode | undefined;
    for (const n of mdByDir.get(parentKey)?.values() ?? []) {
      if (!consumed.has(n) && n.title.toLowerCase() === want) {
        node = n;
        consumed.add(n);
        break;
      }
    }
    if (!node) {
      node = {
        title: stripUuidSuffix(dirName),
        uuid: extractUuid(dirName),
        file: null,
        dirKey,
        children: [],
      };
    }
    dirNode.set(dirKey, node);
    (parent ? parent.children : roots).push(node);
    return node;
  };

  // Resolve every folder chain FIRST: this consumes the md nodes that own
  // a same-named folder. Then the attach pass pushes only what is still
  // unconsumed, so a matched page node is never pushed twice.
  for (const dirKey of mdByDir.keys()) nodeForDir(dirKey);

  // Attach every remaining md node to the page node of its folder.
  for (const [dirKey, bucket] of mdByDir) {
    const parent = dirNode.get(dirKey) ?? null;
    for (const node of bucket.values()) {
      if (!consumed.has(node)) (parent ? parent.children : roots).push(node);
    }
  }

  // Alphabetical sibling order (D5), roots included.
  const sortSiblings = (nodes: NotionNode[]) => {
    nodes.sort((a, b) => a.title.localeCompare(b.title, undefined, { sensitivity: 'base' }));
    for (const n of nodes) sortSiblings(n.children);
  };
  sortSiblings(roots);

  let pageCount = 0;
  let maxDepth = 0;
  const measure = (nodes: NotionNode[], depth: number) => {
    for (const n of nodes) {
      pageCount++;
      if (depth > maxDepth) maxDepth = depth;
      measure(n.children, depth + 1);
    }
  };
  measure(roots, 1);

  return { roots, stats: { pageCount, maxDepth, imageCount, ignoredCount } };
}

/** Joins a relative href onto a node's folder, normalizing `../` and `./`. */
export function resolveRelativePath(dirKey: string, href: string): string {
  const parts = dirKey ? dirKey.split('/') : [];
  for (const seg of href.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') parts.pop();
    else parts.push(seg);
  }
  return parts.join('/');
}
