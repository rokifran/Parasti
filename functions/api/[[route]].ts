import { Hono } from 'hono';
import type { Context } from 'hono';
import { parseMarkdownToBlocks, blocksToMarkdown } from '../../server/shared/markdown';
import { parseBlockProps, serializeBlockProps } from '../../server/shared/blockProps';
import { validateEventInput, validateEventRange } from '../../server/shared/events';
import { parseFeatures } from '../../server/shared/features';
import { validateLabelName, extractLabelIds, validateLabelColor, LABEL_COLORS } from '../../server/shared/labels';
import {
  validateTaskInput,
  todayIn,
  taskBucket,
  isValidYmd,
  TASK_STATUSES,
} from '../../server/shared/tasks';
import { validateUsername, validatePassword, validateDisplayName } from '../../server/shared/users';
import { hashPassword, verifyPassword, PBKDF2_ITERATIONS } from '../../server/shared/passwords';
import {
  fetchLinkPreview,
  LinkPreviewError,
  PreviewHop,
  PREVIEW_MAX_BYTES,
  PREVIEW_USER_AGENT,
} from '../../server/shared/linkPreview';

type Bindings = {
  DB: D1Database;
  BUCKET?: R2Bucket;
  AUTH_USERNAME: string;
  AUTH_PASSWORD: string;
  AUTH_SECRET: string;
  FEATURES?: string;
  TIMEZONE?: string;
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  GOOGLE_TOKEN_KEY?: string;
};

interface CurrentUser {
  id: string;
  username: string;
  displayName: string;
  isAdmin: boolean;
}

export type AppEnv = { Bindings: Bindings; Variables: { user: CurrentUser } };

const TOKEN_TTL_MS = 24 * 60 * 60 * 1000; // 24h
const LOGIN_RATE_WINDOW_MS = 60 * 1000; // 1-minute window
const LOGIN_RATE_MAX = 5; // max 5 attempts / min / IP
const APP_VERSION = '1.12.0'; // T20: keep in sync with package.json (bump saat rilis)

// An image/file block points at its upload through `content`, but that column
// can also hold an http(s) URL or a data: URI. Only a bare UUID is a storage
// key — never treat anything else as one.
const STORED_FILE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Upload size cap. The local Express server (server/index.ts) mirrors it, and
// the client checks the same number before it starts an upload.
const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;

// GET /files/:id is public (share links render images) and answers from the
// app's own origin, so whatever content type was uploaded must never be able
// to run script there (an uploaded .html or .svg could read `auth_token` from
// localStorage). Only these raster/media types are shown inline; everything
// else is forced to download.
const INLINE_SAFE_TYPES = new Set([
  'image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/avif',
  'video/mp4', 'video/webm',
  'audio/mpeg', 'audio/ogg', 'audio/wav',
  'application/pdf',
]);

// RFC 5987 value: encodeURIComponent leaves ' ( ) * unescaped, which are not
// allowed in an ext-value.
function encodeContentDispositionName(name: string): string {
  return encodeURIComponent(name).replace(/['()*]/g, ch => '%' + ch.charCodeAt(0).toString(16).toUpperCase());
}

// In-memory per-instance rate limit. Not perfect at global scale (Workers
// don't share state across isolates) but serves as base defense against
// casual brute force for a personal app. Production multi-tenant should
// move this to Durable Storage or KV.
const loginAttempts = new Map<string, number[]>();

function clientIp(c: Context): string {
  return (
    c.req.header('cf-connecting-ip') ||
    c.req.header('x-forwarded-for')?.split(',')[0]?.trim() ||
    'unknown'
  );
}

function checkRate(ip: string): boolean {
  const now = Date.now();
  const windowStart = now - LOGIN_RATE_WINDOW_MS;
  const arr = (loginAttempts.get(ip) || []).filter(t => t > windowStart);
  if (arr.length >= LOGIN_RATE_MAX) {
    loginAttempts.set(ip, arr);
    return false;
  }
  arr.push(now);
  loginAttempts.set(ip, arr);
  return true;
}

// Is `candidate` a descendant of `ancestor` in the same page's block tree?
// Used to reject reparentings that would create cycles (moving a block
// inside one of its own children). Capped at 64 hops for safety.
async function isDescendantBlock(db: D1Database, candidate: string, ancestor: string): Promise<boolean> {
  let current: string | null = candidate;
  for (let i = 0; i < 64; i++) {
    if (!current) return false;
    if (current === ancestor) return true;
    const row: any = await db.prepare('SELECT parent_id FROM blocks WHERE id = ?').bind(current).first();
    if (!row) return false;
    current = row.parent_id || null;
  }
  return false;
}

// Normalize a block read from D1: convert `collapsed` to boolean, parse
// `props` (JSON text) into an object, leave `parent_id` as-is (string or
// null). Used in every route that returns a block to the frontend.
function normalizeBlock(b: any): any {
  if (!b) return b;
  return { ...b, checked: Boolean(b.checked), collapsed: Boolean(b.collapsed), props: parseBlockProps(b.props) };
}

// Normalize a page read from D1: the 0/1 flags become booleans so the API
// returns the same shape as the local Express backend (server/db.ts).
function normalizePage(p: any): any {
  if (!p) return p;
  return {
    ...p,
    is_favorite: Boolean(p.is_favorite),
    full_width: Boolean(p.full_width),
    is_project: Boolean(p.is_project),
  };
}

async function sha256Hex(input: string): Promise<string> {
  const data = new TextEncoder().encode(input);
  const hash = await crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(hash))
    .map(b => b.toString(16).padStart(2, '0'))
    .join('');
}

// Constant-time comparison: prevents timing attacks on the bearer token.
function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

async function issueToken(
  username: string,
  secret: string,
  ttlMs: number = TOKEN_TTL_MS,
  tokenId?: string
): Promise<{ token: string; expiresAt: number }> {
  const expiresAt = Date.now() + ttlMs;
  const payload = tokenId ? `${username}:${expiresAt}:api:${tokenId}` : `${username}:${expiresAt}`;
  const sig = await sha256Hex(`${payload}:${secret}`);
  // token = base64(payload).sig — payload encodes the expiry inside the token itself.
  const b64 = btoa(payload);
  return { token: `${b64}.${sig}`, expiresAt };
}

// Markdown → blocks parser. Imported from server/shared/markdown so the
// Cloudflare Pages backend and the local Express backend share the same
// implementation.

async function verifyToken(
  token: string,
  secret: string
): Promise<{ ok: boolean; expired?: boolean; username?: string; isApi?: boolean; tokenId?: string }> {
  const idx = token.lastIndexOf('.');
  if (idx <= 0) return { ok: false };
  const b64 = token.slice(0, idx);
  const sig = token.slice(idx + 1);
  let payload: string;
  try {
    payload = atob(b64);
  } catch {
    return { ok: false };
  }
  // Recompute the expected sig and compare in constant time.
  const expectedSig = await sha256Hex(`${payload}:${secret}`);
  if (!timingSafeEqual(sig, expectedSig)) return { ok: false };
  const parts = payload.split(':');
  if (parts.length < 2) return { ok: false };
  const username = parts[0];
  if (!username) return { ok: false };
  const expStr = parts[1];
  const exp = Number(expStr);
  if (!Number.isFinite(exp)) return { ok: false };
  if (Date.now() >= exp) return { ok: false, expired: true };
  const isApi = parts[2] === 'api';
  const tokenId = isApi ? parts[3] : undefined;
  return { ok: true, username, isApi, tokenId };
}

function requireEnv(c: Context<AppEnv>): { username: string; password: string; secret: string } | null {
  const { AUTH_USERNAME, AUTH_PASSWORD, AUTH_SECRET } = c.env;
  if (!AUTH_USERNAME || !AUTH_PASSWORD || !AUTH_SECRET) {
    console.error('Auth env vars missing: AUTH_USERNAME/AUTH_PASSWORD/AUTH_SECRET must be set');
    return null;
  }
  return { username: AUTH_USERNAME, password: AUTH_PASSWORD, secret: AUTH_SECRET };
}

const app = new Hono<AppEnv>().basePath('/api');

let schemaInitialized = false;

// Ensure the necessary tables exist in Cloudflare D1 (files, workspace,
// page_shares) even if the remote migrations weren't run manually with
// wrangler.
async function ensureSchema(db: D1Database) {
  if (schemaInitialized) return;
  try {
    // db.exec() D1 memisahkan statement per BARIS newline (bukan per
    // titik-koma), jadi SQL multiline terpotong ("incomplete input").
    // Solusi: tetap satu string, lalu kirim tiap statement via batch().
    // Catatan: statement di sini tidak boleh memakai ';' di dalam string
    // literal (mis. nilai default) karena akan terpecah di situ.
    await db.batch(
      `
      CREATE TABLE IF NOT EXISTS files (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        mime_type TEXT NOT NULL,
        size INTEGER NOT NULL DEFAULT 0,
        storage TEXT NOT NULL DEFAULT 'r2',
        page_id TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        FOREIGN KEY (page_id) REFERENCES pages(id) ON DELETE SET NULL
      );
      CREATE INDEX IF NOT EXISTS idx_files_page ON files(page_id);

      CREATE TABLE IF NOT EXISTS workspace (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        name TEXT NOT NULL DEFAULT 'My Workspace',
        icon TEXT NOT NULL DEFAULT '📋',
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      INSERT OR IGNORE INTO workspace (id, name, icon) VALUES (1, 'My Workspace', '📋');

      CREATE TABLE IF NOT EXISTS page_shares (
        page_id TEXT PRIMARY KEY,
        token TEXT NOT NULL UNIQUE,
        revoked INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        FOREIGN KEY (page_id) REFERENCES pages(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_page_shares_token ON page_shares(token);

      CREATE TABLE IF NOT EXISTS api_tokens (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL DEFAULT 'MCP Token',
        token TEXT NOT NULL UNIQUE,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        expires_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_api_tokens_id ON api_tokens(id);

      CREATE TABLE IF NOT EXISTS events (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL DEFAULT '',
        event_date TEXT NOT NULL,
        start_time TEXT,
        end_time TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE INDEX IF NOT EXISTS idx_events_date ON events(event_date);

      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,
        username TEXT NOT NULL UNIQUE,
        display_name TEXT NOT NULL DEFAULT '',
        password_hash TEXT NOT NULL,
        password_salt TEXT NOT NULL,
        password_iterations INTEGER NOT NULL DEFAULT 100000,
        is_admin INTEGER NOT NULL DEFAULT 0,
        is_active INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY,
        owner_user_id TEXT NOT NULL,
        title TEXT NOT NULL,
        due_date TEXT NOT NULL,
        start_date TEXT,
        end_date TEXT,
        due_time TEXT,
        end_time TEXT,
        status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'done', 'cancelled')),
        page_id TEXT,
        completed_at TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now')),
        FOREIGN KEY (owner_user_id) REFERENCES users(id) ON DELETE CASCADE,
        FOREIGN KEY (page_id) REFERENCES pages(id) ON DELETE SET NULL
      );
      CREATE INDEX IF NOT EXISTS idx_tasks_owner_due ON tasks(owner_user_id, due_date);

      CREATE TABLE IF NOT EXISTS labels (
        id TEXT PRIMARY KEY,
        owner_user_id TEXT NOT NULL,
        name TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        UNIQUE(owner_user_id, name),
        FOREIGN KEY (owner_user_id) REFERENCES users(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_labels_owner ON labels(owner_user_id);

      CREATE TABLE IF NOT EXISTS page_labels (
        page_id TEXT NOT NULL,
        label_id TEXT NOT NULL,
        PRIMARY KEY (page_id, label_id),
        FOREIGN KEY (page_id) REFERENCES pages(id) ON DELETE CASCADE,
        FOREIGN KEY (label_id) REFERENCES labels(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_page_labels_label ON page_labels(label_id);

      CREATE TABLE IF NOT EXISTS task_labels (
        task_id TEXT NOT NULL,
        label_id TEXT NOT NULL,
        PRIMARY KEY (task_id, label_id),
        FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE,
        FOREIGN KEY (label_id) REFERENCES labels(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_task_labels_label ON task_labels(label_id);

      CREATE TABLE IF NOT EXISTS event_labels (
        event_id TEXT NOT NULL,
        label_id TEXT NOT NULL,
        PRIMARY KEY (event_id, label_id),
        FOREIGN KEY (event_id) REFERENCES events(id) ON DELETE CASCADE,
        FOREIGN KEY (label_id) REFERENCES labels(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_event_labels_label ON event_labels(label_id);
    `
        .split(';')
        .map((s) => s.trim())
        .filter(Boolean)
        .map((s) => db.prepare(s)),
    );
    schemaInitialized = true;
  } catch (err) {
    console.error('[db] ensureSchema error:', err);
  }
}

// Create the first admin from the env credentials when the users table is
// still empty, then give every legacy row an owner. Runs once per isolate.
let seedDone = false;

async function ensureSeedAdmin(db: D1Database, env: Bindings): Promise<void> {
  if (seedDone) return;
  try {
    const count: any = await db.prepare('SELECT COUNT(*) AS n FROM users').first();
    if ((count?.n ?? 0) === 0) {
      const v = validateUsername(env.AUTH_USERNAME);
      if ('error' in v) {
        console.error('[db] AUTH_USERNAME is not a valid username; no admin created');
      } else {
        const pw = await hashPassword(env.AUTH_PASSWORD);
        await db.prepare(
          `INSERT OR IGNORE INTO users
             (id, username, display_name, password_hash, password_salt, password_iterations, is_admin, is_active)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6, 1, 1)`
        ).bind(crypto.randomUUID(), v.value, v.value, pw.hash, pw.salt, pw.iterations).run();
      }
    }

    const admin: any = await db
      .prepare('SELECT id FROM users WHERE is_admin = 1 ORDER BY created_at ASC, id ASC LIMIT 1')
      .first();
    if (!admin) return;

    await db.batch([
      db.prepare('UPDATE pages SET owner_user_id = ? WHERE owner_user_id IS NULL').bind(admin.id),
      db.prepare('UPDATE events SET owner_user_id = ? WHERE owner_user_id IS NULL').bind(admin.id),
      db.prepare('UPDATE files SET owner_user_id = ? WHERE owner_user_id IS NULL').bind(admin.id),
      db.prepare('UPDATE api_tokens SET user_id = ? WHERE user_id IS NULL').bind(admin.id),
    ]);
    seedDone = true;
  } catch (err) {
    console.error('[db] ensureSeedAdmin error:', err);
  }
}

// Foreign keys ON per request. D1 (Cloudflare), like SQLite, has
// foreign_keys = OFF by default on every new connection.
app.use('*', async (c, next) => {
  if (c.env?.DB) {
    await c.env.DB.exec('PRAGMA foreign_keys = ON');
    await ensureSchema(c.env.DB);
    await ensureSeedAdmin(c.env.DB, c.env);
  }
  await next();
});

// CORS: same-origin by default. In Pages the frontend and /api live on the
// same host, so cross-origin isn't needed. If you ever open a separate
// frontend, set ALLOWED_ORIGIN in env vars and add it to the allow-list.
app.use('*', async (c, next) => {
  const origin = c.req.header('Origin');
  if (origin) {
    // Only allow same-origin (same host) or none.
    try {
      const reqUrl = new URL(c.req.url);
      const originUrl = new URL(origin);
      if (originUrl.host === reqUrl.host) {
        c.res.headers.set('Access-Control-Allow-Origin', origin);
        c.res.headers.set('Vary', 'Origin');
      }
    } catch {
      // invalid origin, ignore
    }
  }
  await next();
});

// Optional modules (plan-04a T7/T8). A disabled module answers 404 like a
// route that does not exist, and the UI hides its entry points.
function featureEnabled(c: Context<AppEnv>, name: string): boolean {
  return parseFeatures(c.env.FEATURES).includes(name);
}

function timezoneOf(c: Context<AppEnv>): string {
  return (c.env.TIMEZONE || '').trim() || 'Asia/Jakarta';
}

// GET /api/config — public on purpose: the client needs to know which modules
// are active before login (plan-04a T9/T10).
app.get('/config', (c) => {
  const features = parseFeatures(c.env.FEATURES);
  const googleConfigured =
    Boolean(c.env.GOOGLE_CLIENT_ID && c.env.GOOGLE_CLIENT_SECRET && c.env.GOOGLE_TOKEN_KEY) &&
    features.includes('google');
  return c.json({ features, timezone: timezoneOf(c), googleConfigured });
});

app.post('/auth/login', async (c) => {
  const env = requireEnv(c);
  if (!env) return c.json({ error: 'Service unavailable' }, 503);

  const ip = clientIp(c);
  if (!checkRate(ip)) {
    return c.json({ error: 'Too many attempts. Try again later.' }, 429);
  }

  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: 'Invalid body' }, 400);
  }
  if (!body || typeof body !== 'object') return c.json({ error: 'Invalid body' }, 400);

  const { username, password } = body as Record<string, unknown>;
  if (typeof username !== 'string' || typeof password !== 'string') {
    return c.json({ error: 'Invalid credentials' }, 400);
  }
  if (username.length > 128 || password.length > 1024) {
    return c.json({ error: 'Invalid credentials' }, 400);
  }

  const normalized = username.trim().toLowerCase();
  const user: any = await c.env.DB
    .prepare('SELECT * FROM users WHERE username = ? AND is_active = 1')
    .bind(normalized)
    .first();
  const passwordOk = user
    ? await verifyPassword(password, {
        hash: user.password_hash,
        salt: user.password_salt,
        iterations: Number(user.password_iterations) || PBKDF2_ITERATIONS,
      })
    : false;
  if (!user || !passwordOk) {
    console.warn(`auth.login failed ip=${ip}`);
    return c.json({ error: 'Invalid credentials' }, 401);
  }

  const { token, expiresAt } = await issueToken(user.username, env.secret);
  return c.json({
    token,
    username: user.username,
    displayName: user.display_name || user.username,
    isAdmin: Boolean(user.is_admin),
    expiresAt,
  });
});

