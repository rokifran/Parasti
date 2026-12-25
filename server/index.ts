// Local dev server: Express + SQLite. Functional replica of the Cloudflare
// Hono backend, for 100% local dev without wrangler/Cloudflare.
//
// Keeps exactly the same HTTP contract (routes, request/response shapes)
// as the Hono backend, so the frontend doesn't notice the difference.

import express, { Request, Response, NextFunction } from 'express';
import multer from 'multer';
import * as crypto from 'node:crypto';
import * as path from 'node:path';
import * as fs from 'node:fs';

import { db, runMigrations, normalizeBlock, normalizePage, Row } from './db';
import {
  loadAuthEnv,
  issueToken,
  verifyToken,
  checkRate,
  clientIp,
  AuthEnv,
} from './auth';
import { validateUsername, validatePassword, validateDisplayName } from './shared/users';
import { hashPassword, verifyPassword, PBKDF2_ITERATIONS } from './shared/passwords';

// An image/file block points at its upload through `content`, but that column
// can also hold an http(s) URL or a data: URI. Only a bare UUID is a storage
// key — never treat anything else as one.
const STORED_FILE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
import { parseMarkdownToBlocks, blocksToMarkdown } from './shared/markdown';
import { serializeBlockProps } from './shared/blockProps';
import { validateEventInput, validateEventRange } from './shared/events';
import { parseFeatures } from './shared/features';
import { validateLabelName, extractLabelIds, validateLabelColor, LABEL_COLORS } from './shared/labels';
import {
  validateTaskInput,
  todayIn,
  taskBucket,
  isValidYmd,
  TASK_STATUSES,
} from './shared/tasks';
import { readEnv } from './shared/env';
import { fetchLinkPreview, LinkPreviewError } from './shared/linkPreview';
import { requestOnce as previewRequest } from './linkFetch';

// Bootstrap

const loadedAuthEnv = loadAuthEnv();
if (!loadedAuthEnv) {
  console.error('[server] Missing AUTH_USERNAME / AUTH_PASSWORD / AUTH_SECRET.');
  console.error('[server] Create a .dev.vars in the project root with:');
  console.error('  AUTH_USERNAME=admin');
  console.error('  AUTH_PASSWORD=admin');
  console.error('  AUTH_SECRET=any-long-string-here');
  process.exit(1);
}
// Hoisted functions cannot see the narrowing above (they may run before the
// guard), so the narrowed value is re-bound with a non-null type.
const authEnv: AuthEnv = loadedAuthEnv;

const migResult = runMigrations();
if (migResult.applied.length > 0) {
  console.log(`[server] migrations applied: ${migResult.applied.join(', ')}`);
}
if (migResult.skipped.length > 0) {
  console.log(`[server] migrations already applied: ${migResult.skipped.join(', ')}`);
}

// Create the first admin from the env credentials when the users table is
// still empty, then give every legacy row an owner. Mirrors ensureSeedAdmin in
// functions/api/[[route]].ts.
async function ensureSeedAdmin(db: any, authEnv: AuthEnv): Promise<void> {
  const count: any = db.prepare('SELECT COUNT(*) AS n FROM users').get();
  if ((count?.n ?? 0) === 0) {
    const v = validateUsername(authEnv.username);
    if ('error' in v) {
      console.error('[server] AUTH_USERNAME is not a valid username; no admin created');
    } else {
      const pw = await hashPassword(authEnv.password);
      db.prepare(
        `INSERT OR IGNORE INTO users
           (id, username, display_name, password_hash, password_salt, password_iterations, is_admin, is_active)
         VALUES (?, ?, ?, ?, ?, ?, 1, 1)`
      ).run(crypto.randomUUID(), v.value, v.value, pw.hash, pw.salt, pw.iterations);
    }
  }

  const admin: any = db
    .prepare('SELECT id FROM users WHERE is_admin = 1 ORDER BY created_at ASC, id ASC LIMIT 1')
    .get();
  if (!admin) return;

  const tx = db.transaction(() => {
    db.prepare('UPDATE pages SET owner_user_id = ? WHERE owner_user_id IS NULL').run(admin.id);
    db.prepare('UPDATE events SET owner_user_id = ? WHERE owner_user_id IS NULL').run(admin.id);
    db.prepare('UPDATE files SET owner_user_id = ? WHERE owner_user_id IS NULL').run(admin.id);
    db.prepare('UPDATE api_tokens SET user_id = ? WHERE user_id IS NULL').run(admin.id);
  });
  tx();
}

await ensureSeedAdmin(db, authEnv);

// Upload size cap, same as the Hono backend (functions/api/[[route]].ts) and
// the client-side check.
const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;
const APP_VERSION = '1.10.0'; // T20: keep in sync with package.json (bump saat rilis)

// Multer in-memory, capped at MAX_UPLOAD_BYTES.
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_UPLOAD_BYTES },
});

// GET /api/files/:id is public (share links render images) and answers from the
// app's own origin, so whatever content type was uploaded must never be able
// to run script there (an uploaded .html or .svg could read `auth_token` from
// localStorage). Only these raster/media types are shown inline; everything
// else is forced to download. Mirrors the Hono backend.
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

const app = express();
app.use(express.json({ limit: '2mb' }));
// To serve dist/ from the same port ("everything on :3000"), uncomment and
// open :3000 instead of :5173:
// app.use(express.static(path.resolve(process.cwd(), 'dist')));

// Helpers

// Is `candidate` a descendant of `ancestor`? Capped at 64 hops.
function isDescendantBlock(candidate: string, ancestor: string): boolean {
  let current: string | null = candidate;
  for (let i = 0; i < 64; i++) {
    if (!current) return false;
    if (current === ancestor) return true;
    const row: any = db.prepare('SELECT parent_id FROM blocks WHERE id = ?').get(current);
    if (!row) return false;
    current = row.parent_id || null;
  }
  return false;
}