// Public share endpoints (NO auth required).
// Anyone with the link can view the shared page and all its descendants.
// The client decides what to render (split layout in our case). Since
// these routes don't match /pages, /blocks, etc., the auth middleware
// below doesn't intercept them — they're public by design.

// Generate a URL-safe 128-bit token (16 bytes base64url = 22 chars).
// Enough entropy to be unguessable; URL-safe so no escaping needed in the bar.
function generateShareToken(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  // base64url encoding (no '+', '/', '=').
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

// Look up the share root by token. Returns null if the token doesn't exist
// or the share was revoked.
async function findShareRoot(c: Context<AppEnv>, token: string): Promise<any | null> {
  const row: any = await c.env.DB
    .prepare('SELECT page_id FROM page_shares WHERE token = ? AND revoked = 0')
    .bind(token)
    .first();
  if (!row) return null;
  // A page in Trash is not reachable through its public link until restored.
  return await c.env.DB.prepare('SELECT * FROM pages WHERE id = ? AND deleted_at IS NULL').bind(row.page_id).first();
}

// GET /api/share/:token — public tree of the shared page.
// Returns the root + flat list of descendants; the frontend builds the tree
// with the same logic as `buildPageTree` (consistency between authed and
// public views).
app.get('/share/:token', async (c) => {
  try {
    const token = c.req.param('token');
    const root = await findShareRoot(c, token);
    if (!root) return c.json({ error: 'Link not found or disabled' }, 404);

    const ids = await collectDescendantPageIds(c, root.id, true);
    const placeholders = ids.map(() => '?').join(',');
    const { results: pages } = await c.env.DB
      .prepare(`SELECT * FROM pages WHERE id IN (${placeholders}) ORDER BY position ASC, created_at ASC`)
      .bind(...ids)
      .all();
    return c.json({ root: normalizePage(root), pages: pages.map(normalizePage) });
  } catch (err: any) {
    console.error('Error in GET /share/:token:', err);
    return c.json({ error: err?.message || 'Error fetching shared page' }, 500);
  }
});

// GET /api/share/:token/page/:pageId — content (page + blocks) of a page
// inside the share. We validate that pageId is a descendant of root so a
// visitor can't request any workspace page with a valid token (defense
// against enumeration).
app.get('/share/:token/page/:pageId', async (c) => {
  try {
    const token = c.req.param('token');
    const pageId = c.req.param('pageId');
    const root = await findShareRoot(c, token);
    if (!root) return c.json({ error: 'Link not found or disabled' }, 404);

    const allowedIds = await collectDescendantPageIds(c, root.id, true);
    if (!allowedIds.includes(pageId)) {
      return c.json({ error: 'Page outside the shared link' }, 403);
    }

    const page: any = await c.env.DB.prepare('SELECT * FROM pages WHERE id = ? AND deleted_at IS NULL').bind(pageId).first();
    if (!page) return c.json({ error: 'Page not found' }, 404);
    const { results: blocks } = await c.env.DB
      .prepare('SELECT * FROM blocks WHERE page_id = ? ORDER BY position ASC')
      .bind(pageId)
      .all();
    return c.json({ page: normalizePage(page), blocks: blocks.map(normalizeBlock) });
  } catch (err: any) {
    console.error('Error in GET /share/:token/page/:pageId:', err);
    return c.json({ error: err?.message || 'Error fetching content' }, 500);
  }
});

const authMiddleware = async (c: Context<AppEnv>, next: () => Promise<void>) => {
  const env = requireEnv(c);
  if (!env) return c.json({ error: 'Service unavailable' }, 503);

  const authHeader = c.req.header('Authorization');
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return c.json({ error: 'Unauthorized' }, 401);
  }
  const token = authHeader.slice('Bearer '.length).trim();
  if (!token) return c.json({ error: 'Unauthorized' }, 401);

  const v = await verifyToken(token, env.secret);
  if (!v.ok || !v.username) {
    return c.json({ error: v.expired ? 'Session expired' : 'Unauthorized' }, 401);
  }

  const user: any = await c.env.DB
    .prepare('SELECT id, username, display_name, is_admin, is_active FROM users WHERE username = ?')
    .bind(v.username.toLowerCase())
    .first();
  if (!user || !user.is_active) {
    return c.json({ error: 'Unauthorized' }, 401);
  }

  if (v.isApi && v.tokenId) {
    const apiToken: any = await c.env.DB
      .prepare('SELECT id, user_id FROM api_tokens WHERE id = ?')
      .bind(v.tokenId)
      .first();
    if (!apiToken) {
      return c.json({ error: 'Token has been revoked' }, 401);
    }
    if (apiToken.user_id !== user.id) {
      return c.json({ error: 'Unauthorized' }, 401);
    }
  }

  c.set('user', {
    id: user.id,
    username: user.username,
    displayName: user.display_name || user.username,
    isAdmin: Boolean(user.is_admin),
  });
  await next();
};

const adminMiddleware = async (c: Context<AppEnv>, next: () => Promise<void>) => {
  if (!c.get('user')?.isAdmin) {
    return c.json({ error: 'Forbidden' }, 403);
  }
  await next();
};

app.use('/pages/*', authMiddleware);
app.use('/blocks/*', authMiddleware);
app.use('/files/upload', authMiddleware);
app.use('/workspace/*', authMiddleware);
app.use('/search', authMiddleware);
app.use('/link-preview', authMiddleware);
app.use('/auth/token', authMiddleware);
app.use('/auth/tokens', authMiddleware);
app.use('/auth/tokens/*', authMiddleware);
app.use('/auth/me', authMiddleware);
app.use('/auth/password', authMiddleware);
app.use('/admin/*', authMiddleware);
app.use('/admin/*', adminMiddleware);
app.use('/events', authMiddleware);
app.use('/events/*', authMiddleware);
app.use('/tasks', authMiddleware);
app.use('/tasks/*', authMiddleware);
app.use('/labels', authMiddleware);
app.use('/labels/*', authMiddleware);

app.post('/auth/token', async (c) => {
  const env = requireEnv(c);
  if (!env) return c.json({ error: 'Service unavailable' }, 503);
  const user = c.get('user');
  let body: any = {};
  try {
    body = await c.req.json();
  } catch {
    // optional body
  }
  const name = typeof body?.name === 'string' && body.name.trim() ? body.name.trim().slice(0, 100) : 'MCP Token';
  const expiresInDays = Number(body?.expiresInDays) || 365;
  const ttlMs = expiresInDays * 24 * 60 * 60 * 1000;
  const id = crypto.randomUUID();
  const { token, expiresAt } = await issueToken(user.username, env.secret, ttlMs, id);
  await c.env.DB.prepare('INSERT INTO api_tokens (id, name, token, expires_at, user_id) VALUES (?, ?, ?, ?, ?)')
    .bind(id, name, token, expiresAt, user.id).run();
  return c.json({ id, name, token, expiresAt, createdAt: new Date().toISOString() });
});

app.get('/auth/tokens', async (c) => {
  const user = c.get('user');
  const { results } = await c.env.DB
    .prepare('SELECT id, name, token, created_at, expires_at FROM api_tokens WHERE user_id = ? ORDER BY created_at DESC')
    .bind(user.id)
    .all();
  const tokens = (results || []).map((r: any) => ({
    id: r.id,
    name: r.name,
    tokenPreview: r.token.length > 24 ? `${r.token.slice(0, 12)}...${r.token.slice(-8)}` : r.token,
    createdAt: r.created_at,
    expiresAt: r.expires_at,
  }));
  return c.json({ tokens });
});

app.delete('/auth/tokens/:id', async (c) => {
  const id = c.req.param('id');
  const user = c.get('user');
  await c.env.DB.prepare('DELETE FROM api_tokens WHERE id = ? AND user_id = ?').bind(id, user.id).run();
  return c.json({ success: true, id });
});

app.get('/auth/me', async (c) => {
  const user = c.get('user');
  return c.json({
    id: user.id,
    username: user.username,
    displayName: user.displayName,
    isAdmin: user.isAdmin,
  });
});

app.post('/auth/password', async (c) => {
  const user = c.get('user');
  const body = await c.req.json().catch(() => null);
  const b = (body || {}) as Record<string, unknown>;
  if (typeof b.currentPassword !== 'string' || typeof b.newPassword !== 'string') {
    return c.json({ error: 'Invalid body' }, 400);
  }
  const row: any = await c.env.DB
    .prepare('SELECT password_hash, password_salt, password_iterations FROM users WHERE id = ?')
    .bind(user.id)
    .first();
  if (!row) return c.json({ error: 'Unauthorized' }, 401);
  const ok = await verifyPassword(b.currentPassword, {
    hash: row.password_hash,
    salt: row.password_salt,
    iterations: Number(row.password_iterations) || PBKDF2_ITERATIONS,
  });
  if (!ok) return c.json({ error: 'Current password is incorrect' }, 400);

  const v = validatePassword(b.newPassword);
  if ('error' in v) return c.json({ error: v.error }, 400);

  const pw = await hashPassword(v.value);
  await c.env.DB.prepare(
    `UPDATE users SET password_hash = ?, password_salt = ?, password_iterations = ?, updated_at = datetime('now') WHERE id = ?`
  ).bind(pw.hash, pw.salt, pw.iterations, user.id).run();
  return c.json({ success: true });
});

// Admin account management. Admins manage accounts only — they never get a
// route that returns another user's pages, events or files.
function toAdminUser(r: any) {
  return {
    id: r.id,
    username: r.username,
    displayName: r.display_name || r.username,
    isAdmin: Boolean(r.is_admin),
    isActive: Boolean(r.is_active),
    createdAt: r.created_at,
  };
}

app.get('/admin/update-check', async (c) => {
  const ghFetch = () =>
    fetch('https://api.github.com/repos/rokifran/Parasti/releases/latest', {
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'Parasti' },
      signal: AbortSignal.timeout(5000),
    }).catch(() => null);
  // Worker share egress IPs: unauthenticated GitHub quota is often exhausted
  // by other tenants. One short retry usually lands on a fresh IP.
  let res = await ghFetch();
  if (res && (res.status === 403 || res.status === 429)) {
    await new Promise(r => setTimeout(r, 400));
    res = await ghFetch();
  }
  if (!res || !res.ok) return c.json({ error: 'Update check failed' }, 502);
  const r: any = await res.json();
  const latest = String(r.tag_name || '').replace(/^v/, '');
  return c.json({
    currentVersion: APP_VERSION,
    latestVersion: latest || null,
    updateAvailable: Boolean(latest) && latest !== APP_VERSION,
    releaseUrl: r.html_url || null,
    publishedAt: r.published_at || null,
  });
});

app.get('/admin/users', async (c) => {
  const { results } = await c.env.DB
    .prepare('SELECT id, username, display_name, is_admin, is_active, created_at FROM users ORDER BY created_at ASC, id ASC')
    .all();
  return c.json({ users: (results || []).map(toAdminUser) });
});

app.post('/admin/users', async (c) => {
  const body = await c.req.json().catch(() => null);
  const b = (body || {}) as Record<string, unknown>;

  const uv = validateUsername(b.username);
  if ('error' in uv) return c.json({ error: uv.error }, 400);
  const pv = validatePassword(b.password);
  if ('error' in pv) return c.json({ error: pv.error }, 400);
  const dv = validateDisplayName(b.displayName, uv.value);
  if ('error' in dv) return c.json({ error: dv.error }, 400);

  const existing = await c.env.DB.prepare('SELECT id FROM users WHERE username = ?').bind(uv.value).first();
  if (existing) return c.json({ error: 'Username already exists' }, 409);

  const id = crypto.randomUUID();
  const pw = await hashPassword(pv.value);
  await c.env.DB.prepare(
    `INSERT INTO users (id, username, display_name, password_hash, password_salt, password_iterations, is_admin, is_active)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 1)`
  ).bind(id, uv.value, dv.value, pw.hash, pw.salt, pw.iterations, b.isAdmin === true ? 1 : 0).run();

  const row: any = await c.env.DB
    .prepare('SELECT id, username, display_name, is_admin, is_active, created_at FROM users WHERE id = ?')
    .bind(id)
    .first();
  return c.json({ user: toAdminUser(row) });
});

app.patch('/admin/users/:id', async (c) => {
  const id = c.req.param('id');
  const current = c.get('user');
  const body = await c.req.json().catch(() => null);
  const b = (body || {}) as Record<string, unknown>;

  const existing: any = await c.env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(id).first();
  if (!existing) return c.json({ error: 'Not found' }, 404);

  if (id === current.id && b.isActive === false) {
    return c.json({ error: 'You cannot deactivate your own account' }, 400);
  }
  if (id === current.id && b.isAdmin === false) {
    return c.json({ error: 'You cannot remove your own admin role' }, 400);
  }

  const wasActiveAdmin = Boolean(existing.is_admin) && Boolean(existing.is_active);
  const losesAdmin = b.isActive === false || b.isAdmin === false;
  if (wasActiveAdmin && losesAdmin) {
    const others: any = await c.env.DB
      .prepare('SELECT COUNT(*) AS n FROM users WHERE is_admin = 1 AND is_active = 1 AND id != ?')
      .bind(id)
      .first();
    if ((others?.n ?? 0) === 0) {
      return c.json({ error: 'At least one active admin is required' }, 400);
    }
  }

  const updates: string[] = [];
  const params: any[] = [];
  if (b.displayName !== undefined) {
    const dv = validateDisplayName(b.displayName, existing.username);
    if ('error' in dv) return c.json({ error: dv.error }, 400);
    updates.push('display_name = ?');
    params.push(dv.value);
  }
  if (typeof b.isActive === 'boolean') {
    updates.push('is_active = ?');
    params.push(b.isActive ? 1 : 0);
  }
  if (typeof b.isAdmin === 'boolean') {
    updates.push('is_admin = ?');
    params.push(b.isAdmin ? 1 : 0);
  }

  if (updates.length > 0) {
    updates.push(`updated_at = datetime('now')`);
    params.push(id);
    await c.env.DB.prepare(`UPDATE users SET ${updates.join(', ')} WHERE id = ?`).bind(...params).run();
  }

  const row: any = await c.env.DB
    .prepare('SELECT id, username, display_name, is_admin, is_active, created_at FROM users WHERE id = ?')
    .bind(id)
    .first();
  return c.json({ user: toAdminUser(row) });
});

app.post('/admin/users/:id/reset-password', async (c) => {
  const id = c.req.param('id');
  const body = await c.req.json().catch(() => null);
  const b = (body || {}) as Record<string, unknown>;

  const existing = await c.env.DB.prepare('SELECT id FROM users WHERE id = ?').bind(id).first();
  if (!existing) return c.json({ error: 'Not found' }, 404);

  const pv = validatePassword(b.newPassword);
  if ('error' in pv) return c.json({ error: pv.error }, 400);

  const pw = await hashPassword(pv.value);
  await c.env.DB.prepare(
    `UPDATE users SET password_hash = ?, password_salt = ?, password_iterations = ?, updated_at = datetime('now') WHERE id = ?`
  ).bind(pw.hash, pw.salt, pw.iterations, id).run();
  return c.json({ success: true });
});

// The single ownership check for page-scoped actions (plan-00 §3.7). A missing
// page and someone else's page are both "not owned", which callers turn into
// a 404 so the existence of other users' data never leaks.
async function pageOwnedBy(db: D1Database, pageId: string, userId: string): Promise<boolean> {
  const row = await db
    .prepare('SELECT owner_user_id FROM pages WHERE id = ?')
    .bind(pageId)
    .first<{ owner_user_id: string | null }>();
  return !!row && row.owner_user_id === userId;
}

// Share management (auth-gated) — endpoints for the page owner to create,
// query, and deactivate the page's public link. Each page has at most ONE
// active share at a time (page_id is the PK).

// POST /api/pages/:id/share — activates the share. If a revoked one already
// existed, reuse the slot (same PK) and generate a new token.
app.post('/pages/:id/share', async (c) => {
  try {
    const pageId = c.req.param('id');
    const user = c.get('user');
    const page: any = await c.env.DB.prepare('SELECT id FROM pages WHERE id = ? AND deleted_at IS NULL').bind(pageId).first();
    if (!page || !(await pageOwnedBy(c.env.DB, pageId, user.id))) {
      return c.json({ error: 'Page not found' }, 404);
    }

    const existing: any = await c.env.DB
      .prepare('SELECT token, revoked FROM page_shares WHERE page_id = ?')
      .bind(pageId)
      .first();

    const token = generateShareToken();
    if (existing) {
      await c.env.DB.prepare(
        "UPDATE page_shares SET token = ?, revoked = 0, created_at = datetime('now') WHERE page_id = ?"
      ).bind(token, pageId).run();
    } else {
      await c.env.DB.prepare(
        'INSERT INTO page_shares (page_id, token, revoked) VALUES (?, ?, 0)'
      ).bind(pageId, token).run();
    }
    return c.json({ token, revoked: false, created_at: new Date().toISOString() });
  } catch (err: any) {
    console.error('Error in POST /pages/:id/share:', err);
    return c.json({ error: err?.message || 'Error activating link' }, 500);
  }
});

// GET /api/pages/:id/share — returns share info if active, or 404.
app.get('/pages/:id/share', async (c) => {
  try {
    const pageId = c.req.param('id');
    const user = c.get('user');
    if (!(await pageOwnedBy(c.env.DB, pageId, user.id))) {
      return c.json({ error: 'Not found' }, 404);
    }
    const row: any = await c.env.DB
      .prepare('SELECT token, revoked, created_at FROM page_shares WHERE page_id = ? AND revoked = 0')
      .bind(pageId)
      .first();
    if (!row) return c.json({ error: 'Sin share activo' }, 404);
    return c.json({ ...row, revoked: Boolean(row.revoked) });
  } catch (err: any) {
    console.error('Error in GET /pages/:id/share:', err);
    return c.json({ error: err?.message || 'Error querying share' }, 500);
  }
});

// DELETE /api/pages/:id/share — revokes the share. Keeps the row (we
// don't delete it) so a future POST reuses the slot instead of creating another.
app.delete('/pages/:id/share', async (c) => {
  try {
    const pageId = c.req.param('id');
    const user = c.get('user');
    if (!(await pageOwnedBy(c.env.DB, pageId, user.id))) {
      return c.json({ error: 'Not found' }, 404);
    }
    const result = await c.env.DB.prepare('UPDATE page_shares SET revoked = 1 WHERE page_id = ?').bind(pageId).run();
    return c.json({ success: true, changed: (result as any).meta?.changes ?? 0 });
  } catch (err: any) {
    console.error('Error in DELETE /pages/:id/share:', err);
    return c.json({ error: err?.message || 'Error revoking share' }, 500);
  }
});

// 1. GET /api/pages
app.get('/pages', async (c) => {
  const user = c.get('user');
  const { results } = await c.env.DB.prepare(
    'SELECT * FROM pages WHERE owner_user_id = ? AND deleted_at IS NULL ORDER BY position ASC, created_at DESC'
  ).bind(user.id).all();
  return c.json({ pages: results.map(normalizePage) });
});