function requireAuth(req: Request, res: Response, next: NextFunction) {
  const header = req.header('Authorization') || '';
  if (!header.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  const token = header.slice('Bearer '.length).trim();
  verifyToken(token, authEnv.secret).then(v => {
    if (!v.ok || !v.username) {
      return res.status(401).json({ error: v.expired ? 'Session expired' : 'Unauthorized' });
    }
    const user: any = db
      .prepare('SELECT id, username, display_name, is_admin, is_active FROM users WHERE username = ?')
      .get(v.username.toLowerCase());
    if (!user || !user.is_active) {
      return res.status(401).json({ error: 'Unauthorized' });
    }
    if (v.isApi && v.tokenId) {
      const apiToken: any = db.prepare('SELECT id, user_id FROM api_tokens WHERE id = ?').get(v.tokenId);
      if (!apiToken) {
        return res.status(401).json({ error: 'Token has been revoked' });
      }
      if (apiToken.user_id !== user.id) {
        return res.status(401).json({ error: 'Unauthorized' });
      }
    }
    res.locals.user = {
      id: user.id,
      username: user.username,
      displayName: user.display_name || user.username,
      isAdmin: Boolean(user.is_admin),
    };
    next();
  }).catch(() => res.status(401).json({ error: 'Unauthorized' }));
}

function requireAdmin(_req: Request, res: Response, next: NextFunction) {
  if (!res.locals.user?.isAdmin) {
    return res.status(403).json({ error: 'Forbidden' });
  }
  next();
}

// The single ownership check for page-scoped actions (plan-00 §3.7). A missing
// page and someone else's page are both "not owned", which callers turn into
// a 404 so the existence of other users' data never leaks.
function pageOwnedBy(pageId: string, userId: string): boolean {
  const row: any = db.prepare('SELECT owner_user_id FROM pages WHERE id = ?').get(pageId);
  return !!row && row.owner_user_id === userId;
}

// Optional modules (plan-04a T7/T8). Read per request so a restart with a new
// FEATURES value takes effect without touching code.
function featureEnabled(name: string): boolean {
  return parseFeatures(readEnv('FEATURES')).includes(name);
}

function timezoneOf(): string {
  return (readEnv('TIMEZONE') || '').trim() || 'Asia/Jakarta';
}

// GET /api/config — public on purpose: the client needs to know which modules
// are active before login (plan-04a T9/T10).
app.get('/api/config', (_req: Request, res: Response) => {
  const features = parseFeatures(readEnv('FEATURES'));
  const googleConfigured =
    Boolean(readEnv('GOOGLE_CLIENT_ID') && readEnv('GOOGLE_CLIENT_SECRET') && readEnv('GOOGLE_TOKEN_KEY')) &&
    features.includes('google');
  return res.json({ features, timezone: timezoneOf(), googleConfigured });
});

// Routes

app.post('/api/auth/login', async (req: Request, res: Response) => {
  const ip = clientIp(req);
  if (!checkRate(ip)) {
    return res.status(429).json({ error: 'Too many attempts. Try again later.' });
  }
  const body = req.body || {};
  const { username, password } = body;
  if (typeof username !== 'string' || typeof password !== 'string') {
    return res.status(400).json({ error: 'Invalid credentials' });
  }
  if (username.length > 128 || password.length > 1024) {
    return res.status(400).json({ error: 'Invalid credentials' });
  }
  const normalized = username.trim().toLowerCase();
  const user: any = db
    .prepare('SELECT * FROM users WHERE username = ? AND is_active = 1')
    .get(normalized);
  const passwordOk = user
    ? await verifyPassword(password, {
        hash: user.password_hash,
        salt: user.password_salt,
        iterations: Number(user.password_iterations) || PBKDF2_ITERATIONS,
      })
    : false;
  if (!user || !passwordOk) {
    console.warn(`[auth] login failed ip=${ip}`);
    return res.status(401).json({ error: 'Invalid credentials' });
  }
  const { token, expiresAt } = await issueToken(user.username, authEnv.secret);
  return res.json({
    token,
    username: user.username,
    displayName: user.display_name || user.username,
    isAdmin: Boolean(user.is_admin),
    expiresAt,
  });
});

// API Token management endpoints (auth-gated)

// POST /api/auth/token — generates a dedicated long-lived token for MCP / external tools
app.post('/api/auth/token', requireAuth, async (req: Request, res: Response) => {
  const user = res.locals.user;
  const name = typeof req.body?.name === 'string' && req.body.name.trim() ? req.body.name.trim().slice(0, 100) : 'MCP Token';
  const expiresInDays = Number(req.body?.expiresInDays) || 365;
  const ttlMs = expiresInDays * 24 * 60 * 60 * 1000;
  const id = crypto.randomUUID();
  const { token, expiresAt } = await issueToken(user.username, authEnv.secret, ttlMs, id);
  db.prepare('INSERT INTO api_tokens (id, name, token, expires_at, user_id) VALUES (?, ?, ?, ?, ?)')
    .run(id, name, token, expiresAt, user.id);
  const row: any = db.prepare('SELECT id, name, token, created_at, expires_at FROM api_tokens WHERE id = ?').get(id);
  return res.json({ id: row.id, name: row.name, token: row.token, expiresAt: row.expires_at, createdAt: row.created_at });
});

// GET /api/auth/tokens — lists the current user's API tokens
app.get('/api/auth/tokens', requireAuth, (req: Request, res: Response) => {
  const user = res.locals.user;
  const rows: any[] = db.prepare('SELECT id, name, token, created_at, expires_at FROM api_tokens WHERE user_id = ? ORDER BY created_at DESC').all(user.id);
  const tokens = rows.map(r => ({
    id: r.id,
    name: r.name,
    tokenPreview: r.token.length > 24 ? `${r.token.slice(0, 12)}...${r.token.slice(-8)}` : r.token,
    createdAt: r.created_at,
    expiresAt: r.expires_at,
  }));
  return res.json({ tokens });
});

// DELETE /api/auth/tokens/:id — revokes/deletes one of the current user's tokens
app.delete('/api/auth/tokens/:id', requireAuth, (req: Request, res: Response) => {
  const id = req.params.id;
  const user = res.locals.user;
  db.prepare('DELETE FROM api_tokens WHERE id = ? AND user_id = ?').run(id, user.id);
  return res.json({ success: true, id });
});

app.get('/api/auth/me', requireAuth, (_req: Request, res: Response) => {
  const user = res.locals.user;
  return res.json({
    id: user.id,
    username: user.username,
    displayName: user.displayName,
    isAdmin: user.isAdmin,
  });
});

app.post('/api/auth/password', requireAuth, async (req: Request, res: Response) => {
  const user = res.locals.user;
  const b = req.body || {};
  if (typeof b.currentPassword !== 'string' || typeof b.newPassword !== 'string') {
    return res.status(400).json({ error: 'Invalid body' });
  }
  const row: any = db
    .prepare('SELECT password_hash, password_salt, password_iterations FROM users WHERE id = ?')
    .get(user.id);
  if (!row) return res.status(401).json({ error: 'Unauthorized' });
  const ok = await verifyPassword(b.currentPassword, {
    hash: row.password_hash,
    salt: row.password_salt,
    iterations: Number(row.password_iterations) || PBKDF2_ITERATIONS,
  });
  if (!ok) return res.status(400).json({ error: 'Current password is incorrect' });

  const v = validatePassword(b.newPassword);
  if ('error' in v) return res.status(400).json({ error: v.error });

  const pw = await hashPassword(v.value);
  db.prepare(
    `UPDATE users SET password_hash = ?, password_salt = ?, password_iterations = ?, updated_at = datetime('now') WHERE id = ?`
  ).run(pw.hash, pw.salt, pw.iterations, user.id);
  return res.json({ success: true });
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

app.use('/api/admin', requireAuth, requireAdmin);

app.get('/api/admin/update-check', async (_req: Request, res: Response) => {
  const ghFetch = () =>
    fetch('https://api.github.com/repos/rokifran/Parasti/releases/latest', {
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'Parasti' },
      signal: AbortSignal.timeout(5000),
    });
  try {
    let gh = await ghFetch();
    if (gh.status === 403 || gh.status === 429) {
      await new Promise(r => setTimeout(r, 400));
      gh = await ghFetch();
    }
    if (!gh.ok) return res.status(502).json({ error: 'Update check failed' });
    const r: any = await gh.json();
    const latest = String(r.tag_name || '').replace(/^v/, '');
    return res.json({
      currentVersion: APP_VERSION,
      latestVersion: latest || null,
      updateAvailable: Boolean(latest) && latest !== APP_VERSION,
      releaseUrl: r.html_url || null,
      publishedAt: r.published_at || null,
    });
  } catch {
    return res.status(502).json({ error: 'Update check failed' });
  }
});

app.get('/api/admin/users', (_req: Request, res: Response) => {
  const rows: any[] = db
    .prepare('SELECT id, username, display_name, is_admin, is_active, created_at FROM users ORDER BY created_at ASC, id ASC')
    .all();
  return res.json({ users: rows.map(toAdminUser) });
});

app.post('/api/admin/users', async (req: Request, res: Response) => {
  const b = req.body || {};
  const uv = validateUsername(b.username);
  if ('error' in uv) return res.status(400).json({ error: uv.error });
  const pv = validatePassword(b.password);
  if ('error' in pv) return res.status(400).json({ error: pv.error });
  const dv = validateDisplayName(b.displayName, uv.value);
  if ('error' in dv) return res.status(400).json({ error: dv.error });

  const existing = db.prepare('SELECT id FROM users WHERE username = ?').get(uv.value);
  if (existing) return res.status(409).json({ error: 'Username already exists' });

  const id = crypto.randomUUID();
  const pw = await hashPassword(pv.value);
  db.prepare(
    `INSERT INTO users (id, username, display_name, password_hash, password_salt, password_iterations, is_admin, is_active)
     VALUES (?, ?, ?, ?, ?, ?, ?, 1)`
  ).run(id, uv.value, dv.value, pw.hash, pw.salt, pw.iterations, b.isAdmin === true ? 1 : 0);

  const row: any = db
    .prepare('SELECT id, username, display_name, is_admin, is_active, created_at FROM users WHERE id = ?')
    .get(id);
  return res.json({ user: toAdminUser(row) });
});

app.patch('/api/admin/users/:id', (req: Request, res: Response) => {
  const id = req.params.id;
  const current = res.locals.user;
  const b = req.body || {};

  const existing: any = db.prepare('SELECT * FROM users WHERE id = ?').get(id);
  if (!existing) return res.status(404).json({ error: 'Not found' });

  if (id === current.id && b.isActive === false) {
    return res.status(400).json({ error: 'You cannot deactivate your own account' });
  }
  if (id === current.id && b.isAdmin === false) {
    return res.status(400).json({ error: 'You cannot remove your own admin role' });
  }

  const wasActiveAdmin = Boolean(existing.is_admin) && Boolean(existing.is_active);
  const losesAdmin = b.isActive === false || b.isAdmin === false;
  if (wasActiveAdmin && losesAdmin) {
    const others: any = db
      .prepare('SELECT COUNT(*) AS n FROM users WHERE is_admin = 1 AND is_active = 1 AND id != ?')
      .get(id);
    if ((others?.n ?? 0) === 0) {
      return res.status(400).json({ error: 'At least one active admin is required' });
    }
  }

  const updates: string[] = [];
  const params: any[] = [];
  if (b.displayName !== undefined) {
    const dv = validateDisplayName(b.displayName, existing.username);
    if ('error' in dv) return res.status(400).json({ error: dv.error });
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
    db.prepare(`UPDATE users SET ${updates.join(', ')} WHERE id = ?`).run(...params);
  }

  const row: any = db
    .prepare('SELECT id, username, display_name, is_admin, is_active, created_at FROM users WHERE id = ?')
    .get(id);
  return res.json({ user: toAdminUser(row) });
});

app.post('/api/admin/users/:id/reset-password', async (req: Request, res: Response) => {
  const id = req.params.id;
  const existing = db.prepare('SELECT id FROM users WHERE id = ?').get(id);
  if (!existing) return res.status(404).json({ error: 'Not found' });

  const pv = validatePassword(req.body?.newPassword);
  if ('error' in pv) return res.status(400).json({ error: pv.error });

  const pw = await hashPassword(pv.value);
  db.prepare(
    `UPDATE users SET password_hash = ?, password_salt = ?, password_iterations = ?, updated_at = datetime('now') WHERE id = ?`
  ).run(pw.hash, pw.salt, pw.iterations, id);
  return res.json({ success: true });
});

// Public share endpoints (NO auth required).
// Anyone with the link can view the shared page and all its descendants.
// The client decides what to render (split layout in our case). Since these
// routes don't match /api/pages, /api/blocks, etc., the auth middleware
// below doesn't intercept them — they're public by design.

// Generate a URL-safe 128-bit token (16 bytes base64url = 22 chars).
// Enough entropy to be unguessable; URL-safe so no escaping needed in the bar.
function generateShareToken(): string {
  return crypto.randomBytes(16).toString('base64url');
}

// Look up the share root by token. Returns null if the token doesn't exist
// or the share was revoked. Does not check descendants — each endpoint does
// that itself as needed.
function findShareRoot(token: string): any | null {
  const row: any = db
    .prepare('SELECT page_id FROM page_shares WHERE token = ? AND revoked = 0')
    .get(token);
  if (!row) return null;
  // A page in Trash is not reachable through its public link until restored.
  return db.prepare('SELECT * FROM pages WHERE id = ? AND deleted_at IS NULL').get(row.page_id);
}

// GET /api/share/:token — public tree of the shared page.
// Returns the root + flat list of descendants; the frontend builds the tree
// with the same logic as `buildPageTree` (consistency between authed and
// public views).
app.get('/api/share/:token', (req, res) => {
  const token = req.params.token;
  const root = findShareRoot(token);
  if (!root) return res.status(404).json({ error: 'Link not found or disabled' });

  const ids = collectDescendantPageIds(root.id, true);
  const placeholders = ids.map(() => '?').join(',');
  const pages = db
    .prepare(`SELECT * FROM pages WHERE id IN (${placeholders}) ORDER BY position ASC, created_at ASC`)
    .all(...ids);
  res.json({ root: normalizePage(root), pages: pages.map((p: any) => normalizePage(p)) });
});

// GET /api/share/:token/page/:pageId — content (page + blocks) of a page
// inside the share. We validate that pageId is a descendant of root so a
// visitor can't request any workspace page with a valid token (defense
// against enumeration).
app.get('/api/share/:token/page/:pageId', (req, res) => {
  const token = req.params.token;
  const pageId = req.params.pageId;
  const root = findShareRoot(token);
  if (!root) return res.status(404).json({ error: 'Link not found or disabled' });

  const allowedIds = collectDescendantPageIds(root.id, true);
  if (!allowedIds.includes(pageId)) {
    return res.status(403).json({ error: 'Page outside the shared link' });
  }

  const page: any = db.prepare('SELECT * FROM pages WHERE id = ? AND deleted_at IS NULL').get(pageId);
  if (!page) return res.status(404).json({ error: 'Page not found' });
  const blocks = db
    .prepare('SELECT * FROM blocks WHERE page_id = ? ORDER BY position ASC')
    .all(pageId)
    .map((b: any) => normalizeBlock(b));
  res.json({ page: normalizePage(page), blocks });
});

// Auth-gated: everything below requires a Bearer token.
app.use('/api/pages', requireAuth);
app.use('/api/blocks', requireAuth);
app.use('/api/files/upload', requireAuth);
app.use('/api/workspace', requireAuth);
app.use('/api/link-preview', requireAuth);
app.use('/api/events', requireAuth);
app.use('/api/tasks', requireAuth);
app.use('/api/labels', requireAuth);

// GET /api/workspace — returns the singleton with the current name and icon.
app.get('/api/workspace', (_req, res) => {
  let row: any = db.prepare('SELECT name, icon FROM workspace WHERE id = 1').get();
  if (!row) {
    // Defense in depth: if the migration didn't run for some reason, create
    // the row here with defaults. Idempotent.
    db.prepare(
      "INSERT OR IGNORE INTO workspace (id, name, icon) VALUES (1, 'My Workspace', '📋')"
    ).run();
    row = db.prepare('SELECT name, icon FROM workspace WHERE id = 1').get();
  }
  res.json(row);
});

// PUT /api/workspace — updates name and/or icon. Partial body accepted.
app.put('/api/workspace', (req, res) => {
  const body = req.body || {};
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
    return res.status(400).json({ error: 'Nothing to update' });
  }
  updates.push(`updated_at = datetime('now')`);
  db.prepare(`UPDATE workspace SET ${updates.join(', ')} WHERE id = 1`).run(...params);
  const row: any = db.prepare('SELECT name, icon FROM workspace WHERE id = 1').get();
  res.json(row);
});

// Share management (auth-gated) — endpoints for the page owner to create,
// query, and deactivate the page's public link. Each page has at most ONE
// active share at a time (page_id is the PK).

// POST /api/pages/:id/share — activates the share. If a revoked one already
// existed, reuse the slot (same PK) and generate a new token. Otherwise
// create the row with revoked=0.
app.post('/api/pages/:id/share', (req, res) => {
  const pageId = req.params.id;
  const user = res.locals.user;
  const page: any = db.prepare('SELECT id FROM pages WHERE id = ? AND deleted_at IS NULL').get(pageId);
  if (!page || !pageOwnedBy(pageId, user.id)) return res.status(404).json({ error: 'Page not found' });

  const existing: any = db.prepare('SELECT token, revoked FROM page_shares WHERE page_id = ?').get(pageId);
  // Always generate a new token on activation so a "stale" share that gets
  // re-activated doesn't keep the old link (safer: if someone had the old
  // link and it was deactivated, re-activation should yield a new link).
  const token = generateShareToken();
  if (existing) {
    db.prepare('UPDATE page_shares SET token = ?, revoked = 0, created_at = datetime(\'now\') WHERE page_id = ?')
      .run(token, pageId);
  } else {
    db.prepare('INSERT INTO page_shares (page_id, token, revoked) VALUES (?, ?, 0)')
      .run(pageId, token);
  }
  res.json({ token, revoked: false, created_at: new Date().toISOString() });
});

// GET /api/pages/:id/share — returns share info if active, or 404.
app.get('/api/pages/:id/share', (req, res) => {
  const pageId = req.params.id;
  const user = res.locals.user;
  if (!pageOwnedBy(pageId, user.id)) return res.status(404).json({ error: 'Not found' });
  const row: any = db
    .prepare('SELECT token, revoked, created_at FROM page_shares WHERE page_id = ? AND revoked = 0')
    .get(pageId);
  if (!row) return res.status(404).json({ error: 'No active share' });
  res.json({ ...row, revoked: Boolean(row.revoked) });
});

// DELETE /api/pages/:id/share — revokes the share. Keeps the row (we don't
// delete) so a future POST reuses the slot instead of creating another.
app.delete('/api/pages/:id/share', (req, res) => {
  const pageId = req.params.id;
  const user = res.locals.user;
  if (!pageOwnedBy(pageId, user.id)) return res.status(404).json({ error: 'Not found' });
  const info = db.prepare('UPDATE page_shares SET revoked = 1 WHERE page_id = ?').run(pageId);
  res.json({ success: true, changed: info.changes });
});

// 1. GET /api/pages
app.get('/api/pages', (_req, res) => {
  const user = res.locals.user;
  const pages = db
    .prepare('SELECT * FROM pages WHERE owner_user_id = ? AND deleted_at IS NULL ORDER BY position ASC, created_at DESC')
    .all(user.id);
  res.json({ pages: pages.map((p: any) => normalizePage(p)) });
});

// Trash ------------------------------------------------------------------
// DELETE /api/pages/:id only stamps `deleted_at` (on the page and all its
// descendants). Nothing is lost until it is deleted permanently, by hand or
// after TRASH_RETENTION_DAYS. These routes are registered before the
// `/api/pages/:id` ones so "trash" is never read as a page id.

// Same format as SQLite's datetime('now'), so every timestamp column compares
// and sorts alike.
function sqlTimestamp(ms: number = Date.now()): string {
  return new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
}

const TRASH_RETENTION_DAYS = 30;

// Permanently remove pages (blocks, files, shares) from the database and disk.
// Ids must already include every descendant.
function purgePages(pageIds: string[]): { deletedFiles: number } {
  if (pageIds.length === 0) return { deletedFiles: 0 };
  // Delete blocks of all pages, then the pages themselves, in a single
  // transaction so we never leave orphans.
  //
  // Also clean up subpage blocks that live in OTHER pages but reference one
  // of the deleted pages (subpage blocks store the referenced page id in
  // `content`). Without this, deleting a page leaves dangling subpage
  // blocks in the parent documents that point to a no-longer-existing
  // page. Subpages are intentionally not deletable inline, so removing
  // the page is the only way for those references to disappear.
  const inList = pageIds.map(() => '?').join(',');
  const deleteBlocks = db.prepare('DELETE FROM blocks WHERE page_id = ?');
  const deleteOrphanSubpageRefs = db.prepare(
    `DELETE FROM blocks WHERE type = 'subpage' AND content IN (${inList})`
  );
  const deletePage = db.prepare('DELETE FROM pages WHERE id = ?');

  // Files come from two sources, same as the Pages function: the rows attached
  // to these pages, plus image/file blocks pointing at a stored file by ID. The
  // bytes on disk have to go too — files.page_id is ON DELETE SET NULL, so
  // deleting the page alone would strand them forever.
  const byPage = db.prepare(`SELECT id FROM files WHERE page_id IN (${inList})`).all(...pageIds) as any[];
  const byBlock = db.prepare(
    `SELECT content FROM blocks WHERE type IN ('image', 'file') AND page_id IN (${inList})`
  ).all(...pageIds) as any[];
  const candidates = new Set<string>();
  for (const row of byPage) candidates.add(row.id);
  for (const row of byBlock) {
    if (STORED_FILE_ID.test(row.content || '')) candidates.add(row.content);
  }
  const deleteFile = db.prepare('DELETE FROM files WHERE id = ?');
  const stillReferenced = db.prepare(
    "SELECT 1 AS x FROM blocks WHERE type IN ('image', 'file') AND content = ? LIMIT 1"
  );

  const fileIds: string[] = [];
  const tx = db.transaction(() => {
    deleteOrphanSubpageRefs.run(...pageIds);
    for (const pid of pageIds) deleteBlocks.run(pid);
    // A duplicated page shares its upload ids with the original, so a file is
    // only dropped once no surviving block references it (checked after the
    // blocks above are gone) — same rule as DELETE /api/blocks/:id.
    for (const fid of candidates) {
      if (stillReferenced.get(fid)) continue;
      deleteFile.run(fid);
      fileIds.push(fid);
    }
    for (const pid of pageIds) deletePage.run(pid);
  });
  tx();

  // Unlink only after the transaction commits: a rollback must not leave rows
  // pointing at bytes that are already gone.
  for (const fid of fileIds) {
    const filePath = path.join(uploadsDir, fid);
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
  }
  return { deletedFiles: fileIds.length };
}

// Trashed pages whose parent is NOT trashed: what the Trash UI lists. A page
// trashed together with its parent comes back with it, so it has no row of its
// own.
const TRASH_ROOTS_SQL = `SELECT id, title, icon, parent_id, deleted_at FROM pages p
  WHERE p.deleted_at IS NOT NULL AND p.owner_user_id = ?
    AND (p.parent_id IS NULL
         OR NOT EXISTS (SELECT 1 FROM pages pp WHERE pp.id = p.parent_id AND pp.deleted_at IS NOT NULL))`;

// GET /api/pages/trash — also purges roots trashed longer than the retention
// window, so no cron is needed.
app.get('/api/pages/trash', (_req, res) => {
  const user = res.locals.user;
  const cutoff = sqlTimestamp(Date.now() - TRASH_RETENTION_DAYS * 24 * 60 * 60 * 1000);
  const expired = db.prepare(`${TRASH_ROOTS_SQL} AND p.deleted_at < ?`).all(user.id, cutoff) as { id: string }[];
  for (const root of expired) purgePages(collectDescendantPageIds(root.id));

  const pages = db.prepare(`${TRASH_ROOTS_SQL} ORDER BY p.deleted_at DESC`).all(user.id);
  res.json({ pages });
});

// DELETE /api/pages/trash — empty the trash (permanent).
app.delete('/api/pages/trash', (_req, res) => {
  const user = res.locals.user;
  const ids = (db.prepare('SELECT id FROM pages WHERE deleted_at IS NOT NULL AND owner_user_id = ?').all(user.id) as { id: string }[])
    .map(r => r.id);
  const { deletedFiles } = purgePages(ids);
  res.json({ success: true, deletedPages: ids.length, deletedFiles });
});

// POST /api/pages/:id/restore — bring a page back with the descendants that
// were trashed together with it (same deleted_at). If its parent is still in
// Trash (or gone) the page returns at the workspace root instead.
app.post('/api/pages/:id/restore', (req, res) => {
  const id = req.params.id;
  const user = res.locals.user;
  if (!pageOwnedBy(id, user.id)) return res.status(404).json({ error: 'Not found' });
  const page: any = db.prepare('SELECT * FROM pages WHERE id = ?').get(id);
  if (!page) return res.status(404).json({ error: 'Not found' });
  if (!page.deleted_at) return res.json({ page: normalizePage(page), restoredPages: 0 });

  const ids = collectDescendantPageIds(id);
  const restore = db.prepare('UPDATE pages SET deleted_at = NULL WHERE id = ? AND deleted_at = ?');
  const parent: any = page.parent_id
    ? db.prepare('SELECT deleted_at FROM pages WHERE id = ?').get(page.parent_id)
    : null;
  const orphaned = Boolean(page.parent_id) && (!parent || parent.deleted_at !== null);
  let restored = 0;
  db.transaction(() => {
    for (const pid of ids) restored += restore.run(pid, page.deleted_at).changes;
    if (orphaned) db.prepare('UPDATE pages SET parent_id = NULL WHERE id = ?').run(id);
  })();
  const fresh = db.prepare('SELECT * FROM pages WHERE id = ?').get(id);
  res.json({ page: normalizePage(fresh as Row), restoredPages: restored });
});

// POST /api/pages/:id/duplicate — copy a page and its own blocks, placed right
// after the original among its siblings. Subpage blocks are dropped (child
// pages are not deep-copied, and a second link to the same child would be
// misleading). Image/file blocks keep pointing at the same upload id: the
// block and page delete paths only remove a file once nothing references it.
app.post('/api/pages/:id/duplicate', (req, res) => {
  const user = res.locals.user;
  const src: any = db.prepare('SELECT * FROM pages WHERE id = ? AND deleted_at IS NULL').get(req.params.id);
  if (!src || !pageOwnedBy(src.id, user.id)) return res.status(404).json({ error: 'Not found' });

  const next: any = db.prepare(
    `SELECT MIN(position) AS pos FROM pages
     WHERE parent_id IS ? AND deleted_at IS NULL AND position > ?`
  ).get(src.parent_id ?? null, src.position);
  const position = next && next.pos !== null ? (src.position + next.pos) / 2 : src.position + 1000;

  const newId = crypto.randomUUID();
  const title = `${src.title || 'Untitled'} (copy)`.slice(0, 500);
  const blocks: any[] = db.prepare(
    "SELECT * FROM blocks WHERE page_id = ? AND type != 'subpage' ORDER BY position ASC"
  ).all(src.id);
  // Block ids are remapped so the copy owns its own tree; a parent that was
  // dropped (or missing) leaves the child at the top level.
  const idMap = new Map<string, string>();
  for (const b of blocks) idMap.set(b.id, crypto.randomUUID());

  const insertPage = db.prepare(
    `INSERT INTO pages (id, title, icon, parent_id, position, cover, full_width, is_project, owner_user_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );
  const insertBlock = db.prepare(
    `INSERT INTO blocks (id, page_id, type, content, checked, language, position, parent_id, collapsed, props)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );
  db.transaction(() => {
    insertPage.run(newId, title, src.icon, src.parent_id ?? null, position, src.cover ?? null, src.full_width, src.is_project, user.id);
    for (const b of blocks) {
      insertBlock.run(
        idMap.get(b.id), newId, b.type, b.content, b.checked, b.language, b.position,
        b.parent_id ? idMap.get(b.parent_id) ?? null : null, b.collapsed, b.props
      );
    }
  })();

  const page = db.prepare('SELECT * FROM pages WHERE id = ?').get(newId);
  res.json({ page: normalizePage(page as Row), copiedBlocks: blocks.length });
});

// 2. POST /api/pages
app.post('/api/pages', (req, res) => {
  const body = req.body || {};
  const user = res.locals.user;
  const id = crypto.randomUUID();
  const title = typeof body.title === 'string' ? body.title.slice(0, 500) : 'Untitled';
  const icon = typeof body.icon === 'string' ? body.icon.slice(0, 32) : '📄';
  const parent_id = typeof body.parent_id === 'string' ? body.parent_id : null;
  const position = Number.isFinite(body.position) ? Number(body.position) : 0;

  const insertPage = db.prepare(
    'INSERT INTO pages (id, title, icon, parent_id, position, owner_user_id) VALUES (?, ?, ?, ?, ?, ?)'
  );
  const insertBlock = db.prepare(
    'INSERT INTO blocks (id, page_id, type, content, position) VALUES (?, ?, ?, ?, ?)'
  );
  const tx = db.transaction(() => {
    insertPage.run(id, title, icon, parent_id, position, user.id);
    insertBlock.run(crypto.randomUUID(), id, 'paragraph', '', 0);
  });
  tx();
  const page = db.prepare('SELECT * FROM pages WHERE id = ?').get(id);
  res.json({ page: normalizePage(page as Row) });
});

// 2.5 POST /api/pages/import
app.post('/api/pages/import', (req, res) => {
  const body = req.body || {};
  const user = res.locals.user;
  const markdown = typeof body.markdown === 'string' ? body.markdown : '';
  const safeTitle = typeof body.title === 'string' ? body.title.slice(0, 500) : 'Imported';
  const safeParent = typeof body.parent_id === 'string' ? body.parent_id : null;

  const { blocks, detectedTitle } = parseMarkdownToBlocks(markdown, safeTitle);
  const pageTitle = detectedTitle || safeTitle || 'Imported';
  const id = crypto.randomUUID();

  const insertPage = db.prepare(
    'INSERT INTO pages (id, title, icon, parent_id, position, owner_user_id) VALUES (?, ?, ?, ?, 0, ?)'
  );
  const insertBlock = db.prepare(
    'INSERT INTO blocks (id, page_id, type, content, checked, position, language) VALUES (?, ?, ?, ?, ?, ?, ?)'
  );
  const tx = db.transaction(() => {
    insertPage.run(id, pageTitle, '📄', safeParent, user.id);
    blocks.forEach((b, idx) => {
      insertBlock.run(crypto.randomUUID(), id, b.type, b.content, b.checked ? 1 : 0, idx * 1000, b.language || '');
    });
  });
  tx();
  const page: any = normalizePage(db.prepare('SELECT * FROM pages WHERE id = ?').get(id) as Row);
  const insertedBlocks = db.prepare(
    'SELECT * FROM blocks WHERE page_id = ? ORDER BY position ASC'
  ).all(id).map(b => normalizeBlock(b as Row));
  page.blocks = insertedBlocks;
  res.json({ page });
});

// 3. GET /api/pages/:id
// A trashed page is a 404 unless `?include_trashed=1` is passed — the editor
// uses that to show the "in Trash" banner for a page opened by URL.
app.get('/api/pages/:id', (req, res) => {
  const id = req.params.id;
  const user = res.locals.user;
  const page: any = db.prepare('SELECT * FROM pages WHERE id = ?').get(id);
  if (!page || !pageOwnedBy(id, user.id) || (page.deleted_at && req.query.include_trashed !== '1')) {
    return res.status(404).json({ error: 'Not found' });
  }
  const blocks = db.prepare(
    'SELECT * FROM blocks WHERE page_id = ? ORDER BY position ASC'
  ).all(id).map(b => normalizeBlock(b as Row));
  const labels = db.prepare(
    `SELECT l.id, l.name, l.color FROM page_labels pl
       JOIN labels l ON l.id = pl.label_id
       WHERE pl.page_id = ? AND l.owner_user_id = ?`
  ).all(id, user.id);
  res.json({ page: { ...normalizePage(page), blocks, labels } });
});

// 3.5 GET /api/pages/:id/export
app.get('/api/pages/:id/export', (req, res) => {
  const id = req.params.id;
  const user = res.locals.user;
  const page: any = db.prepare('SELECT * FROM pages WHERE id = ? AND deleted_at IS NULL').get(id);
  if (!page || !pageOwnedBy(id, user.id)) return res.status(404).json({ error: 'Not found' });
  const blocks: any[] = db.prepare(
    'SELECT * FROM blocks WHERE page_id = ? ORDER BY position ASC'
  ).all(id);

  const markdown = blocksToMarkdown(blocks);
  res.json({ markdown: markdown.trim(), title: page.title });
});

// 4. PUT /api/pages/:id
app.put('/api/pages/:id', (req, res) => {
  const id = req.params.id;
  const body = req.body || {};
  const user = res.locals.user;
  // Pages in Trash are read-only until restored.
  const existing: any = db.prepare('SELECT deleted_at FROM pages WHERE id = ?').get(id);
  if (!existing || !pageOwnedBy(id, user.id) || existing.deleted_at) return res.status(404).json({ error: 'Not found' });

  // Moving a page must not create a cycle and must stay inside the owner's tree.
  if (typeof body.parent_id === 'string' && body.parent_id) {
    const parentId = body.parent_id;
    const parent: any = db.prepare(
      'SELECT deleted_at FROM pages WHERE id = ? AND owner_user_id = ?'
    ).get(parentId, user.id);
    if (!parent || parent.deleted_at) return res.status(400).json({ error: 'Invalid parent' });
    const descendants = collectDescendantPageIds(id);
    if (descendants.includes(parentId)) return res.status(400).json({ error: 'Invalid parent' });
  }

  const lv = extractLabelIds(body as Record<string, unknown>);
  if ('error' in lv) return res.status(400).json({ error: lv.error });
  const labelIds = lv.value;
  if (labelIds !== undefined && !labelsOwnedBy(labelIds, user.id)) {
    return res.status(400).json({ error: 'Label not found' });
  }
  const updates: string[] = [];
  const params: any[] = [];
  if (typeof body.title === 'string') { updates.push('title = ?'); params.push(body.title.slice(0, 500)); }
  if (typeof body.icon === 'string') { updates.push('icon = ?'); params.push(body.icon.slice(0, 32)); }
  if (body.parent_id === null || typeof body.parent_id === 'string') { updates.push('parent_id = ?'); params.push(body.parent_id); }
  if (Number.isFinite(body.position)) { updates.push('position = ?'); params.push(Number(body.position)); }
  if (typeof body.full_width === 'boolean') { updates.push('full_width = ?'); params.push(body.full_width ? 1 : 0); }
  if (typeof body.is_project === 'boolean') { updates.push('is_project = ?'); params.push(body.is_project ? 1 : 0); }
  // cover: a gradient/URL string, or null/'' to clear it.
  if (body.cover === null || typeof body.cover === 'string') {
    updates.push('cover = ?');
    params.push(body.cover ? body.cover.slice(0, 2048) : null);
  }
  // Starring a page is not an edit: leave updated_at (and search order) alone.
  const touchesContent = updates.length > 0;
  if (typeof body.is_favorite === 'boolean') { updates.push('is_favorite = ?'); params.push(body.is_favorite ? 1 : 0); }

  if (updates.length > 0) {
    if (touchesContent) updates.push(`updated_at = datetime('now')`);
    params.push(id);
    db.prepare(`UPDATE pages SET ${updates.join(', ')} WHERE id = ?`).run(...params);
  }
  const page = db.prepare('SELECT * FROM pages WHERE id = ?').get(id);
  if (labelIds !== undefined) replacePageLabels(id, labelIds);
  const labels = db.prepare(
    `SELECT l.id, l.name, l.color FROM page_labels pl
       JOIN labels l ON l.id = pl.label_id
       WHERE pl.page_id = ? AND l.owner_user_id = ?`
  ).all(id, user.id);
  res.json({ page: { ...normalizePage(page as Row), labels } });
});

// 5. DELETE /api/pages/:id — moves the page and all its descendants to Trash
// (soft delete). Descendants that were already in Trash keep their earlier
// timestamp, so restoring this page does not resurrect them.
app.delete('/api/pages/:id', (req, res) => {
  const id = req.params.id;
  const user = res.locals.user;
  if (!pageOwnedBy(id, user.id)) return res.status(404).json({ error: 'Not found' });
  const pageIds = collectDescendantPageIds(id);
  const stamp = db.prepare('UPDATE pages SET deleted_at = ? WHERE id = ? AND deleted_at IS NULL');
  const now = sqlTimestamp();
  let trashed = 0;
  db.transaction(() => {
    for (const pid of pageIds) trashed += stamp.run(now, pid).changes;
  })();
  res.json({ success: true, deletedPages: trashed });
});

// 5a. DELETE /api/pages/:id/permanent — the real, irreversible delete
// (cascade: subpages, blocks and their files).
app.delete('/api/pages/:id/permanent', (req, res) => {
  const user = res.locals.user;
  if (!pageOwnedBy(req.params.id, user.id)) return res.status(404).json({ error: 'Not found' });
  const pageIds = collectDescendantPageIds(req.params.id);
  const { deletedFiles } = purgePages(pageIds);
  res.json({ success: true, deletedPages: pageIds.length, deletedFiles });
});

// 5b. GET /api/pages/:id/cascade-count — how many subpages and blocks would
// be deleted if this page were deleted (does not delete anything). Useful to
// show the real scope in a confirm before running the delete.
app.get('/api/pages/:id/cascade-count', (req, res) => {
  const id = req.params.id;
  const user = res.locals.user;
  if (!pageOwnedBy(id, user.id)) return res.status(404).json({ error: 'Not found' });
  const pageIds = collectDescendantPageIds(id);
  const blocksCount = db.prepare(
    `SELECT COUNT(*) AS n FROM blocks WHERE page_id IN (${pageIds.map(() => '?').join(',')})`
  ).get(...pageIds) as { n: number };
  res.json({ pages: pageIds.length, blocks: blocksCount.n });
});

// Collect all descendant page ids (including the root) by walking the tree
// via parent_id. Used by trash/restore/purge, the count endpoint and shares
// (`liveOnly` skips subtrees in Trash, so a public link never exposes them).
function collectDescendantPageIds(rootId: string, liveOnly = false): string[] {
  const result: string[] = [];
  const queue: string[] = [rootId];
  const getChildren = db.prepare(
    liveOnly ? 'SELECT id FROM pages WHERE parent_id = ? AND deleted_at IS NULL' : 'SELECT id FROM pages WHERE parent_id = ?'
  );
  while (queue.length > 0) {
    const current = queue.shift()!;
    result.push(current);
    const kids = getChildren.all(current) as { id: string }[];
    for (const k of kids) queue.push(k.id);
  }
  return result;
}

// 6. POST /api/pages/:pageId/blocks
app.post('/api/pages/:pageId/blocks', (req, res) => {
  const pageId = req.params.pageId;
  const body = req.body || {};
  const user = res.locals.user;
  const page: any = db.prepare('SELECT id FROM pages WHERE id = ? AND deleted_at IS NULL').get(pageId);
  if (!page || !pageOwnedBy(pageId, user.id)) return res.status(404).json({ error: 'Page not found' });
  const id = crypto.randomUUID();

  const type = typeof body.type === 'string' ? body.type.slice(0, 32) : 'paragraph';
  const content = typeof body.content === 'string' ? body.content : '';
  const position = Number.isFinite(body.position) ? Number(body.position) : 0;
  const language = typeof body.language === 'string' ? body.language.slice(0, 100) : '';
  // Optional props object (width/align/caption, ...); invalid or oversized
  // values fall back to the empty default.
  const props = serializeBlockProps(body.props) ?? '{}';

  let parent_id: string | null = null;
  if (typeof body.parent_id === 'string' && body.parent_id.length > 0) {
    const parentCheck: any = db.prepare('SELECT id, page_id FROM blocks WHERE id = ?').get(body.parent_id);
    if (parentCheck && parentCheck.page_id === pageId) {
      parent_id = parentCheck.id;
    }
  }
  db.prepare(
    'INSERT INTO blocks (id, page_id, type, content, position, parent_id, language, props) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
  ).run(id, pageId, type, content, position, parent_id, language, props);

  const block = db.prepare('SELECT * FROM blocks WHERE id = ?').get(id) as Row;
  res.json({ block: normalizeBlock(block) });
});

// 7. PUT /api/blocks/:id
app.put('/api/blocks/:id', (req, res) => {
  const id = req.params.id;
  const body = req.body || {};
  const user = res.locals.user;
  const blockPage: any = db.prepare('SELECT page_id FROM blocks WHERE id = ?').get(id);
  if (!blockPage || !pageOwnedBy(blockPage.page_id, user.id)) {
    return res.status(404).json({ error: 'Not found' });
  }
  const updates: string[] = [];
  const params: any[] = [];

  if (typeof body.content === 'string') { updates.push('content = ?'); params.push(body.content); }
  if (typeof body.type === 'string') { updates.push('type = ?'); params.push(body.type.slice(0, 32)); }
  if (typeof body.checked === 'boolean') { updates.push('checked = ?'); params.push(body.checked ? 1 : 0); }
  if (typeof body.language === 'string') { updates.push('language = ?'); params.push(body.language.slice(0, 100)); }
  if (Number.isFinite(body.position)) { updates.push('position = ?'); params.push(Number(body.position)); }
  if (body.parent_id === null) {
    updates.push('parent_id = ?'); params.push(null);
  } else if (typeof body.parent_id === 'string' && body.parent_id.length > 0) {
    // The new parent must live on the same page as the block (no cross-page
    // references) and must not be one of the block's own descendants.
    const parentCheck: any = db.prepare('SELECT id, page_id FROM blocks WHERE id = ?').get(body.parent_id);
    const own: any = db.prepare('SELECT page_id FROM blocks WHERE id = ?').get(id);
    if (parentCheck && own && parentCheck.page_id === own.page_id && !isDescendantBlock(body.parent_id, id)) {
      updates.push('parent_id = ?'); params.push(body.parent_id);
    }
  }
  if (typeof body.collapsed === 'boolean') {
    updates.push('collapsed = ?'); params.push(body.collapsed ? 1 : 0);
  }
  // props replaces the whole object (the editor always sends the full bag);
  // a non-object or oversized value is ignored.
  const propsJson = serializeBlockProps(body.props);
  if (propsJson !== null) { updates.push('props = ?'); params.push(propsJson); }

  if (updates.length > 0) {
    updates.push(`updated_at = datetime('now')`);
    params.push(id);
    db.prepare(`UPDATE blocks SET ${updates.join(', ')} WHERE id = ?`).run(...params);
  }

  const block = db.prepare('SELECT * FROM blocks WHERE id = ?').get(id) as Row;
  res.json({ block: normalizeBlock(block) });
});

// 8. DELETE /api/blocks/:id
// Mirrors the Pages function: removing an image/file block also removes the
// upload from disk, but only once no other block references the same id.
// With ?keep_file=1 the upload stays (the editor's undo can bring the block
// back); it is then cleaned up with its page, like any file tied to a page.
app.delete('/api/blocks/:id', (req, res) => {
  const id = req.params.id;
  const user = res.locals.user;
  const block: any = db.prepare('SELECT page_id, type, content FROM blocks WHERE id = ?').get(id);
  if (!block || !pageOwnedBy(block.page_id, user.id)) {
    return res.status(404).json({ error: 'Not found' });
  }
  db.prepare('DELETE FROM blocks WHERE id = ?').run(id);

  if (req.query.keep_file === '1') return res.json({ success: true });
  if (!block || (block.type !== 'image' && block.type !== 'file')) {
    return res.json({ success: true });
  }
  if (!STORED_FILE_ID.test(block.content || '')) {
    return res.json({ success: true });
  }

  const stillReferenced: any = db
    .prepare("SELECT 1 AS x FROM blocks WHERE type IN ('image', 'file') AND content = ? LIMIT 1")
    .get(block.content);
  if (stillReferenced) return res.json({ success: true });

  db.prepare('DELETE FROM files WHERE id = ?').run(block.content);
  const filePath = path.join(uploadsDir, block.content);
  if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
  return res.json({ success: true });
});

// 9. PUT /api/blocks/reorder
app.put('/api/blocks/reorder', (req, res) => {
  const body = req.body || {};
  const list: any[] = Array.isArray(body.blocks) ? body.blocks : [];
  const safe = list
    .filter((b: any) => b && typeof b === 'object' && typeof b.id === 'string' && Number.isFinite(b.position))
    .map((b: any) => ({ id: b.id, position: Number(b.position) }));

  const user = res.locals.user;
  for (const b of safe) {
    const row: any = db
      .prepare('SELECT p.owner_user_id AS owner FROM blocks b JOIN pages p ON p.id = b.page_id WHERE b.id = ?')
      .get(b.id);
    if (!row || row.owner !== user.id) return res.status(404).json({ error: 'Not found' });
  }

  try {
    const stmt = db.prepare('UPDATE blocks SET position = ?, updated_at = datetime(\'now\') WHERE id = ?');
    const tx = db.transaction(() => {
      for (const b of safe) stmt.run(b.position, b.id);
    });
    tx();
    res.json({ success: true });
  } catch (e: any) {
    res.status(500).json({ success: false, error: String(e?.message || e) });
  }
});

// 9b. GET /api/search — global search by pages and block content.
app.get('/api/search', requireAuth, (req, res) => {
  const q = String(req.query.q || '').trim();
  if (!q) return res.json({ results: [] });

  const user = res.locals.user;
  const pattern = `%${q}%`;

  const matchedPages: any[] = db.prepare(
    'SELECT id, title, icon, updated_at FROM pages WHERE title LIKE ? AND owner_user_id = ? AND deleted_at IS NULL ORDER BY updated_at DESC LIMIT 10'
  ).all(pattern, user.id);

  const matchedBlocks: any[] = db.prepare(
    `SELECT b.id, b.page_id, b.content, b.type, b.updated_at, p.title as page_title, p.icon as page_icon
     FROM blocks b
     JOIN pages p ON b.page_id = p.id
     WHERE b.content LIKE ? AND b.type NOT IN ('divider', 'subpage') AND p.deleted_at IS NULL AND p.owner_user_id = ?
     ORDER BY b.updated_at DESC LIMIT 25`
  ).all(pattern, user.id);

  const matchedLabels: any[] = db.prepare(
    `SELECT id, name FROM labels
     WHERE owner_user_id = ? AND name LIKE ?
     ORDER BY name COLLATE NOCASE ASC LIMIT 5`
  ).all(user.id, pattern);

  const results: any[] = [];

  for (const l of matchedLabels) {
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

  for (const p of matchedPages) {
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

  for (const b of matchedBlocks) {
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

  res.json({ results });
});

// 9b.5 Calendar events -----------------------------------------------------
// Same shapes as the Hono backend (functions/api/[[route]].ts). Times are
// wall-clock "HH:MM" strings (or null = all day); no timezone handling.

app.get('/api/events', (req, res) => {
  const range = validateEventRange(String(req.query.from || ''), String(req.query.to || ''));
  if ('error' in range) return res.status(400).json({ error: range.error });
  const user = res.locals.user;
  // All-day events (start_time null) sort first within their date, like
  // Google Calendar. The join fetches the whole year the UI needs in one go.
  const sql = range.value
    ? 'SELECT * FROM events WHERE owner_user_id = ? AND event_date >= ? AND event_date <= ? ORDER BY event_date ASC, (start_time IS NULL) DESC, start_time ASC, id ASC'
    : 'SELECT * FROM events WHERE owner_user_id = ? ORDER BY event_date ASC, (start_time IS NULL) DESC, start_time ASC, id ASC';
  const rows = range.value
    ? db.prepare(sql).all(user.id, range.value.from, range.value.to)
    : db.prepare(sql).all(user.id);
  const labelsByEvent = eventLabelsMap((rows as any[]).map(row => row.id));
  res.json({ events: (rows as any[]).map(row => ({ ...row, labels: labelsByEvent.get(row.id) ?? [] })) });
});

app.post('/api/events', (req, res) => {
  const v = validateEventInput(req.body);
  if ('error' in v) return res.status(400).json({ error: v.error });
  const lv = extractLabelIds((req.body || {}) as Record<string, unknown>);
  if ('error' in lv) return res.status(400).json({ error: lv.error });
  const labelIds = lv.value;
  const id = crypto.randomUUID();
  const user = res.locals.user;
  if (labelIds !== undefined && !labelsOwnedBy(labelIds, user.id)) {
    return res.status(400).json({ error: 'Label not found' });
  }
  db.prepare(
    'INSERT INTO events (id, title, event_date, start_time, end_time, owner_user_id) VALUES (?, ?, ?, ?, ?, ?)'
  ).run(id, v.value.title, v.value.event_date, v.value.start_time, v.value.end_time, user.id);
  if (labelIds !== undefined) replaceEventLabels(id, labelIds);
  const event: any = db.prepare('SELECT * FROM events WHERE id = ?').get(id);
  const labels = eventLabelsMap([id]).get(id) ?? [];
  res.json({ event: { ...event, labels } });
});

app.put('/api/events/:id', (req, res) => {
  const id = req.params.id;
  const user = res.locals.user;
  const existing: any = db.prepare('SELECT id FROM events WHERE id = ? AND owner_user_id = ?').get(id, user.id);
  if (!existing) return res.status(404).json({ error: 'Not found' });
  const v = validateEventInput(req.body);
  if ('error' in v) return res.status(400).json({ error: v.error });
  const lv = extractLabelIds((req.body || {}) as Record<string, unknown>);
  if ('error' in lv) return res.status(400).json({ error: lv.error });
  const labelIds = lv.value;
  if (labelIds !== undefined && !labelsOwnedBy(labelIds, user.id)) {
    return res.status(400).json({ error: 'Label not found' });
  }
  db.prepare(
    `UPDATE events SET title = ?, event_date = ?, start_time = ?, end_time = ?, updated_at = datetime('now') WHERE id = ?`
  ).run(v.value.title, v.value.event_date, v.value.start_time, v.value.end_time, id);
  if (labelIds !== undefined) replaceEventLabels(id, labelIds);
  const event: any = db.prepare('SELECT * FROM events WHERE id = ?').get(id);
  const labels = eventLabelsMap([id]).get(id) ?? [];
  res.json({ event: { ...event, labels } });
});

app.delete('/api/events/:id', (req, res) => {
  const id = req.params.id;
  const user = res.locals.user;
  const existing = db.prepare('SELECT id FROM events WHERE id = ? AND owner_user_id = ?').get(id, user.id);
  if (!existing) return res.status(404).json({ error: 'Not found' });
  const info = db.prepare('DELETE FROM events WHERE id = ?').run(id);
  res.json({ success: true, deleted: info.changes });
});

// 9b.6 Tasks (auth-gated, module-gated) -------------------------------------
// Same contract as the Hono backend (functions/api/[[route]].ts). Task
// ownership is the creator (`owner_user_id`); sharing does not apply.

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

app.get('/api/tasks', (req, res) => {
  if (!featureEnabled('tasks')) return res.status(404).json({ error: 'Not found' });

  const due = String(req.query.due || '') || 'all';
  if (!TASK_DUE_FILTERS.includes(due)) return res.status(400).json({ error: 'Invalid due filter' });

  const rawStatus = String(req.query.status || '');
  const status = rawStatus || (due === 'all' ? 'all' : 'open');
  if (!TASK_STATUS_FILTERS.includes(status)) return res.status(400).json({ error: 'Invalid status filter' });

  const from = String(req.query.from || '');
  const to = String(req.query.to || '');
  if ((from && !isValidYmd(from)) || (to && !isValidYmd(to)) || (from && to && from > to)) {
    return res.status(400).json({ error: 'Invalid date range' });
  }

  const user = res.locals.user;
  const timezone = timezoneOf();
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

  const rows: any[] = db
    .prepare(
      `${TASK_SELECT} WHERE ${wheres.join(' AND ')}
       ORDER BY due_date ASC,
         CASE priority WHEN 'high' THEN 0 WHEN 'normal' THEN 1 ELSE 2 END ASC,
         (due_time IS NULL) DESC, due_time ASC, id ASC`
    )
    .all(...params);

  const labelsByTask = taskLabelsMap(rows.map(row => row.id));
  res.json({
    tasks: rows.map(row => ({ ...toTask(row, today), labels: labelsByTask.get(row.id) ?? [] })),
    today,
    timezone,
  });
});

app.post('/api/tasks', (req, res) => {
  if (!featureEnabled('tasks')) return res.status(404).json({ error: 'Not found' });

  const v = validateTaskInput(req.body, false);
  if ('error' in v) return res.status(400).json({ error: v.error });
  const lv = extractLabelIds((req.body || {}) as Record<string, unknown>);
  if ('error' in lv) return res.status(400).json({ error: lv.error });
  const labelIds = lv.value;

  const user = res.locals.user;
  if (labelIds !== undefined && !labelsOwnedBy(labelIds, user.id)) {
    return res.status(400).json({ error: 'Label not found' });
  }
  const pageId = v.value.page_id ?? null;
  if (pageId && !pageOwnedBy(pageId, user.id)) {
    return res.status(400).json({ error: 'Page not found' });
  }

  const id = crypto.randomUUID();
  db.prepare(
    `INSERT INTO tasks (id, owner_user_id, title, due_date, start_date, end_date, due_time, end_time, status, priority, page_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?)`
  ).run(id, user.id, v.value.title, v.value.due_date, v.value.start_date ?? null, v.value.end_date ?? null, v.value.due_time ?? null, v.value.end_time ?? null, v.value.priority ?? 'normal', pageId);

  if (labelIds !== undefined) replaceTaskLabels(id, labelIds);

  const row: any = db.prepare(`${TASK_SELECT} WHERE id = ?`).get(id);
  const labels = taskLabelsMap([id]).get(id) ?? [];
  res.json({ task: { ...toTask(row, todayIn(timezoneOf())), labels } });
});

app.patch('/api/tasks/:id', (req, res) => {
  if (!featureEnabled('tasks')) return res.status(404).json({ error: 'Not found' });

  const id = req.params.id;
  const user = res.locals.user;
  const existing: any = db
    .prepare('SELECT * FROM tasks WHERE id = ? AND owner_user_id = ?')
    .get(id, user.id);
  if (!existing) return res.status(404).json({ error: 'Not found' });

  const v = validateTaskInput(req.body, true, existing);
  if ('error' in v) return res.status(400).json({ error: v.error });
  const lv = extractLabelIds((req.body || {}) as Record<string, unknown>);
  if ('error' in lv) return res.status(400).json({ error: lv.error });
  const labelIds = lv.value;

  if (labelIds !== undefined && !labelsOwnedBy(labelIds, user.id)) {
    return res.status(400).json({ error: 'Label not found' });
  }

  if (v.value.page_id && !pageOwnedBy(v.value.page_id, user.id)) {
    return res.status(400).json({ error: 'Page not found' });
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

  db.prepare(`UPDATE tasks SET ${sets.join(', ')} WHERE id = ?`).run(...params);
  if (labelIds !== undefined) replaceTaskLabels(id, labelIds);
  const row: any = db.prepare(`${TASK_SELECT} WHERE id = ?`).get(id);
  const labels = taskLabelsMap([id]).get(id) ?? [];
  res.json({ task: { ...toTask(row, todayIn(timezoneOf())), labels } });
});

app.delete('/api/tasks/:id', (req, res) => {
  if (!featureEnabled('tasks')) return res.status(404).json({ error: 'Not found' });

  const id = req.params.id;
  const user = res.locals.user;
  const existing = db
    .prepare('SELECT id FROM tasks WHERE id = ? AND owner_user_id = ?')
    .get(id, user.id);
  if (!existing) return res.status(404).json({ error: 'Not found' });

  db.prepare('DELETE FROM tasks WHERE id = ?').run(id);
  res.json({ success: true });
});

// 9b.7 Labels (auth-gated; labels are per-user, plan-06 LB1) -----------------
// Same contract as the Hono backend (functions/api/[[route]].ts).

function labelsOwnedBy(ids: string[], userId: string): boolean {
  if (ids.length === 0) return true;
  const placeholders = ids.map(() => '?').join(',');
  const row: any = db
    .prepare(`SELECT COUNT(*) AS n FROM labels WHERE id IN (${placeholders}) AND owner_user_id = ?`)
    .get(...ids, userId);
  return (row?.n ?? 0) === ids.length;
}

function taskLabelsMap(taskIds: string[]): Map<string, { id: string; name: string; color: string | null }[]> {
  const map = new Map<string, { id: string; name: string; color: string | null }[]>();
  for (let i = 0; i < taskIds.length; i += 50) {
    const slice = taskIds.slice(i, i + 50);
    const rows: any[] = db.prepare(
      `SELECT tl.task_id AS item_id, l.id, l.name, l.color FROM task_labels tl
         JOIN labels l ON l.id = tl.label_id
         WHERE tl.task_id IN (${slice.map(() => '?').join(',')})`
    ).all(...slice);
    for (const row of rows) {
      const list = map.get(row.item_id) ?? [];
      list.push({ id: row.id, name: row.name, color: row.color ?? null });
      map.set(row.item_id, list);
    }
  }
  return map;
}

function eventLabelsMap(eventIds: string[]): Map<string, { id: string; name: string; color: string | null }[]> {
  const map = new Map<string, { id: string; name: string; color: string | null }[]>();
  for (let i = 0; i < eventIds.length; i += 50) {
    const slice = eventIds.slice(i, i + 50);
    const rows: any[] = db.prepare(
      `SELECT el.event_id AS item_id, l.id, l.name, l.color FROM event_labels el
         JOIN labels l ON l.id = el.label_id
         WHERE el.event_id IN (${slice.map(() => '?').join(',')})`
    ).all(...slice);
    for (const row of rows) {
      const list = map.get(row.item_id) ?? [];
      list.push({ id: row.id, name: row.name, color: row.color ?? null });
      map.set(row.item_id, list);
    }
  }
  return map;
}

function replaceTaskLabels(taskId: string, labelIds: string[]): void {
  const insert = db.prepare('INSERT INTO task_labels (task_id, label_id) VALUES (?, ?)');
  db.transaction(() => {
    db.prepare('DELETE FROM task_labels WHERE task_id = ?').run(taskId);
    for (const labelId of labelIds) insert.run(taskId, labelId);
  })();
}

function replaceEventLabels(eventId: string, labelIds: string[]): void {
  const insert = db.prepare('INSERT INTO event_labels (event_id, label_id) VALUES (?, ?)');
  db.transaction(() => {
    db.prepare('DELETE FROM event_labels WHERE event_id = ?').run(eventId);
    for (const labelId of labelIds) insert.run(eventId, labelId);
  })();
}

function replacePageLabels(pageId: string, labelIds: string[]): void {
  const insert = db.prepare('INSERT INTO page_labels (page_id, label_id) VALUES (?, ?)');
  db.transaction(() => {
    db.prepare('DELETE FROM page_labels WHERE page_id = ?').run(pageId);
    for (const labelId of labelIds) insert.run(pageId, labelId);
  })();
}

app.get('/api/labels', (req, res) => {
  const user = res.locals.user;
  const labels = db.prepare(
    'SELECT id, name, color FROM labels WHERE owner_user_id = ? ORDER BY name COLLATE NOCASE ASC'
  ).all(user.id);
  res.json({ labels });
});

app.post('/api/labels', (req, res) => {
  const body = req.body || {};
  const v = validateLabelName(body.name);
  if ('error' in v) return res.status(400).json({ error: v.error });
  const cv = validateLabelColor(body.color ?? null);
  if ('error' in cv) return res.status(400).json({ error: cv.error });

  const user = res.locals.user;
  const duplicate = db.prepare(
    'SELECT id FROM labels WHERE owner_user_id = ? AND name = ? COLLATE NOCASE'
  ).get(user.id, v.value);
  if (duplicate) return res.status(409).json({ error: 'Label already exists' });

  const id = crypto.randomUUID();
  db.prepare('INSERT INTO labels (id, owner_user_id, name, color) VALUES (?, ?, ?, ?)')
    .run(id, user.id, v.value, cv.value);
  res.json({ label: { id, name: v.value, color: cv.value } });
});

app.patch('/api/labels/:id', (req, res) => {
  const id = req.params.id;
  const user = res.locals.user;
  const existing: any = db.prepare(
    'SELECT id, name, color FROM labels WHERE id = ? AND owner_user_id = ?'
  ).get(id, user.id);
  if (!existing) return res.status(404).json({ error: 'Not found' });

  const body = req.body || {};
  const v = validateLabelName(body.name);
  if ('error' in v) return res.status(400).json({ error: v.error });

  const duplicate = db.prepare(
    'SELECT id FROM labels WHERE owner_user_id = ? AND name = ? COLLATE NOCASE AND id != ?'
  ).get(user.id, v.value, id);
  if (duplicate) return res.status(409).json({ error: 'Label already exists' });

  let newColor: string | null = existing.color ?? null;
  if (body.color !== undefined) {
    const cv = validateLabelColor(body.color);
    if ('error' in cv) return res.status(400).json({ error: cv.error });
    newColor = cv.value;
  }

  db.prepare('UPDATE labels SET name = ?, color = ? WHERE id = ?').run(v.value, newColor, id);
  res.json({ label: { id, name: v.value, color: newColor } });
});

app.delete('/api/labels/:id', (req, res) => {
  const id = req.params.id;
  const user = res.locals.user;
  const existing = db.prepare(
    'SELECT id FROM labels WHERE id = ? AND owner_user_id = ?'
  ).get(id, user.id);
  if (!existing) return res.status(404).json({ error: 'Not found' });

  db.prepare('DELETE FROM labels WHERE id = ? AND owner_user_id = ?').run(id, user.id);
  res.json({ success: true });
});

app.get('/api/labels/:id/items', (req, res) => {
  const id = req.params.id;
  const user = res.locals.user;
  const label: any = db.prepare(
    'SELECT id, name, color FROM labels WHERE id = ? AND owner_user_id = ?'
  ).get(id, user.id);
  if (!label) return res.status(404).json({ error: 'Not found' });

  const today = todayIn(timezoneOf());

  const pages = db.prepare(
    `SELECT p.id, p.title, p.icon FROM page_labels pl
       JOIN pages p ON p.id = pl.page_id
       WHERE pl.label_id = ? AND p.owner_user_id = ? AND p.deleted_at IS NULL
       ORDER BY p.title COLLATE NOCASE ASC`
  ).all(id, user.id);

  const taskRows: any[] = db.prepare(
    `SELECT t.id, t.title, t.due_date, t.start_date, t.end_date, t.due_time, t.end_time, t.status, t.priority, t.page_id, t.completed_at
       FROM task_labels tl JOIN tasks t ON t.id = tl.task_id
       WHERE tl.label_id = ? AND t.owner_user_id = ?
       ORDER BY t.due_date ASC,
         CASE t.priority WHEN 'high' THEN 0 WHEN 'normal' THEN 1 ELSE 2 END ASC,
         (t.due_time IS NULL) DESC, t.due_time ASC, t.id ASC`
  ).all(id, user.id);

  const eventRows: any[] = db.prepare(
    `SELECT e.id, e.title, e.event_date, e.start_time, e.end_time, e.created_at, e.updated_at
       FROM event_labels el JOIN events e ON e.id = el.event_id
       WHERE el.label_id = ? AND e.owner_user_id = ?
       ORDER BY e.event_date ASC, (e.start_time IS NULL) DESC, e.start_time ASC, e.id ASC`
  ).all(id, user.id);

  const labelsByTask = taskLabelsMap(taskRows.map(row => row.id));
  const labelsByEvent = eventLabelsMap(eventRows.map(row => row.id));

  res.json({
    label,
    pages,
    tasks: taskRows.map(row => ({ ...toTask(row, today), labels: labelsByTask.get(row.id) ?? [] })),
    events: eventRows.map(row => ({ ...row, labels: labelsByEvent.get(row.id) ?? [] })),
  });
});

// 9c. GET /api/link-preview?url=... — title, description, image, site name and
// icon of a web page, for bookmark blocks. The URL is fetched from here, so the
// fetcher refuses private/local targets and pins the connection to a vetted
// address (see linkFetch.ts). 400 invalid or refused URL, 502 the page could not
// be read, 504 it took too long.
app.get('/api/link-preview', async (req, res) => {
  const raw = typeof req.query.url === 'string' ? req.query.url : '';
  try {
    res.json(await fetchLinkPreview(raw, previewRequest));
  } catch (e) {
    if (e instanceof LinkPreviewError) return res.status(e.status).json({ error: e.message });
    console.error('[server] link preview failed', e);
    res.status(502).json({ error: 'Could not read that page' });
  }
});

const uploadsDir = path.resolve(process.cwd(), 'uploads');
if (!fs.existsSync(uploadsDir)) {
  fs.mkdirSync(uploadsDir, { recursive: true });
}

// 10. POST /api/files/upload (multipart with multer + disk storage).
// Multer aborts oversize bodies with an error that Express would turn into an
// HTML 500, so it is mapped to the same JSON the Hono backend returns.
app.post('/api/files/upload', requireAuth, (req, res, next) => {
  upload.single('file')(req, res, (err: unknown) => {
    if (err instanceof multer.MulterError && err.code === 'LIMIT_FILE_SIZE') {
      return res.status(400).json({ error: 'File too large (max 25MB)' });
    }
    if (err) return next(err);
    next();
  });
}, (req, res) => {
  const file = (req as any).file as Express.Multer.File | undefined;
  const pageId = (req.body?.page_id as string | undefined) || null;
  if (!file) return res.status(400).json({ error: 'No file' });

  const id = crypto.randomUUID();
  const filePath = path.join(uploadsDir, id);
  fs.writeFileSync(filePath, file.buffer);

  db.prepare(
    'INSERT INTO files (id, name, mime_type, size, storage, page_id, owner_user_id) VALUES (?, ?, ?, ?, ?, ?, ?)'
  ).run(id, file.originalname.slice(0, 255), file.mimetype.slice(0, 128), file.size, 'disk', pageId, res.locals.user.id);

  const row: any = db.prepare(
    'SELECT id, name, mime_type, size, page_id, created_at FROM files WHERE id = ?'
  ).get(id);
  row.url = `/api/files/${id}`;
  res.json({ file: row });
});

// 11. GET /api/files/:id — serves from uploads/ on disk. No base64 fallback:
// local dev mirrors the production path, which reads bytes from object storage.
// Unauthenticated on purpose (public share links), hence the hardening headers:
// nosniff + a sandboxing CSP on every file, inline display only for the
// INLINE_SAFE_TYPES allowlist.
app.get('/api/files/:id', (req, res) => {
  const id = String(req.params.id);
  // Ids are always UUIDs we generated; also keeps odd values out of path.join.
  if (!STORED_FILE_ID.test(id)) return res.status(404).json({ error: 'Not found' });
  const filePath = path.join(uploadsDir, id);

  const file: any = db.prepare('SELECT id, name, mime_type FROM files WHERE id = ?').get(id);
  if (!file) return res.status(404).json({ error: 'Not found' });

  if (!fs.existsSync(filePath)) {
    return res.status(404).json({ error: 'File data missing' });
  }

  const baseType = String(file.mime_type || '').split(';')[0].trim().toLowerCase();
  res.setHeader('Content-Type', file.mime_type);
  res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader(
    'Content-Security-Policy',
    // Chrome refuses to open its PDF viewer inside a sandboxed document, and
    // the viewer runs PDF script in its own isolated process anyway.
    `default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'${baseType === 'application/pdf' ? '' : '; sandbox'}`
  );
  res.setHeader(
    'Content-Disposition',
    INLINE_SAFE_TYPES.has(baseType)
      ? 'inline'
      : `attachment; filename*=UTF-8''${encodeContentDispositionName(file.name || 'file')}`
  );
  return res.sendFile(filePath);
});

// Listen

const PORT = Number(process.env.PORT) || 3000;
app.listen(PORT, () => {
  console.log(`[server] http://localhost:${PORT} (auth: ${authEnv.username}/***)`);
});