// Trash ------------------------------------------------------------------
// DELETE /api/pages/:id only stamps `deleted_at` (on the page and all its
// descendants). Nothing is lost until it is deleted permanently, by hand or
// after TRASH_RETENTION_DAYS. These routes are registered before the
// `/pages/:id` ones so "trash" is never read as a page id. Mirrors
// server/index.ts.

// Same format as SQLite's datetime('now'), so every timestamp column compares
// and sorts alike.
function sqlTimestamp(ms: number = Date.now()): string {
  return new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
}

const TRASH_RETENTION_DAYS = 30;

// Trashed pages whose parent is NOT trashed: what the Trash UI lists. A page
// trashed together with its parent comes back with it, so it has no row of its
// own.
const TRASH_ROOTS_SQL = `SELECT id, title, icon, parent_id, deleted_at FROM pages p
  WHERE p.deleted_at IS NOT NULL AND p.owner_user_id = ?
    AND (p.parent_id IS NULL
         OR NOT EXISTS (SELECT 1 FROM pages pp WHERE pp.id = p.parent_id AND pp.deleted_at IS NOT NULL))`;

// D1 caps a batch, so long statement lists go out in slices of 50.
async function runBatches(db: D1Database, stmts: D1PreparedStatement[]): Promise<void> {
  for (let i = 0; i < stmts.length; i += 50) {
    await db.batch(stmts.slice(i, i + 50));
  }
}

// Permanently remove pages (blocks, files, shares) from D1 and R2. Ids must
// already include every descendant.
//
// Files are gathered before anything is deleted, from two sources: the files
// rows attached to these pages, and the image/file blocks that reference them
// by ID. Missing the second source orphans R2 objects permanently — R2 has no
// cascade of its own, and the files.page_id FK is SET NULL, not CASCADE.
async function purgePages(
  db: D1Database,
  bucket: R2Bucket | undefined,
  pageIds: string[]
): Promise<{ deletedFiles: number }> {
  if (pageIds.length === 0) return { deletedFiles: 0 };

  const byPage = await selectIn(db, 'SELECT id FROM files WHERE page_id IN', pageIds);
  const byBlock = await selectIn(
    db,
    "SELECT content FROM blocks WHERE type IN ('image', 'file') AND page_id IN",
    pageIds
  );
  const candidates = new Set<string>();
  for (const row of byPage) candidates.add(row.id);
  for (const row of byBlock) {
    if (STORED_FILE_ID.test(row.content || '')) candidates.add(row.content);
  }

  // D1 doesn't support multi-statement transactions outside of batch, so we
  // use batch: dangling subpage links, blocks per page, then the pages.
  //
  // Subpage blocks that live in OTHER pages but point at a deleted page (their
  // `content` is the page id) go too, otherwise the parent document keeps a
  // link to a page that no longer exists.
  const stmts: D1PreparedStatement[] = [];
  for (let i = 0; i < pageIds.length; i += 50) {
    const slice = pageIds.slice(i, i + 50);
    stmts.push(
      db.prepare(`DELETE FROM blocks WHERE type = 'subpage' AND content IN (${slice.map(() => '?').join(',')})`).bind(...slice)
    );
  }
  for (const pid of pageIds) stmts.push(db.prepare('DELETE FROM blocks WHERE page_id = ?').bind(pid));
  for (const pid of pageIds) stmts.push(db.prepare('DELETE FROM pages WHERE id = ?').bind(pid));
  await runBatches(db, stmts);

  // A duplicated page shares its upload ids with the original, so a file is
  // only dropped once no surviving block references it (checked after the
  // blocks above are gone) — same rule as DELETE /blocks/:id.
  const survivors = new Set<string>();
  for (const row of await selectIn(
    db,
    "SELECT DISTINCT content FROM blocks WHERE type IN ('image', 'file') AND content IN",
    [...candidates]
  )) {
    survivors.add(row.content);
  }
  const orphaned = [...candidates].filter(fid => !survivors.has(fid));

  // Drop the R2 objects before the metadata. DeleteObject is free on R2.
  if (bucket && orphaned.length > 0) {
    await Promise.all(orphaned.map(fid => bucket.delete(fid)));
  }
  const fileStmts: D1PreparedStatement[] = [];
  for (let i = 0; i < orphaned.length; i += 50) {
    const slice = orphaned.slice(i, i + 50);
    fileStmts.push(db.prepare(`DELETE FROM files WHERE id IN (${slice.map(() => '?').join(',')})`).bind(...slice));
  }
  await runBatches(db, fileStmts);
  return { deletedFiles: orphaned.length };
}

// GET /api/pages/trash — also purges roots trashed longer than the retention
// window, so no cron is needed.
app.get('/pages/trash', async (c) => {
  const user = c.get('user');
  const cutoff = sqlTimestamp(Date.now() - TRASH_RETENTION_DAYS * 24 * 60 * 60 * 1000);
  const { results: expired } = await c.env.DB
    .prepare(`${TRASH_ROOTS_SQL} AND p.deleted_at < ?`)
    .bind(user.id, cutoff)
    .all<{ id: string }>();
  for (const root of expired) {
    await purgePages(c.env.DB, c.env.BUCKET, await collectDescendantPageIds(c, root.id));
  }

  const { results } = await c.env.DB.prepare(`${TRASH_ROOTS_SQL} ORDER BY p.deleted_at DESC`).bind(user.id).all();
  return c.json({ pages: results });
});

// DELETE /api/pages/trash — empty the trash (permanent).
app.delete('/pages/trash', async (c) => {
  const user = c.get('user');
  const { results } = await c.env.DB
    .prepare('SELECT id FROM pages WHERE deleted_at IS NOT NULL AND owner_user_id = ?')
    .bind(user.id)
    .all<{ id: string }>();
  const ids = results.map(r => r.id);
  const { deletedFiles } = await purgePages(c.env.DB, c.env.BUCKET, ids);
  return c.json({ success: true, deletedPages: ids.length, deletedFiles });
});

// POST /api/pages/:id/restore — bring a page back with the descendants that
// were trashed together with it (same deleted_at). If its parent is still in
// Trash (or gone) the page returns at the workspace root instead.
app.post('/pages/:id/restore', async (c) => {
  const id = c.req.param('id');
  const user = c.get('user');
  if (!(await pageOwnedBy(c.env.DB, id, user.id))) return c.json({ error: 'Not found' }, 404);
  const page: any = await c.env.DB.prepare('SELECT * FROM pages WHERE id = ?').bind(id).first();
  if (!page) return c.json({ error: 'Not found' }, 404);
  if (!page.deleted_at) return c.json({ page: normalizePage(page), restoredPages: 0 });

  const ids = await collectDescendantPageIds(c, id);
  const parent: any = page.parent_id
    ? await c.env.DB.prepare('SELECT deleted_at FROM pages WHERE id = ?').bind(page.parent_id).first()
    : null;
  const orphaned = Boolean(page.parent_id) && (!parent || parent.deleted_at !== null);

  const stmts = ids.map(pid =>
    c.env.DB.prepare('UPDATE pages SET deleted_at = NULL WHERE id = ? AND deleted_at = ?').bind(pid, page.deleted_at)
  );
  if (orphaned) stmts.push(c.env.DB.prepare('UPDATE pages SET parent_id = NULL WHERE id = ?').bind(id));
  await runBatches(c.env.DB, stmts);

  const fresh = await c.env.DB.prepare('SELECT * FROM pages WHERE id = ?').bind(id).first();
  return c.json({ page: normalizePage(fresh), restoredPages: ids.length });
});

// POST /api/pages/:id/duplicate — copy a page and its own blocks, placed right
// after the original among its siblings. Subpage blocks are dropped (child
// pages are not deep-copied, and a second link to the same child would be
// misleading). Image/file blocks keep pointing at the same upload id: the
// block and page delete paths only remove a file once nothing references it.
app.post('/pages/:id/duplicate', async (c) => {
  const db = c.env.DB;
  const user = c.get('user');
  const src: any = await db
    .prepare('SELECT * FROM pages WHERE id = ? AND deleted_at IS NULL')
    .bind(c.req.param('id'))
    .first();
  if (!src || !(await pageOwnedBy(db, src.id, user.id))) return c.json({ error: 'Not found' }, 404);

  const next: any = await db
    .prepare('SELECT MIN(position) AS pos FROM pages WHERE parent_id IS ?1 AND deleted_at IS NULL AND position > ?2')
    .bind(src.parent_id ?? null, src.position)
    .first();
  const position = next && next.pos !== null ? (src.position + next.pos) / 2 : src.position + 1000;

  const newId = crypto.randomUUID();
  const title = `${src.title || 'Untitled'} (copy)`.slice(0, 500);
  const { results: blocks } = await db
    .prepare("SELECT * FROM blocks WHERE page_id = ? AND type != 'subpage' ORDER BY position ASC")
    .bind(src.id)
    .all<any>();
  // Block ids are remapped so the copy owns its own tree; a parent that was
  // dropped (or missing) leaves the child at the top level.
  const idMap = new Map<string, string>();
  for (const b of blocks) idMap.set(b.id, crypto.randomUUID());

  // Page first, so the blocks' page_id FK is satisfied in every later slice.
  const stmts: D1PreparedStatement[] = [
    db.prepare(
      `INSERT INTO pages (id, title, icon, parent_id, position, cover, full_width, is_project, owner_user_id)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)`
    ).bind(newId, title, src.icon, src.parent_id ?? null, position, src.cover ?? null, src.full_width, src.is_project, user.id),
  ];
  for (const b of blocks) {
    stmts.push(
      db.prepare(
        `INSERT INTO blocks (id, page_id, type, content, checked, language, position, parent_id, collapsed, props)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)`
      ).bind(
        idMap.get(b.id), newId, b.type, b.content, b.checked, b.language, b.position,
        b.parent_id ? idMap.get(b.parent_id) ?? null : null, b.collapsed, b.props
      )
    );
  }
  try {
    await runBatches(db, stmts);
  } catch (err: any) {
    // Slices are separate batches: don't leave a half-copied page behind.
    console.error('Error in POST /pages/:id/duplicate:', err);
    await db.batch([
      db.prepare('DELETE FROM blocks WHERE page_id = ?').bind(newId),
      db.prepare('DELETE FROM pages WHERE id = ?').bind(newId),
    ]).catch(() => undefined);
    return c.json({ error: err?.message || 'Error duplicating page' }, 500);
  }

  const page = await db.prepare('SELECT * FROM pages WHERE id = ?').bind(newId).first();
  return c.json({ page: normalizePage(page), copiedBlocks: blocks.length });
});

// 2. POST /api/pages
app.post('/pages', async (c) => {
  const body = await c.req.json();
  const user = c.get('user');
  const id = crypto.randomUUID();
  const title = typeof body.title === 'string' ? body.title.slice(0, 500) : 'Untitled';
  const icon = typeof body.icon === 'string' ? body.icon.slice(0, 32) : '📄';
  const parent_id = typeof body.parent_id === 'string' ? body.parent_id : null;
  const position = Number.isFinite(body.position) ? Number(body.position) : 0;

  await c.env.DB.prepare(
    'INSERT INTO pages (id, title, icon, parent_id, position, owner_user_id) VALUES (?1, ?2, ?3, ?4, ?5, ?6)'
  ).bind(id, title, icon, parent_id, position, user.id).run();

  const blockId = crypto.randomUUID();
  await c.env.DB.prepare(
    'INSERT INTO blocks (id, page_id, type, content, position) VALUES (?1, ?2, ?3, ?4, ?5)'
  ).bind(blockId, id, 'paragraph', '', 0).run();

  const page = await c.env.DB.prepare('SELECT * FROM pages WHERE id = ?').bind(id).first();
  return c.json({ page: normalizePage(page) });
});

// 2.5 POST /api/pages/import
app.post('/pages/import', async (c) => {
  const body = await c.req.json();
  const user = c.get('user');
  const { markdown, title, parent_id } = body as { markdown?: unknown; title?: unknown; parent_id?: unknown };
  const id = crypto.randomUUID();
  const icon = '📄';

  const safeTitle = typeof title === 'string' ? title.slice(0, 500) : 'Imported';
  const safeParent = typeof parent_id === 'string' ? parent_id : null;

  const { blocks, detectedTitle } = parseMarkdownToBlocks(
    typeof markdown === 'string' ? markdown : '',
    safeTitle
  );

  const pageTitle = detectedTitle || safeTitle || 'Imported';

  await c.env.DB.prepare(
    'INSERT INTO pages (id, title, icon, parent_id, position, owner_user_id) VALUES (?1, ?2, ?3, ?4, 0, ?5)'
  ).bind(id, pageTitle, icon, safeParent, user.id).run();

  const statements = blocks.map((block, index) => {
    return c.env.DB.prepare(
      'INSERT INTO blocks (id, page_id, type, content, checked, position, language) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)'
    ).bind(crypto.randomUUID(), id, block.type, block.content, block.checked ? 1 : 0, index * 1000, block.language || '');
  });
  if (statements.length > 0) {
    // Cloudflare D1 limita las operaciones batch a 100 statements por llamada.
    // Para archivos medianos/grandes (como README o storyboard de >100 bloques),
    // enviamos en lotes de 50 para garantizar que nunca falle la inserción.
    for (let i = 0; i < statements.length; i += 50) {
      await c.env.DB.batch(statements.slice(i, i + 50));
    }
  }

  const page: any = normalizePage(await c.env.DB.prepare('SELECT * FROM pages WHERE id = ?').bind(id).first());
  const insertedBlocks = await c.env.DB.prepare('SELECT * FROM blocks WHERE page_id = ? ORDER BY position ASC').bind(id).all();
  page.blocks = insertedBlocks.results.map(normalizeBlock);
  return c.json({ page });
});

// 3. GET /api/pages/:id
// A trashed page is a 404 unless `?include_trashed=1` is passed — the editor
// uses that to show the "in Trash" banner for a page opened by URL.
app.get('/pages/:id', async (c) => {
  const id = c.req.param('id');
  const user = c.get('user');
  const page: any = await c.env.DB.prepare('SELECT * FROM pages WHERE id = ?').bind(id).first();

  if (!page || !(await pageOwnedBy(c.env.DB, id, user.id)) || (page.deleted_at && c.req.query('include_trashed') !== '1')) {
    return c.json({ error: 'Not found' }, 404);
  }

  const { results: blocks } = await c.env.DB.prepare(
    'SELECT * FROM blocks WHERE page_id = ? ORDER BY position ASC'
  ).bind(id).all();

  const { results: labels } = await c.env.DB.prepare(
    `SELECT l.id, l.name, l.color FROM page_labels pl
       JOIN labels l ON l.id = pl.label_id
       WHERE pl.page_id = ? AND l.owner_user_id = ?`
  ).bind(id, user.id).all();

  return c.json({ page: { ...normalizePage(page), blocks: blocks.map(normalizeBlock), labels: labels || [] } });
});

// 3.5 GET /api/pages/:id/export
app.get('/pages/:id/export', async (c) => {
  const id = c.req.param('id');
  const user = c.get('user');
  const page: any = await c.env.DB.prepare('SELECT * FROM pages WHERE id = ? AND deleted_at IS NULL').bind(id).first();
  if (!page || !(await pageOwnedBy(c.env.DB, id, user.id))) return c.json({ error: 'Not found' }, 404);

  const { results: blocks } = await c.env.DB.prepare(
    'SELECT * FROM blocks WHERE page_id = ? ORDER BY position ASC'
  ).bind(id).all();

  const markdown = blocksToMarkdown(blocks as any[]);

  return c.json({ markdown: markdown.trim(), title: page.title });
});

// 4. PUT /api/pages/:id
app.put('/pages/:id', async (c) => {
  const id = c.req.param('id');
  const user = c.get('user');
  const body = await c.req.json();
  // Pages in Trash are read-only until restored.
  const existing: any = await c.env.DB.prepare('SELECT deleted_at FROM pages WHERE id = ?').bind(id).first();
  if (!existing || !(await pageOwnedBy(c.env.DB, id, user.id)) || existing.deleted_at) return c.json({ error: 'Not found' }, 404);

  // Moving a page must not create a cycle and must stay inside the owner's tree.
  if (typeof body.parent_id === 'string' && body.parent_id) {
    const parentId = body.parent_id;
    const parent: any = await c.env.DB.prepare(
      'SELECT deleted_at FROM pages WHERE id = ? AND owner_user_id = ?'
    ).bind(parentId, user.id).first();
    if (!parent || parent.deleted_at) return c.json({ error: 'Invalid parent' }, 400);
    const descendants = await collectDescendantPageIds(c, id);
    if (descendants.includes(parentId)) return c.json({ error: 'Invalid parent' }, 400);
  }

  const lv = extractLabelIds((body || {}) as Record<string, unknown>);
  if ('error' in lv) return c.json({ error: lv.error }, 400);
  const labelIds = lv.value;
  if (labelIds !== undefined && !(await labelsOwnedBy(c.env.DB, labelIds, user.id))) {
    return c.json({ error: 'Label not found' }, 400);
  }

  const updates: string[] = [];
  const params: any[] = [];
  let index = 1;

  if (typeof body.title === 'string') { updates.push(`title = ?${index++}`); params.push(body.title.slice(0, 500)); }
  if (typeof body.icon === 'string') { updates.push(`icon = ?${index++}`); params.push(body.icon.slice(0, 32)); }
  if (body.parent_id === null || typeof body.parent_id === 'string') { updates.push(`parent_id = ?${index++}`); params.push(body.parent_id); }
  if (Number.isFinite(body.position)) { updates.push(`position = ?${index++}`); params.push(Number(body.position)); }
  if (typeof body.full_width === 'boolean') { updates.push(`full_width = ?${index++}`); params.push(body.full_width ? 1 : 0); }
  if (typeof body.is_project === 'boolean') { updates.push(`is_project = ?${index++}`); params.push(body.is_project ? 1 : 0); }
  // cover: a gradient/URL string, or null/'' to clear it.
  if (body.cover === null || typeof body.cover === 'string') {
    updates.push(`cover = ?${index++}`);
    params.push(body.cover ? body.cover.slice(0, 2048) : null);
  }
  // Starring a page is not an edit: leave updated_at (and search order) alone.
  const touchesContent = updates.length > 0;
  if (typeof body.is_favorite === 'boolean') { updates.push(`is_favorite = ?${index++}`); params.push(body.is_favorite ? 1 : 0); }

  if (updates.length > 0) {
    if (touchesContent) updates.push(`updated_at = datetime('now')`);
    params.push(id);
    const query = `UPDATE pages SET ${updates.join(', ')} WHERE id = ?${index}`;
    await c.env.DB.prepare(query).bind(...params).run();
  }

  const page = await c.env.DB.prepare('SELECT * FROM pages WHERE id = ?').bind(id).first();
  if (labelIds !== undefined) await replacePageLabels(c.env.DB, id, labelIds);
  const { results: labels } = await c.env.DB.prepare(
    `SELECT l.id, l.name, l.color FROM page_labels pl
       JOIN labels l ON l.id = pl.label_id
       WHERE pl.page_id = ? AND l.owner_user_id = ?`
  ).bind(id, user.id).all();
  return c.json({ page: { ...normalizePage(page), labels: labels || [] } });
});

// 5. DELETE /api/pages/:id — moves the page and all its descendants to Trash
// (soft delete). Descendants that were already in Trash keep their earlier
// timestamp, so restoring this page does not resurrect them.
app.delete('/pages/:id', async (c) => {
  const id = c.req.param('id');
  const user = c.get('user');
  if (!(await pageOwnedBy(c.env.DB, id, user.id))) return c.json({ error: 'Not found' }, 404);
  const pageIds = await collectDescendantPageIds(c, id);
  const now = sqlTimestamp();
  const stmts = pageIds.map(pid =>
    c.env.DB.prepare('UPDATE pages SET deleted_at = ? WHERE id = ? AND deleted_at IS NULL').bind(now, pid)
  );
  let trashed = 0;
  for (let i = 0; i < stmts.length; i += 50) {
    const results = await c.env.DB.batch(stmts.slice(i, i + 50));
    for (const r of results) trashed += (r as any).meta?.changes ?? 0;
  }
  return c.json({ success: true, deletedPages: trashed });
});

// 5a. DELETE /api/pages/:id/permanent — the real, irreversible delete
// (cascade: subpages, blocks and their files).
app.delete('/pages/:id/permanent', async (c) => {
  const user = c.get('user');
  if (!(await pageOwnedBy(c.env.DB, c.req.param('id'), user.id))) return c.json({ error: 'Not found' }, 404);
  const pageIds = await collectDescendantPageIds(c, c.req.param('id'));
  const { deletedFiles } = await purgePages(c.env.DB, c.env.BUCKET, pageIds);
  return c.json({ success: true, deletedPages: pageIds.length, deletedFiles });
});

// 5b. GET /api/pages/:id/cascade-count
app.get('/pages/:id/cascade-count', async (c) => {
  const id = c.req.param('id');
  const user = c.get('user');
  if (!(await pageOwnedBy(c.env.DB, id, user.id))) return c.json({ error: 'Not found' }, 404);
  const pageIds = await collectDescendantPageIds(c, id);
  if (pageIds.length === 0) return c.json({ pages: 0, blocks: 0 });
  const placeholders = pageIds.map(() => '?').join(',');
  const row = await c.env.DB
    .prepare(`SELECT COUNT(*) AS n FROM blocks WHERE page_id IN (${placeholders})`)
    .bind(...pageIds)
    .first<{ n: number }>();
  return c.json({ pages: pageIds.length, blocks: row?.n ?? 0 });
});

// BFS over parent_id to collect all descendants (including the root).
// `liveOnly` skips subtrees in Trash, so a public share link never exposes them.
async function collectDescendantPageIds(
  c: Context<AppEnv>,
  rootId: string,
  liveOnly = false
): Promise<string[]> {
  const result: string[] = [];
  const queue: string[] = [rootId];
  const childrenSql = liveOnly
    ? 'SELECT id FROM pages WHERE parent_id = ? AND deleted_at IS NULL'
    : 'SELECT id FROM pages WHERE parent_id = ?';
  while (queue.length > 0) {
    const current = queue.shift()!;
    result.push(current);
    const { results } = await c.env.DB
      .prepare(childrenSql)
      .bind(current)
      .all<{ id: string }>();
    for (const r of results) queue.push(r.id);
  }
  return result;
}

// Run a `... IN (...)` lookup in chunks. D1 caps a query at 100 bound
// parameters, so a wide page tree would otherwise blow up on the placeholder
// list. `sqlPrefix` must end with the IN keyword.
async function selectIn(db: D1Database, sqlPrefix: string, ids: string[]): Promise<any[]> {
  const out: any[] = [];
  for (let i = 0; i < ids.length; i += 50) {
    const slice = ids.slice(i, i + 50);
    const { results } = await db
      .prepare(`${sqlPrefix} (${slice.map(() => '?').join(',')})`)
      .bind(...slice)
      .all();
    out.push(...((results || []) as any[]));
  }
  return out;
}

// 6. POST /api/pages/:pageId/blocks
app.post('/pages/:pageId/blocks', async (c) => {
  const pageId = c.req.param('pageId');
  const body = await c.req.json();
  const user = c.get('user');
  const page = await c.env.DB.prepare('SELECT id FROM pages WHERE id = ? AND deleted_at IS NULL').bind(pageId).first();
  if (!page || !(await pageOwnedBy(c.env.DB, pageId, user.id))) {
    return c.json({ error: 'Page not found' }, 404);
  }
  const id = crypto.randomUUID();

  const type = typeof body.type === 'string' ? body.type.slice(0, 32) : 'paragraph';
  const content = typeof body.content === 'string' ? body.content : '';
  const position = Number.isFinite(body.position) ? Number(body.position) : 0;
  const language = typeof body.language === 'string' ? body.language.slice(0, 100) : '';
  // Optional props object (width/align/caption, ...); invalid or oversized
  // values fall back to the empty default.
  const props = serializeBlockProps(body.props) ?? '{}';
  // Optional parent_id: if a non-empty string is sent we accept it; anything
  // else (including explicit null) means "no parent". We validate that it
  // belongs to the same page so we don't create cross-page references.
  let parent_id: string | null = null;
  if (typeof body.parent_id === 'string' && body.parent_id.length > 0) {
    const parentCheck: any = await c.env.DB.prepare(
      'SELECT id, page_id FROM blocks WHERE id = ?'
    ).bind(body.parent_id).first();
    if (parentCheck && parentCheck.page_id === pageId) {
      parent_id = parentCheck.id;
    }
  }

  await c.env.DB.prepare(
    'INSERT INTO blocks (id, page_id, type, content, position, parent_id, language, props) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)'
  ).bind(id, pageId, type, content, position, parent_id, language, props).run();

  const block: any = await c.env.DB.prepare('SELECT * FROM blocks WHERE id = ?').bind(id).first();
  return c.json({ block: normalizeBlock(block) });
});

// 7. PUT /api/blocks/:id
app.put('/blocks/:id', async (c) => {
  const id = c.req.param('id');
  const body = await c.req.json();
  const user = c.get('user');
  const blockPage: any = await c.env.DB.prepare('SELECT page_id FROM blocks WHERE id = ?').bind(id).first();
  if (!blockPage || !(await pageOwnedBy(c.env.DB, blockPage.page_id, user.id))) {
    return c.json({ error: 'Not found' }, 404);
  }

  const updates: string[] = [];
  const params: any[] = [];
  let index = 1;

  if (typeof body.content === 'string') { updates.push(`content = ?${index++}`); params.push(body.content); }
  if (typeof body.type === 'string') { updates.push(`type = ?${index++}`); params.push(body.type.slice(0, 32)); }
  if (typeof body.checked === 'boolean') { updates.push(`checked = ?${index++}`); params.push(body.checked ? 1 : 0); }
  if (typeof body.language === 'string') { updates.push(`language = ?${index++}`); params.push(body.language.slice(0, 100)); }
  if (Number.isFinite(body.position)) { updates.push(`position = ?${index++}`); params.push(Number(body.position)); }
  // parent_id: accept a non-empty string or explicit null. Any other value
  // (undefined, number, object) we ignore to avoid corrupting the tree.
  // If it's a string, validate the parent exists and lives in the same page.
  if (body.parent_id === null) {
    updates.push(`parent_id = ?${index++}`); params.push(null);
  } else if (typeof body.parent_id === 'string' && body.parent_id.length > 0) {
    const parentCheck: any = await c.env.DB.prepare(
      'SELECT id, page_id FROM blocks WHERE id = ?'
    ).bind(body.parent_id).first();
    const own: any = await c.env.DB.prepare(
      'SELECT page_id FROM blocks WHERE id = ?'
    ).bind(id).first();
    if (parentCheck && own && parentCheck.page_id === own.page_id) {
      // Also avoid creating cycles: if the destination is a descendant of
      // this block, we silently reject it.
      const isCycle = await isDescendantBlock(c.env.DB, body.parent_id, id);
      if (!isCycle) {
        updates.push(`parent_id = ?${index++}`); params.push(body.parent_id);
      }
    }
  }
  // collapsed: 0/1 boolean
  if (typeof body.collapsed === 'boolean') {
    updates.push(`collapsed = ?${index++}`); params.push(body.collapsed ? 1 : 0);
  }
  // props replaces the whole object (the editor always sends the full bag);
  // a non-object or oversized value is ignored.
  const propsJson = serializeBlockProps(body.props);
  if (propsJson !== null) { updates.push(`props = ?${index++}`); params.push(propsJson); }

  updates.push(`updated_at = datetime('now')`);
  params.push(id);

  if (updates.length > 1) {
    const query = `UPDATE blocks SET ${updates.join(', ')} WHERE id = ?${index}`;
    await c.env.DB.prepare(query).bind(...params).run();
  }

  const block: any = await c.env.DB.prepare('SELECT * FROM blocks WHERE id = ?').bind(id).first();
  return c.json({ block: normalizeBlock(block) });
});

// 8. DELETE /api/blocks/:id
// An image/file block owns its upload, so removing the block has to remove the
// bytes too. But the same file id can be referenced by several blocks (a
// copied or duplicated image), so the upload is only dropped once no block
// points at it any more — deleting one copy must not break the others.
// With ?keep_file=1 the upload stays (the editor's undo can bring the block
// back); it is then cleaned up with its page, like any file tied to a page.
app.delete('/blocks/:id', async (c) => {
  const id = c.req.param('id');
  const user = c.get('user');
  const block: any = await c.env.DB.prepare('SELECT page_id, type, content FROM blocks WHERE id = ?').bind(id).first();
  if (!block || !(await pageOwnedBy(c.env.DB, block.page_id, user.id))) {
    return c.json({ error: 'Not found' }, 404);
  }
  await c.env.DB.prepare('DELETE FROM blocks WHERE id = ?').bind(id).run();

  if (c.req.query('keep_file') === '1') return c.json({ success: true });
  if (!block || (block.type !== 'image' && block.type !== 'file')) {
    return c.json({ success: true });
  }
  if (!STORED_FILE_ID.test(block.content || '')) {
    return c.json({ success: true });
  }

  const stillReferenced: any = await c.env.DB
    .prepare("SELECT 1 AS x FROM blocks WHERE type IN ('image', 'file') AND content = ? LIMIT 1")
    .bind(block.content)
    .first();
  if (stillReferenced) return c.json({ success: true });

  await c.env.DB.prepare('DELETE FROM files WHERE id = ?').bind(block.content).run();
  if (c.env.BUCKET) await c.env.BUCKET.delete(block.content);
  return c.json({ success: true });
});

// 9. PUT /api/blocks/reorder
app.put('/blocks/reorder', async (c) => {
  const body = await c.req.json();
  const blocks = Array.isArray(body.blocks) ? body.blocks as { id: unknown; position: unknown }[] : [];
  const safe = blocks
    .filter(b => b && typeof b === 'object' && typeof b.id === 'string' && Number.isFinite(b.position))
    .map(b => ({ id: b.id as string, position: Number(b.position) }));

  const user = c.get('user');
  const ids = safe.map(b => b.id);
  const owners = new Map<string, string | null>();
  for (let i = 0; i < ids.length; i += 50) {
    const slice = ids.slice(i, i + 50);
    const { results } = await c.env.DB
      .prepare(
        `SELECT b.id, p.owner_user_id AS owner
         FROM blocks b JOIN pages p ON p.id = b.page_id
         WHERE b.id IN (${slice.map(() => '?').join(',')})`
      )
      .bind(...slice)
      .all<{ id: string; owner: string | null }>();
    for (const row of results || []) owners.set(row.id, row.owner);
  }
  for (const id of ids) {
    if (owners.get(id) !== user.id) return c.json({ error: 'Not found' }, 404);
  }
  
  try {
    const statements = safe.map(block => 
      c.env.DB.prepare('UPDATE blocks SET position = ?1, updated_at = datetime(\'now\') WHERE id = ?2')
        .bind(block.position, block.id)
    );
    
    if (statements.length > 0) {
      await c.env.DB.batch(statements);
    }
    return c.json({ success: true });
  } catch (e) {
    return c.json({ success: false, error: String(e) }, 500);
  }
});

// 9b. GET /api/search — global search by pages and block content
app.get('/search', async (c) => {
  const q = (c.req.query('q') || '').trim();
  if (!q) return c.json({ results: [] });

  const user = c.get('user');
  const pattern = `%${q}%`;

  const { results: matchedPages } = await c.env.DB.prepare(
    'SELECT id, title, icon, updated_at FROM pages WHERE title LIKE ? AND owner_user_id = ? AND deleted_at IS NULL ORDER BY updated_at DESC LIMIT 10'
  ).bind(pattern, user.id).all();

  const { results: matchedBlocks } = await c.env.DB.prepare(
    `SELECT b.id, b.page_id, b.content, b.type, b.updated_at, p.title as page_title, p.icon as page_icon
     FROM blocks b
     JOIN pages p ON b.page_id = p.id
     WHERE b.content LIKE ? AND b.type NOT IN ('divider', 'subpage') AND p.deleted_at IS NULL AND p.owner_user_id = ?
     ORDER BY b.updated_at DESC LIMIT 25`
  ).bind(pattern, user.id).all();

  const { results: matchedLabels } = await c.env.DB.prepare(
    `SELECT id, name FROM labels
     WHERE owner_user_id = ? AND name LIKE ?
     ORDER BY name COLLATE NOCASE ASC LIMIT 5`
  ).bind(user.id, pattern).all();

  const results: any[] = [];

  for (const l of (matchedLabels as any[])) {
    results.push({
      id: l.id,
      page_id: '',
      title: l.name,
      icon: '🏷️',
      match_type: 'label',
      snippet: '',
      updated_at: '',
    });
  }

  for (const p of (matchedPages as any[])) {
    results.push({
      id: p.id,
      page_id: p.id,
      title: p.title || 'Untitled',
      icon: p.icon || '📄',
      match_type: 'page',
      snippet: p.title,
      updated_at: p.updated_at,
    });
  }

  for (const b of (matchedBlocks as any[])) {
    results.push({
      id: b.id,
      page_id: b.page_id,
      title: b.page_title || 'Untitled',
      icon: b.page_icon || '📄',
      match_type: 'block',
      block_type: b.type,
      snippet: b.content.slice(0, 140),
      updated_at: b.updated_at,
    });
  }

  return c.json({ results });
});

// 9b.5 Calendar events (auth-gated) -----------------------------------------
// Same contract as the Express backend (server/index.ts). Times are wall-clock
// "HH:MM" strings (or null = all day); no timezone handling.

app.get('/events', async (c) => {
  const range = validateEventRange(c.req.query('from') || '', c.req.query('to') || '');
  if ('error' in range) return c.json({ error: range.error }, 400);
  const user = c.get('user');
  const order = 'ORDER BY event_date ASC, (start_time IS NULL) DESC, start_time ASC, id ASC';
  const stmt = range.value
    ? c.env.DB.prepare(
        `SELECT * FROM events WHERE owner_user_id = ? AND event_date >= ? AND event_date <= ? ${order}`
      ).bind(user.id, range.value.from, range.value.to)
    : c.env.DB.prepare(`SELECT * FROM events WHERE owner_user_id = ? ${order}`).bind(user.id);
  const { results } = await stmt.all();
  const rows = (results || []) as any[];
  const labelsByEvent = await eventLabelsMap(c.env.DB, rows.map((row) => row.id));
  return c.json({ events: rows.map((row) => ({ ...row, labels: labelsByEvent.get(row.id) ?? [] })) });
});

app.post('/events', async (c) => {
  const body = await c.req.json().catch(() => null);
  const v = validateEventInput(body);
  if ('error' in v) return c.json({ error: v.error }, 400);
  const lv = extractLabelIds((body || {}) as Record<string, unknown>);
  if ('error' in lv) return c.json({ error: lv.error }, 400);
  const labelIds = lv.value;
  const id = crypto.randomUUID();
  const user = c.get('user');
  if (labelIds !== undefined && !(await labelsOwnedBy(c.env.DB, labelIds, user.id))) {
    return c.json({ error: 'Label not found' }, 400);
  }
  await c.env.DB.prepare(
    'INSERT INTO events (id, title, event_date, start_time, end_time, owner_user_id) VALUES (?, ?, ?, ?, ?, ?)'
  ).bind(id, v.value.title, v.value.event_date, v.value.start_time, v.value.end_time, user.id).run();
  if (labelIds !== undefined) await replaceEventLabels(c.env.DB, id, labelIds);
  const event: any = await c.env.DB.prepare('SELECT * FROM events WHERE id = ?').bind(id).first();
  const labels = (await eventLabelsMap(c.env.DB, [id])).get(id) ?? [];
  return c.json({ event: { ...event, labels } });
});

app.put('/events/:id', async (c) => {
  const id = c.req.param('id');
  const user = c.get('user');
  const existing = await c.env.DB.prepare('SELECT id FROM events WHERE id = ? AND owner_user_id = ?').bind(id, user.id).first();
  if (!existing) return c.json({ error: 'Not found' }, 404);
  const body = await c.req.json().catch(() => null);
  const v = validateEventInput(body);
  if ('error' in v) return c.json({ error: v.error }, 400);
  const lv = extractLabelIds((body || {}) as Record<string, unknown>);
  if ('error' in lv) return c.json({ error: lv.error }, 400);
  const labelIds = lv.value;
  if (labelIds !== undefined && !(await labelsOwnedBy(c.env.DB, labelIds, user.id))) {
    return c.json({ error: 'Label not found' }, 400);
  }
  await c.env.DB.prepare(
    `UPDATE events SET title = ?, event_date = ?, start_time = ?, end_time = ?, updated_at = datetime('now') WHERE id = ?`
  ).bind(v.value.title, v.value.event_date, v.value.start_time, v.value.end_time, id).run();
  if (labelIds !== undefined) await replaceEventLabels(c.env.DB, id, labelIds);
  const event: any = await c.env.DB.prepare('SELECT * FROM events WHERE id = ?').bind(id).first();
  const labels = (await eventLabelsMap(c.env.DB, [id])).get(id) ?? [];
  return c.json({ event: { ...event, labels } });
});

app.delete('/events/:id', async (c) => {
  const id = c.req.param('id');
  const user = c.get('user');
  const existing = await c.env.DB.prepare('SELECT id FROM events WHERE id = ? AND owner_user_id = ?').bind(id, user.id).first();
  if (!existing) return c.json({ error: 'Not found' }, 404);
  const { meta } = await c.env.DB.prepare('DELETE FROM events WHERE id = ?').bind(id).run();
  return c.json({ success: true, deleted: meta.changes });
});

// 9b.6 Tasks (auth-gated, module-gated) -------------------------------------
// Same contract as the Express backend (server/index.ts). Task ownership is
// the creator (`owner_user_id`); sharing does not apply (plan-04a T3).

const TASK_DUE_FILTERS = ['overdue', 'today', 'upcoming', 'actionable', 'all'];
const TASK_STATUS_FILTERS = [...TASK_STATUSES, 'all'];
const TASK_SELECT = 'SELECT id, title, due_date, start_date, end_date, due_time, end_time, status, priority, page_id, completed_at FROM tasks';

function toTask(row: any, today: string) {
  return {
    id: row.id,
    title: row.title,
    due_date: row.due_date,
    start_date: row.start_date ?? null,
    end_date: row.end_date ?? null,
    due_time: row.due_time ?? null,
    end_time: row.end_time ?? null,
    status: row.status,
    priority: row.priority ?? 'normal',
    page_id: row.page_id ?? null,
    completed_at: row.completed_at ?? null,
    bucket: taskBucket(row, today),
  };
}

app.get('/tasks', async (c) => {
  if (!featureEnabled(c, 'tasks')) return c.json({ error: 'Not found' }, 404);

  const due = c.req.query('due') || 'all';
  if (!TASK_DUE_FILTERS.includes(due)) return c.json({ error: 'Invalid due filter' }, 400);

  const rawStatus = c.req.query('status');
  const status = rawStatus || (due === 'all' ? 'all' : 'open');
  if (!TASK_STATUS_FILTERS.includes(status)) return c.json({ error: 'Invalid status filter' }, 400);

  const from = c.req.query('from') || '';
  const to = c.req.query('to') || '';
  if ((from && !isValidYmd(from)) || (to && !isValidYmd(to)) || (from && to && from > to)) {
    return c.json({ error: 'Invalid date range' }, 400);
  }

  const user = c.get('user');
  const timezone = timezoneOf(c);
  const today = todayIn(timezone);
  const wheres = ['owner_user_id = ?'];
  const params: any[] = [user.id];

  if (due === 'overdue') {
    wheres.push('due_date < ?');
    params.push(today);
  } else if (due === 'today') {
    wheres.push('due_date = ?');
    params.push(today);
  } else if (due === 'upcoming') {
    wheres.push('due_date > ?');
    params.push(today);
  } else if (due === 'actionable') {
    wheres.push('due_date <= ?');
    params.push(today);
  }

  if (status !== 'all') {
    wheres.push('status = ?');
    params.push(status);
  }
  if (from) {
    wheres.push('due_date >= ?');
    params.push(from);
  }
  if (to) {
    wheres.push('due_date <= ?');
    params.push(to);
  }

  const { results } = await c.env.DB
    .prepare(
      `${TASK_SELECT} WHERE ${wheres.join(' AND ')}
       ORDER BY due_date ASC,
         CASE priority WHEN 'high' THEN 0 WHEN 'normal' THEN 1 ELSE 2 END ASC,
         (due_time IS NULL) DESC, due_time ASC, id ASC`
    )
    .bind(...params)
    .all();

  const rows = (results || []) as any[];
  const labelsByTask = await taskLabelsMap(c.env.DB, rows.map((row) => row.id));

  return c.json({
    tasks: rows.map((row) => ({ ...toTask(row, today), labels: labelsByTask.get(row.id) ?? [] })),
    today,
    timezone,
  });
});

app.post('/tasks', async (c) => {
  if (!featureEnabled(c, 'tasks')) return c.json({ error: 'Not found' }, 404);

  const body = await c.req.json().catch(() => null);
  const v = validateTaskInput(body, false);
  if ('error' in v) return c.json({ error: v.error }, 400);
  const lv = extractLabelIds((body || {}) as Record<string, unknown>);
  if ('error' in lv) return c.json({ error: lv.error }, 400);
  const labelIds = lv.value;

  const user = c.get('user');
  if (labelIds !== undefined && !(await labelsOwnedBy(c.env.DB, labelIds, user.id))) {
    return c.json({ error: 'Label not found' }, 400);
  }
  const pageId = v.value.page_id ?? null;
  if (pageId && !(await pageOwnedBy(c.env.DB, pageId, user.id))) {
    return c.json({ error: 'Page not found' }, 400);
  }

  const id = crypto.randomUUID();
  await c.env.DB.prepare(
    `INSERT INTO tasks (id, owner_user_id, title, due_date, start_date, end_date, due_time, end_time, status, priority, page_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?)`
  ).bind(id, user.id, v.value.title, v.value.due_date, v.value.start_date ?? null, v.value.end_date ?? null, v.value.due_time ?? null, v.value.end_time ?? null, v.value.priority ?? 'normal', pageId).run();

  if (labelIds !== undefined) await replaceTaskLabels(c.env.DB, id, labelIds);

  const row = await c.env.DB.prepare(`${TASK_SELECT} WHERE id = ?`).bind(id).first();
  const labels = (await taskLabelsMap(c.env.DB, [id])).get(id) ?? [];
  return c.json({ task: { ...toTask(row, todayIn(timezoneOf(c))), labels } });
});

app.patch('/tasks/:id', async (c) => {
  if (!featureEnabled(c, 'tasks')) return c.json({ error: 'Not found' }, 404);

  const id = c.req.param('id');
  const user = c.get('user');
  const existing: any = await c.env.DB
    .prepare('SELECT * FROM tasks WHERE id = ? AND owner_user_id = ?')
    .bind(id, user.id)
    .first();
  if (!existing) return c.json({ error: 'Not found' }, 404);

  const body = await c.req.json().catch(() => null);
  const v = validateTaskInput(body, true, existing);
  if ('error' in v) return c.json({ error: v.error }, 400);
  const lv = extractLabelIds((body || {}) as Record<string, unknown>);
  if ('error' in lv) return c.json({ error: lv.error }, 400);
  const labelIds = lv.value;

  if (labelIds !== undefined && !(await labelsOwnedBy(c.env.DB, labelIds, user.id))) {
    return c.json({ error: 'Label not found' }, 400);
  }

  if (v.value.page_id && !(await pageOwnedBy(c.env.DB, v.value.page_id, user.id))) {
    return c.json({ error: 'Page not found' }, 400);
  }

  const sets: string[] = [];
  const params: any[] = [];
  if (v.value.title !== undefined) {
    sets.push('title = ?');
    params.push(v.value.title);
  }
  if (v.value.due_date !== undefined) {
    sets.push('due_date = ?');
    params.push(v.value.due_date);
  }
  if (v.value.start_date !== undefined) {
    sets.push('start_date = ?');
    params.push(v.value.start_date);
  }
  if (v.value.end_date !== undefined) {
    sets.push('end_date = ?');
    params.push(v.value.end_date);
  }
  if (v.value.due_time !== undefined) {
    sets.push('due_time = ?');
    params.push(v.value.due_time);
  }
  if (v.value.end_time !== undefined) {
    sets.push('end_time = ?');
    params.push(v.value.end_time);
  }
  if (v.value.status !== undefined) {
    sets.push('status = ?');
    params.push(v.value.status);
    if (v.value.status === 'done' && existing.status !== 'done') {
      sets.push("completed_at = datetime('now')");
    } else if (v.value.status !== 'done' && existing.status === 'done') {
      sets.push('completed_at = NULL');
    }
  }
  if (v.value.priority !== undefined) {
    sets.push('priority = ?');
    params.push(v.value.priority);
  }
  if (v.value.page_id !== undefined) {
    sets.push('page_id = ?');
    params.push(v.value.page_id);
  }
  sets.push("updated_at = datetime('now')");
  params.push(id);

  await c.env.DB.prepare(`UPDATE tasks SET ${sets.join(', ')} WHERE id = ?`).bind(...params).run();
  if (labelIds !== undefined) await replaceTaskLabels(c.env.DB, id, labelIds);
  const row = await c.env.DB.prepare(`${TASK_SELECT} WHERE id = ?`).bind(id).first();
  const labels = (await taskLabelsMap(c.env.DB, [id])).get(id) ?? [];
  return c.json({ task: { ...toTask(row, todayIn(timezoneOf(c))), labels } });
});

app.delete('/tasks/:id', async (c) => {
  if (!featureEnabled(c, 'tasks')) return c.json({ error: 'Not found' }, 404);

  const id = c.req.param('id');
  const user = c.get('user');
  const existing = await c.env.DB
    .prepare('SELECT id FROM tasks WHERE id = ? AND owner_user_id = ?')
    .bind(id, user.id)
    .first();
  if (!existing) return c.json({ error: 'Not found' }, 404);

  await c.env.DB.prepare('DELETE FROM tasks WHERE id = ?').bind(id).run();
  return c.json({ success: true });
});

// 9b.7 Labels (auth-gated; labels are per-user, plan-06 LB1) -----------------
// Same contract as the Express backend (server/index.ts).

async function labelsOwnedBy(db: D1Database, ids: string[], userId: string): Promise<boolean> {
  if (ids.length === 0) return true;
  const placeholders = ids.map(() => '?').join(',');
  const row: any = await db
    .prepare(`SELECT COUNT(*) AS n FROM labels WHERE id IN (${placeholders}) AND owner_user_id = ?`)
    .bind(...ids, userId)
    .first();
  return (row?.n ?? 0) === ids.length;
}

async function taskLabelsMap(db: D1Database, taskIds: string[]): Promise<Map<string, { id: string; name: string; color: string | null }[]>> {
  const map = new Map<string, { id: string; name: string; color: string | null }[]>();
  if (taskIds.length === 0) return map;
  const rows = await selectIn(
    db,
    'SELECT tl.task_id AS item_id, l.id, l.name, l.color FROM task_labels tl JOIN labels l ON l.id = tl.label_id WHERE tl.task_id IN',
    taskIds
  );
  for (const row of rows) {
    const list = map.get(row.item_id) ?? [];
    list.push({ id: row.id, name: row.name, color: row.color ?? null });
    map.set(row.item_id, list);
  }
  return map;
}

async function eventLabelsMap(db: D1Database, eventIds: string[]): Promise<Map<string, { id: string; name: string; color: string | null }[]>> {
  const map = new Map<string, { id: string; name: string; color: string | null }[]>();
  if (eventIds.length === 0) return map;
  const rows = await selectIn(
    db,
    'SELECT el.event_id AS item_id, l.id, l.name, l.color FROM event_labels el JOIN labels l ON l.id = el.label_id WHERE el.event_id IN',
    eventIds
  );
  for (const row of rows) {
    const list = map.get(row.item_id) ?? [];
    list.push({ id: row.id, name: row.name, color: row.color ?? null });
    map.set(row.item_id, list);
  }
  return map;
}

async function replaceTaskLabels(db: D1Database, taskId: string, labelIds: string[]): Promise<void> {
  const stmts = [db.prepare('DELETE FROM task_labels WHERE task_id = ?').bind(taskId)];
  for (const labelId of labelIds) {
    stmts.push(db.prepare('INSERT INTO task_labels (task_id, label_id) VALUES (?, ?)').bind(taskId, labelId));
  }
  await db.batch(stmts);
}

async function replaceEventLabels(db: D1Database, eventId: string, labelIds: string[]): Promise<void> {
  const stmts = [db.prepare('DELETE FROM event_labels WHERE event_id = ?').bind(eventId)];
  for (const labelId of labelIds) {
    stmts.push(db.prepare('INSERT INTO event_labels (event_id, label_id) VALUES (?, ?)').bind(eventId, labelId));
  }
  await db.batch(stmts);
}

async function replacePageLabels(db: D1Database, pageId: string, labelIds: string[]): Promise<void> {
  const stmts = [db.prepare('DELETE FROM page_labels WHERE page_id = ?').bind(pageId)];
  for (const labelId of labelIds) {
    stmts.push(db.prepare('INSERT INTO page_labels (page_id, label_id) VALUES (?, ?)').bind(pageId, labelId));
  }
  await db.batch(stmts);
}

app.get('/labels', async (c) => {
  const user = c.get('user');
  const { results } = await c.env.DB.prepare(
    'SELECT id, name, color FROM labels WHERE owner_user_id = ? ORDER BY name COLLATE NOCASE ASC'
  ).bind(user.id).all();
  return c.json({ labels: results || [] });
});

app.post('/labels', async (c) => {
  const body = (await c.req.json().catch(() => null)) || {};
  const v = validateLabelName(body.name);
  if ('error' in v) return c.json({ error: v.error }, 400);
  const cv = validateLabelColor(body.color ?? null);
  if ('error' in cv) return c.json({ error: cv.error }, 400);

  const user = c.get('user');
  const duplicate = await c.env.DB.prepare(
    'SELECT id FROM labels WHERE owner_user_id = ? AND name = ? COLLATE NOCASE'
  ).bind(user.id, v.value).first();
  if (duplicate) return c.json({ error: 'Label already exists' }, 409);

  const id = crypto.randomUUID();
  await c.env.DB.prepare(
    'INSERT INTO labels (id, owner_user_id, name, color) VALUES (?, ?, ?, ?)'
  ).bind(id, user.id, v.value, cv.value).run();
  return c.json({ label: { id, name: v.value, color: cv.value } });
});

app.patch('/labels/:id', async (c) => {
  const id = c.req.param('id');
  const user = c.get('user');
  const existing: any = await c.env.DB.prepare(
    'SELECT id, name, color FROM labels WHERE id = ? AND owner_user_id = ?'
  ).bind(id, user.id).first();
  if (!existing) return c.json({ error: 'Not found' }, 404);

  const body = (await c.req.json().catch(() => null)) || {};
  const v = validateLabelName(body.name);
  if ('error' in v) return c.json({ error: v.error }, 400);

  const duplicate = await c.env.DB.prepare(
    'SELECT id FROM labels WHERE owner_user_id = ? AND name = ? COLLATE NOCASE AND id != ?'
  ).bind(user.id, v.value, id).first();
  if (duplicate) return c.json({ error: 'Label already exists' }, 409);

  let newColor: string | null = existing.color ?? null;
  if (body.color !== undefined) {
    const cv = validateLabelColor(body.color);
    if ('error' in cv) return c.json({ error: cv.error }, 400);
    newColor = cv.value;
  }

  await c.env.DB.prepare('UPDATE labels SET name = ?, color = ? WHERE id = ?').bind(v.value, newColor, id).run();
  return c.json({ label: { id, name: v.value, color: newColor } });
});

app.delete('/labels/:id', async (c) => {
  const id = c.req.param('id');
  const user = c.get('user');
  const { meta } = await c.env.DB.prepare(
    'DELETE FROM labels WHERE id = ? AND owner_user_id = ?'
  ).bind(id, user.id).run();
  if ((meta?.changes ?? 0) === 0) return c.json({ error: 'Not found' }, 404);
  return c.json({ success: true });
});

app.get('/labels/:id/items', async (c) => {
  const id = c.req.param('id');
  const user = c.get('user');
  const label: any = await c.env.DB.prepare(
    'SELECT id, name, color FROM labels WHERE id = ? AND owner_user_id = ?'
  ).bind(id, user.id).first();
  if (!label) return c.json({ error: 'Not found' }, 404);

  const today = todayIn(timezoneOf(c));

  const { results: pages } = await c.env.DB.prepare(
    `SELECT p.id, p.title, p.icon FROM page_labels pl
       JOIN pages p ON p.id = pl.page_id
       WHERE pl.label_id = ? AND p.owner_user_id = ? AND p.deleted_at IS NULL
       ORDER BY p.title COLLATE NOCASE ASC`
  ).bind(id, user.id).all();

  const { results: taskRows } = await c.env.DB.prepare(
    `SELECT t.id, t.title, t.due_date, t.start_date, t.end_date, t.due_time, t.end_time, t.status, t.priority, t.page_id, t.completed_at
       FROM task_labels tl JOIN tasks t ON t.id = tl.task_id
       WHERE tl.label_id = ? AND t.owner_user_id = ?
       ORDER BY t.due_date ASC,
         CASE t.priority WHEN 'high' THEN 0 WHEN 'normal' THEN 1 ELSE 2 END ASC,
         (t.due_time IS NULL) DESC, t.due_time ASC, t.id ASC`
  ).bind(id, user.id).all();

  const { results: eventRows } = await c.env.DB.prepare(
    `SELECT e.id, e.title, e.event_date, e.start_time, e.end_time, e.created_at, e.updated_at
       FROM event_labels el JOIN events e ON e.id = el.event_id
       WHERE el.label_id = ? AND e.owner_user_id = ?
       ORDER BY e.event_date ASC, (e.start_time IS NULL) DESC, e.start_time ASC, e.id ASC`
  ).bind(id, user.id).all();

  const tasks = (taskRows || []) as any[];
  const events = (eventRows || []) as any[];
  const labelsByTask = await taskLabelsMap(c.env.DB, tasks.map((row) => row.id));
  const labelsByEvent = await eventLabelsMap(c.env.DB, events.map((row) => row.id));

  return c.json({
    label,
    pages: pages || [],
    tasks: tasks.map((row) => ({ ...toTask(row, today), labels: labelsByTask.get(row.id) ?? [] })),
    events: events.map((row) => ({ ...row, labels: labelsByEvent.get(row.id) ?? [] })),
  });
});

// 10. POST /api/files/upload — R2 is the only binary backend. There is no D1
// fallback on purpose: silently base64-ing into D1 is what filled the database
// before, so a missing bucket must fail loudly instead.
app.post('/files/upload', async (c) => {
  const formData = await c.req.parseBody();
  const file = formData['file'];
  const pageId = formData['page_id'] as string | undefined;

  if (!file || typeof file === 'string') return c.json({ error: 'No file' }, 400);
  if (file.size > MAX_UPLOAD_BYTES) return c.json({ error: 'File too large (max 25MB)' }, 400);
  if (!c.env.BUCKET) {
    return c.json({
      error: 'Storage not configured. Bind an R2 bucket as BUCKET in the Pages project settings.'
    }, 503);
  }

  const id = crypto.randomUUID();

  // Hand R2 the File itself instead of `await file.arrayBuffer()`: a Blob has a
  // known length, which R2 requires for streamed bodies, and the runtime reads
  // it in chunks rather than us copying the whole payload into a second buffer.
  await c.env.BUCKET.put(id, file, {
    httpMetadata: { contentType: file.type || 'application/octet-stream' },
    customMetadata: { name: file.name },
  });

  await c.env.DB.prepare(
    'INSERT INTO files (id, name, mime_type, size, storage, page_id, owner_user_id) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)'
  ).bind(id, file.name.slice(0, 255), (file.type || 'application/octet-stream').slice(0, 128), file.size, 'r2', pageId || null, c.get('user').id).run();

  const newFile: any = await c.env.DB.prepare('SELECT id, name, mime_type, size, page_id, created_at FROM files WHERE id = ?').bind(id).first();
  newFile.url = `/api/files/${id}`;

  return c.json({ file: newFile });
});

// 11. GET /api/files/:id — streams straight from R2; D1 only supplies the
// content type when the object carries no metadata of its own. Intentionally
// unauthenticated so public share links can render their images, which is why
// the response is locked down: nosniff + a sandboxing CSP on every file, and
// inline display only for the INLINE_SAFE_TYPES allowlist.
app.get('/files/:id', async (c) => {
  const id = c.req.param('id');
  // Ids are always UUIDs we generated; anything else never maps to an object.
  if (!STORED_FILE_ID.test(id)) return c.json({ error: 'Not found' }, 404);

  if (!c.env.BUCKET) {
    return c.json({ error: 'Storage not configured' }, 503);
  }

  const object = await c.env.BUCKET.get(id);
  if (!object) return c.json({ error: 'Not found' }, 404);

  const headers = new Headers();
  object.writeHttpMetadata(headers);
  headers.set('etag', object.httpEtag);
  headers.set('Cache-Control', 'public, max-age=31536000, immutable');
  let name = object.customMetadata?.name;
  if (!headers.has('Content-Type') || !name) {
    const fileRow: any = await c.env.DB.prepare('SELECT name, mime_type FROM files WHERE id = ?').bind(id).first();
    if (!headers.has('Content-Type') && fileRow?.mime_type) headers.set('Content-Type', fileRow.mime_type);
    if (!name) name = fileRow?.name;
  }

  const baseType = (headers.get('Content-Type') || '').split(';')[0].trim().toLowerCase();
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set(
    'Content-Security-Policy',
    // Chrome refuses to open its PDF viewer inside a sandboxed document, and
    // the viewer runs PDF script in its own isolated process anyway.
    `default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'${baseType === 'application/pdf' ? '' : '; sandbox'}`
  );
  headers.set(
    'Content-Disposition',
    INLINE_SAFE_TYPES.has(baseType)
      ? 'inline'
      : `attachment; filename*=UTF-8''${encodeContentDispositionName(name || 'file')}`
  );
  return new Response(object.body, { headers });
});

// 9c. GET /api/link-preview?url=... — title, description, image, site name and
// icon of a web page, for bookmark blocks. Same contract as the local server:
// 400 invalid or refused URL, 502 the page could not be read, 504 it took too
// long. Workers can't reach the host's private networks, but the shared rules
// (public hosts only, default ports, every redirect re-validated) apply anyway.
// Redirects are followed by hand so each hop goes through those rules.
async function previewRequest(url: URL, signal: AbortSignal): Promise<PreviewHop> {
  const res = await fetch(url.href, {
    method: 'GET',
    redirect: 'manual',
    signal,
    headers: {
      'User-Agent': PREVIEW_USER_AGENT,
      Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.5',
    },
  });
  const contentType = res.headers.get('content-type') ?? '';
  const location = res.headers.get('location');
  if (res.status >= 300 && res.status < 400) {
    await res.body?.cancel();
    return { status: res.status, contentType, location, body: new Uint8Array(0) };
  }
  // Read up to the cap, then drop the rest of the stream.
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = res.body?.getReader();
  while (reader && size < PREVIEW_MAX_BYTES) {
    const { done, value } = await reader.read();
    if (done || !value) break;
    const part = value.length > PREVIEW_MAX_BYTES - size ? value.subarray(0, PREVIEW_MAX_BYTES - size) : value;
    chunks.push(part);
    size += part.length;
  }
  await reader?.cancel().catch(() => {});
  const body = new Uint8Array(size);
  let offset = 0;
  for (const part of chunks) {
    body.set(part, offset);
    offset += part.length;
  }
  return { status: res.status, contentType, location, body };
}

app.get('/link-preview', async (c) => {
  try {
    return c.json(await fetchLinkPreview(c.req.query('url') ?? '', previewRequest));
  } catch (e) {
    if (e instanceof LinkPreviewError) return c.json({ error: e.message }, e.status as 400 | 502 | 504);
    console.error('link preview failed', e);
    return c.json({ error: 'Could not read that page' }, 502);
  }
});

// 12. GET /api/workspace — returns the singleton with the current name and icon.
app.get('/workspace', async (c) => {
  let row: any = await c.env.DB.prepare('SELECT name, icon FROM workspace WHERE id = 1').first();
  if (!row) {
    // Defense in depth: if the migration didn't run, create the row here.
    await c.env.DB.prepare(
      "INSERT OR IGNORE INTO workspace (id, name, icon) VALUES (1, 'My Workspace', '📋')"
    ).run();
    row = await c.env.DB.prepare('SELECT name, icon FROM workspace WHERE id = 1').first();
  }
  return c.json(row);
});

// 13. PUT /api/workspace — updates name and/or icon. Partial body.
app.put('/workspace', async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const updates: string[] = [];
  const params: any[] = [];
  if (typeof body.name === 'string') {
    updates.push('name = ?');
    params.push(body.name.slice(0, 100));
  }
  if (typeof body.icon === 'string') {
    updates.push('icon = ?');
    params.push(body.icon.slice(0, 32));
  }
  if (updates.length === 0) {
    return c.json({ error: 'Nothing to update' }, 400);
  }
  updates.push(`updated_at = datetime('now')`);
  await c.env.DB.prepare(
    `UPDATE workspace SET ${updates.join(', ')} WHERE id = 1`
  ).bind(...params).run();
  const row: any = await c.env.DB.prepare('SELECT name, icon FROM workspace WHERE id = 1').first();
  return c.json(row);
});

// Entry: dipasang sebagai Cloudflare Worker lewat wrangler.jsonc (main =
// worker/index.ts). app.fetch menerima binding runtime (DB, BUCKET, AUTH_*).
export default app;
