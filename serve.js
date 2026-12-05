#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
// ClawDoc local server — serves the UI and proxies workspace file reads.
// Run: node serve.js

const http = require('http');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const url = require('url');
const os = require('os');
const { WebSocketServer } = require('ws');
const pty = require('node-pty');
const chokidar = require('chokidar');
const gitOps = require('./git');
const github = require('./github');
const crm = require('./crm');
const geminiImage = require('./gemini-image');
// Workspace scan used as a safety net when the watcher misses events. Requiring
// index.js does not index — it only runs its walk when invoked as a script.
const { scanWorkspaces, diffScans } = require('./index.js');

const SCRIPT_DIR = __dirname;
const APP_DIR = path.join(SCRIPT_DIR, 'app');

// Bundled pandoc-wasm shim. Exposed on the embedded terminal/agent PATH so
// Claude Code can run `pandoc` with no native install (it's a script that runs
// the wasm via this process's Node/Electron runtime — see app/vendor/pandoc/).
// A packaged asar is read-only and a shell can't exec from inside it, so target
// the unpacked copy (forge.config.js unpacks vendor/pandoc); in dev __dirname
// has no app.asar so the path is used as-is.
const PANDOC_BIN_DIR = path.join(APP_DIR, 'vendor', 'pandoc', 'bin')
  .replace(`app.asar${path.sep}`, `app.asar.unpacked${path.sep}`);
// Build the env for spawned terminal/agent processes: prepend the bundled tools
// to PATH and hand them the Node/Electron binary to run the wasm shim with.
function terminalEnv(extra) {
  const sep = process.platform === 'win32' ? ';' : ':';
  return {
    ...process.env,
    PATH: PANDOC_BIN_DIR + sep + (process.env.PATH || ''),
    CLAWDOC_NODE: process.execPath,
    // Lets scripts run inside a spawned terminal/agent (e.g. the nano-banana
    // skill) find this instance's local API without guessing the port.
    CLAWDOC_PORT: String(PORT),
    // Model-provider overrides (#43) layered on top of process.env so every
    // spawned `claude` (terminal + agent) talks to the configured endpoint.
    // Unset/Anthropic preset → empty object → no behavior change.
    ...providerEnv(),
    ...extra,
  };
}

// Build the ANTHROPIC_* env overrides from saved provider settings. Returns
// {} for the default (Anthropic) provider so existing users see no change.
function providerEnv() {
  let p;
  try { p = getProviderSettings(); } catch { return {}; }
  if (!p || !p.preset || p.preset === 'anthropic') return {};
  const env = {};
  if (p.baseUrl) env.ANTHROPIC_BASE_URL = p.baseUrl;
  if (p.apiKey) {
    env.ANTHROPIC_API_KEY = p.apiKey;
    // Some Anthropic-compatible proxies read the token from AUTH_TOKEN instead.
    env.ANTHROPIC_AUTH_TOKEN = p.apiKey;
  }
  if (p.model) env.ANTHROPIC_MODEL = p.model;
  return env;
}
// Writable data directory — overridable so packaged apps can redirect to userData.
const DATA_DIR = process.env.CLAWDOC_DATA_DIR || SCRIPT_DIR;
const INDEX_PATH = path.join(DATA_DIR, 'index.json');
const SEARCH_PATH = path.join(DATA_DIR, 'search.json');
const PORT = Number(process.env.CLAWDOC_PORT || 7878);

const SETTINGS_PATH = path.join(DATA_DIR, 'settings.json');

// Returns array of absolute paths from -p/--path flags, or null if none given.
function parseCliRootPaths(argv) {
  const out = [];
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if ((a === '-p' || a === '--path') && argv[i + 1]) {
      out.push(path.resolve(argv[i + 1]));
      i++;
    } else if (a.startsWith('--path=')) {
      out.push(path.resolve(a.slice('--path='.length)));
    } else if (a.startsWith('-p=')) {
      out.push(path.resolve(a.slice('-p='.length)));
    }
  }
  return out.length ? out : null;
}

function loadSettingsFile() {
  if (!fs.existsSync(SETTINGS_PATH)) return null;
  try {
    const s = JSON.parse(fs.readFileSync(SETTINGS_PATH, 'utf8'));
    if (s && Array.isArray(s.workspaces)) return s;
  } catch {}
  return null;
}

function saveSettingsFile(s) {
  fs.writeFileSync(SETTINGS_PATH, JSON.stringify(s, null, 2) + '\n', { mode: 0o600 });
}

// Read the full settings object (workspaces + git config + token). Always
// returns a normalized shape; callers shouldn't have to defend against missing
// keys.
function readSettings() {
  let s = null;
  try {
    if (fs.existsSync(SETTINGS_PATH)) s = JSON.parse(fs.readFileSync(SETTINGS_PATH, 'utf8'));
  } catch {}
  s = s || {};
  s.workspaces = Array.isArray(s.workspaces) ? s.workspaces : [];
  s.github = s.github && typeof s.github === 'object' ? s.github : {};
  s.git = s.git && typeof s.git === 'object' ? s.git : {};
  s.git.perWorkspace = s.git.perWorkspace && typeof s.git.perWorkspace === 'object'
    ? s.git.perWorkspace : {};
  return s;
}

function writeSettings(s) {
  // Keep workspaces in sync with the live ROOTS so a UI workspace edit and a
  // git-settings change don't trample each other.
  saveSettingsFile(s);
}

function getGitSettingsFor(absPath) {
  const s = readSettings();
  return s.git.perWorkspace[absPath] || null;
}

function setGitSettingsFor(absPath, cfg) {
  const s = readSettings();
  if (cfg === null) delete s.git.perWorkspace[absPath];
  else s.git.perWorkspace[absPath] = { ...(s.git.perWorkspace[absPath] || {}), ...cfg };
  writeSettings(s);
}

// Model-provider config (#43): { preset, baseUrl, apiKey, model }. Stored in
// settings.json (mode 0600). The apiKey is the one sensitive field; it's never
// sent back to the client — only a `hasKey` flag is.
function getProviderSettings() {
  const s = readSettings();
  const p = s.provider && typeof s.provider === 'object' ? s.provider : {};
  return {
    preset: typeof p.preset === 'string' ? p.preset : 'anthropic',
    baseUrl: typeof p.baseUrl === 'string' ? p.baseUrl : '',
    apiKey: typeof p.apiKey === 'string' ? p.apiKey : '',
    model: typeof p.model === 'string' ? p.model : '',
  };
}

function setProviderSettings(cfg) {
  const s = readSettings();
  const cur = getProviderSettings();
  const next = {
    preset: typeof cfg.preset === 'string' ? cfg.preset : cur.preset,
    baseUrl: typeof cfg.baseUrl === 'string' ? cfg.baseUrl.trim() : cur.baseUrl,
    model: typeof cfg.model === 'string' ? cfg.model.trim() : cur.model,
    // Only touch the key when the client explicitly supplies a new one
    // (apiKeyProvided); otherwise retain the stored value so re-saving other
    // fields doesn't wipe it.
    apiKey: cfg.apiKeyProvided ? String(cfg.apiKey || '').trim() : cur.apiKey,
  };
  s.provider = next;
  writeSettings(s);
  return next;
}

// Gemini config for on-demand image asset generation ("nano banana"):
// { apiKey, baseUrl, defaultModel, imageModel }. Stored in settings.json
// (mode 0600), separate from the coding-agent `provider` block above — this
// one is for the doc/asset-generation flows, not the embedded Claude Code.
function getGeminiSettings() {
  const s = readSettings();
  const g = s.gemini && typeof s.gemini === 'object' ? s.gemini : {};
  return {
    apiKey: typeof g.apiKey === 'string' ? g.apiKey : '',
    baseUrl: typeof g.baseUrl === 'string' && g.baseUrl
      ? g.baseUrl : 'https://generativelanguage.googleapis.com/v1beta',
    defaultModel: typeof g.defaultModel === 'string' && g.defaultModel
      ? g.defaultModel : 'gemini-2.5-flash',
    imageModel: typeof g.imageModel === 'string' && g.imageModel
      ? g.imageModel : 'gemini-3.1-flash-image-preview',
  };
}

function setGeminiSettings(cfg) {
  const s = readSettings();
  const cur = getGeminiSettings();
  const next = {
    baseUrl: typeof cfg.baseUrl === 'string' && cfg.baseUrl.trim() ? cfg.baseUrl.trim() : cur.baseUrl,
    defaultModel: typeof cfg.defaultModel === 'string' && cfg.defaultModel.trim() ? cfg.defaultModel.trim() : cur.defaultModel,
    imageModel: typeof cfg.imageModel === 'string' && cfg.imageModel.trim() ? cfg.imageModel.trim() : cur.imageModel,
    // Only touch the key when the client explicitly supplies a new one
    // (apiKeyProvided); otherwise retain the stored value so re-saving other
    // fields doesn't wipe it.
    apiKey: cfg.apiKeyProvided ? String(cfg.apiKey || '').trim() : cur.apiKey,
  };
  s.gemini = next;
  writeSettings(s);
  return next;
}

// CRM feature settings: { enabled: bool, dbPath: string }. Off by default.
// When enabled, a virtual "CRM" root shows up above the workspaces in the
// sidebar and the /api/crm/* endpoints go live.
function getCrmSettings() {
  const s = readSettings();
  const c = s.crm && typeof s.crm === 'object' ? s.crm : {};
  return {
    enabled: !!c.enabled,
    dbPath: typeof c.dbPath === 'string' && c.dbPath.trim() ? c.dbPath.trim() : crm.defaultDbPath(),
  };
}

function setCrmSettings(cfg) {
  const s = readSettings();
  const cur = getCrmSettings();
  const next = {
    enabled: typeof cfg.enabled === 'boolean' ? cfg.enabled : cur.enabled,
    dbPath: typeof cfg.dbPath === 'string' && cfg.dbPath.trim() ? cfg.dbPath.trim() : cur.dbPath,
  };
  s.crm = next;
  writeSettings(s);
  return next;
}

function getGithubToken() {
  const s = readSettings();
  return s.github.token || null;
}

function setGithubToken(token, profile) {
  const s = readSettings();
  if (token) s.github = { ...s.github, token, login: profile && profile.login, name: profile && profile.name };
  else s.github = {};
  writeSettings(s);
}

// Determine the initial workspace list using this priority:
//   1. CLI -p flags win for this session (don't overwrite settings.json)
//   2. settings.json if it exists
//   3. CLAWDOC_ROOT env or process.cwd() as the final default (and persist it)
function resolveInitialRootPaths() {
  const cli = parseCliRootPaths(process.argv);
  const settings = loadSettingsFile();
  if (cli) {
    // Only persist if no settings file exists yet, so the user's saved
    // workspaces aren't blown away by a one-off CLI launch.
    if (!settings) {
      try { saveSettingsFile({ ...readSettings(), workspaces: cli }); } catch {}
    }
    return cli;
  }
  if (settings) return settings.workspaces.map(w => path.resolve(typeof w === 'string' ? w : w.path));
  const def = [path.resolve(process.env.CLAWDOC_ROOT || process.cwd())];
  try { saveSettingsFile({ ...readSettings(), workspaces: def }); } catch {}
  return def;
}

function namedRoots(paths) {
  const used = new Map();
  return paths.map(p => {
    const base = path.basename(p) || p;
    let name = base;
    let n = 2;
    while (used.has(name)) name = base + '-' + n++;
    used.set(name, true);
    return { name, path: p };
  });
}

// `let` because the user can edit workspaces from the UI at runtime — no
// server restart needed when the list changes.
let ROOTS = namedRoots(resolveInitialRootPaths());
let ROOT_BY_NAME = new Map(ROOTS.map(r => [r.name, r]));

// Convert a workspace-prefixed path like "Business/Products/foo.md" into an
// absolute filesystem path. Returns null if the prefix doesn't match any
// known workspace or the resolved path escapes its root.
function resolveWorkspacePath(prefixed) {
  if (!prefixed) return null;
  const i = prefixed.indexOf('/');
  const rootName = i < 0 ? prefixed : prefixed.slice(0, i);
  const rel = i < 0 ? '' : prefixed.slice(i + 1);
  const root = ROOT_BY_NAME.get(rootName);
  if (!root) return null;
  const fp = path.join(root.path, rel);
  if (!safeInside(root.path, fp)) return null;
  return { fp, root, rel };
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.wasm': 'application/wasm',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.md': 'text/plain; charset=utf-8',
  '.markdown': 'text/plain; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.pdf': 'application/pdf',
  '.mp4': 'video/mp4',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
};

function safeInside(root, target) {
  const resolved = path.resolve(target);
  const rel = path.relative(root, resolved);
  return rel === '' || (!!rel && !rel.startsWith('..') && !path.isAbsolute(rel));
}

function sendText(res, status, body, type) {
  res.writeHead(status, { 'Content-Type': type || 'text/plain; charset=utf-8' });
  res.end(body);
}

function sendFile(res, fp, downloadName) {
  let stat;
  try { stat = fs.statSync(fp); } catch { return sendText(res, 404, 'Not found'); }
  if (!stat.isFile()) return sendText(res, 404, 'Not found');
  const ext = path.extname(fp).toLowerCase();
  const type = MIME[ext] || 'application/octet-stream';
  const headers = {
    'Content-Type': type,
    'Content-Length': stat.size,
    'Cache-Control': 'no-cache',
  };
  if (downloadName) {
    // Force a save dialog rather than inline display for the Download button.
    const safe = String(downloadName).replace(/[\r\n"]/g, '');
    headers['Content-Disposition'] = `attachment; filename="${safe}"`;
  }
  res.writeHead(200, headers);
  fs.createReadStream(fp).pipe(res);
}

function handleReindex(res) {
  // Pass the same -p flags to index.js so a Reindex button click rescans the
  // same workspaces we're currently serving.
  const args = [path.join(SCRIPT_DIR, 'index.js')];
  for (const r of ROOTS) { args.push('-p', r.path); }
  const child = spawn(process.execPath, args, {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
  });
  let out = '', err = '';
  child.stdout.on('data', d => out += d.toString());
  child.stderr.on('data', d => err += d.toString());
  child.on('close', code => {
    sendText(res, code === 0 ? 200 : 500,
      JSON.stringify({ code, stdout: out, stderr: err }),
      'application/json; charset=utf-8');
  });
}

const server = http.createServer((req, res) => {
  let pathname;
  let query;
  try {
    const u = url.parse(req.url, true);
    pathname = decodeURIComponent(u.pathname);
    query = u.query;
  } catch {
    return sendText(res, 400, 'Bad request');
  }

  if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
    return sendFile(res, path.join(APP_DIR, 'index.html'));
  }

  if (req.method === 'GET' && pathname.startsWith('/app/')) {
    const fp = path.join(APP_DIR, pathname.slice('/app/'.length));
    if (!safeInside(APP_DIR, fp)) return sendText(res, 403, 'Forbidden');
    return sendFile(res, fp);
  }

  if (req.method === 'GET' && pathname === '/api/index') {
    if (!fs.existsSync(INDEX_PATH)) {
      return sendText(res, 404, '{"error":"no index yet"}', 'application/json; charset=utf-8');
    }
    return sendFile(res, INDEX_PATH);
  }

  // Full-body search payload (#29). Lazily fetched by the client to build the
  // in-browser MiniSearch index; kept separate from /api/index so first paint
  // isn't blocked on the heavier full-text bytes.
  if (req.method === 'GET' && pathname === '/api/search') {
    if (!fs.existsSync(SEARCH_PATH)) {
      return sendText(res, 404, '{"error":"no search index yet"}', 'application/json; charset=utf-8');
    }
    return sendFile(res, SEARCH_PATH);
  }

  if (req.method === 'POST' && pathname === '/api/reindex') {
    return handleReindex(res);
  }

  // Cheap "did the watcher miss anything?" check. The client fires this when
  // it regains focus, so files added in Finder while ClawDoc was in the
  // background show up immediately instead of waiting for the sweep timer.
  // Answers right away; any resulting reindex arrives over SSE as usual.
  if (req.method === 'POST' && pathname === '/api/rescan') {
    runSweep().catch(() => {});
    return sendJson(res, 200, { ok: true });
  }

  if (req.method === 'GET' && pathname === '/api/events') {
    return handleEventsStream(req, res);
  }

  if (req.method === 'GET' && (pathname === '/file' || pathname === '/asset')) {
    const prefixed = (query && query.path) || '';
    if (!prefixed) return sendText(res, 400, 'missing path');
    const r = resolveWorkspacePath(prefixed);
    if (!r) return sendText(res, 403, 'Forbidden or unknown workspace');
    const download = query && query.download === '1' ? path.basename(r.fp) : null;
    return sendFile(res, r.fp, download);
  }

  // Path-shaped raw file endpoint. Used for HTML iframes so that relative
  // refs like `assets/foo.png` inside a deck resolve against the document's
  // folder. The first segment is the workspace name; the rest is relative
  // to that workspace's root on disk.
  if (req.method === 'GET' && pathname.startsWith('/raw/')) {
    const prefixed = pathname.slice('/raw/'.length);
    if (!prefixed) return sendText(res, 400, 'missing path');
    const r = resolveWorkspacePath(prefixed);
    if (!r) return sendText(res, 403, 'Forbidden or unknown workspace');
    return sendFile(res, r.fp);
  }

  if (req.method === 'GET' && pathname === '/api/open') {
    // reveal=0 opens the file in its default app; otherwise reveal it in Finder.
    const prefixed = (query && query.path) || '';
    const r = resolveWorkspacePath(prefixed);
    if (!r) return sendText(res, 403, 'Forbidden or unknown workspace');
    const reveal = !query || query.reveal !== '0';
    const args = reveal ? ['-R', r.fp] : [r.fp];
    spawn('open', args, { detached: true, stdio: 'ignore' }).unref();
    return sendText(res, 200, '{"ok":true}', 'application/json; charset=utf-8');
  }

  if (req.method === 'POST' && pathname === '/api/save') {
    return handleSave(req, res, query);
  }

  if (req.method === 'POST' && pathname === '/api/delete') {
    return readJsonBody(req, res, (b) => handleDelete(res, b));
  }

  if (req.method === 'POST' && pathname === '/api/rename') {
    return readJsonBody(req, res, (b) => handleRename(res, b));
  }

  if (req.method === 'POST' && pathname === '/api/move') {
    return readJsonBody(req, res, (b) => handleMove(res, b));
  }

  if (req.method === 'POST' && pathname === '/api/mkdir') {
    return readJsonBody(req, res, (b) => handleMkdir(res, b));
  }

  if (req.method === 'POST' && pathname === '/api/touch') {
    return readJsonBody(req, res, (b) => handleTouch(res, b));
  }

  if (req.method === 'POST' && pathname === '/api/copy') {
    return readJsonBody(req, res, (b) => handleCopy(res, b));
  }

  if (req.method === 'GET' && pathname === '/api/settings') {
    return sendText(res, 200,
      JSON.stringify({ workspaces: ROOTS.map(r => ({ name: r.name, path: r.path })) }),
      'application/json; charset=utf-8');
  }

  if (req.method === 'POST' && pathname === '/api/settings') {
    return handleSaveSettings(req, res);
  }

  // ---- CRM (sales pipeline) ----
  // Bundled dashboard/report views. Served under /crm/* so they can be embedded
  // as tabs; both HTML files fetch /api/crm/funnel.json which queries the DB
  // in real time (no manual regen step, unlike the standalone script).
  if (req.method === 'GET' && (pathname === '/crm/dashboard' || pathname === '/crm/dashboard.html')) {
    return sendFile(res, path.join(APP_DIR, 'crm', 'dashboard.html'));
  }
  if (req.method === 'GET' && (pathname === '/crm/report' || pathname === '/crm/report.html')) {
    return sendFile(res, path.join(APP_DIR, 'crm', 'report.html'));
  }
  if (req.method === 'GET' && (pathname === '/crm/todo' || pathname === '/crm/todo.html')) {
    return sendFile(res, path.join(APP_DIR, 'crm', 'todo.html'));
  }
  if (req.method === 'GET' && (pathname === '/crm/activity' || pathname === '/crm/activity.html')) {
    return sendFile(res, path.join(APP_DIR, 'crm', 'activity.html'));
  }

  if (req.method === 'GET' && pathname === '/api/crm/funnel.json') {
    const cfg = getCrmSettings();
    if (!cfg.enabled) return sendJson(res, 404, { error: 'CRM is disabled — enable it in Settings' });
    try {
      const abs = crm.resolveDbPath(cfg.dbPath);
      const funnel = crm.getFunnel(abs);
      return sendJson(res, 200, funnel);
    } catch (err) {
      const code = err && err.code === 'ENOENT' ? 404 : 500;
      return sendJson(res, code, { error: err && err.message || String(err) });
    }
  }

  if (req.method === 'GET' && pathname === '/api/crm/tasks.json') {
    const cfg = getCrmSettings();
    if (!cfg.enabled) return sendJson(res, 404, { error: 'CRM is disabled — enable it in Settings' });
    try {
      const abs = crm.resolveDbPath(cfg.dbPath);
      return sendJson(res, 200, crm.getOpenTasks(abs));
    } catch (err) {
      const code = err && err.code === 'ENOENT' ? 404 : 500;
      return sendJson(res, code, { error: err && err.message || String(err) });
    }
  }
  if (req.method === 'POST' && pathname === '/api/crm/tasks') {
    const cfg = getCrmSettings();
    if (!cfg.enabled) return sendJson(res, 404, { error: 'CRM is disabled — enable it in Settings' });
    return readJsonBody(req, res, (body) => {
      try {
        const abs = crm.resolveDbPath(cfg.dbPath);
        return sendJson(res, 201, crm.createTask(abs, body || {}));
      } catch (err) {
        return sendJson(res, 400, { error: err && err.message || String(err) });
      }
    });
  }
  if (req.method === 'GET' && pathname === '/api/crm/lookups') {
    const cfg = getCrmSettings();
    if (!cfg.enabled) return sendJson(res, 404, { error: 'CRM is disabled — enable it in Settings' });
    try {
      const abs = crm.resolveDbPath(cfg.dbPath);
      return sendJson(res, 200, crm.getLookups(abs));
    } catch (err) {
      const code = err && err.code === 'ENOENT' ? 404 : 500;
      return sendJson(res, code, { error: err && err.message || String(err) });
    }
  }
  if (req.method === 'PATCH' && pathname.startsWith('/api/crm/tasks/')) {
    const cfg = getCrmSettings();
    if (!cfg.enabled) return sendJson(res, 404, { error: 'CRM is disabled — enable it in Settings' });
    const id = pathname.slice('/api/crm/tasks/'.length);
    if (!/^\d+$/.test(id)) return sendJson(res, 400, { error: 'bad task id' });
    return readJsonBody(req, res, (body) => {
      try {
        const abs = crm.resolveDbPath(cfg.dbPath);
        return sendJson(res, 200, crm.updateTask(abs, id, body || {}));
      } catch (err) {
        return sendJson(res, 400, { error: err && err.message || String(err) });
      }
    });
  }
  if (req.method === 'DELETE' && pathname.startsWith('/api/crm/tasks/')) {
    const cfg = getCrmSettings();
    if (!cfg.enabled) return sendJson(res, 404, { error: 'CRM is disabled — enable it in Settings' });
    const id = pathname.slice('/api/crm/tasks/'.length);
    if (!/^\d+$/.test(id)) return sendJson(res, 400, { error: 'bad task id' });
    try {
      const abs = crm.resolveDbPath(cfg.dbPath);
      return sendJson(res, 200, crm.deleteTask(abs, id));
    } catch (err) {
      return sendJson(res, 500, { error: err && err.message || String(err) });
    }
  }

  // Activities feed (calls, emails, meetings, notes, …)
  if (req.method === 'GET' && pathname === '/api/crm/activities.json') {
    const cfg = getCrmSettings();
    if (!cfg.enabled) return sendJson(res, 404, { error: 'CRM is disabled — enable it in Settings' });
    try {
      const abs = crm.resolveDbPath(cfg.dbPath);
      const opts = {
        limit: query && query.limit,
        type: query && query.type,
      };
      return sendJson(res, 200, crm.getActivities(abs, opts));
    } catch (err) {
      const code = err && err.code === 'ENOENT' ? 404 : 500;
      return sendJson(res, code, { error: err && err.message || String(err) });
    }
  }
  if (req.method === 'POST' && pathname === '/api/crm/activities') {
    const cfg = getCrmSettings();
    if (!cfg.enabled) return sendJson(res, 404, { error: 'CRM is disabled — enable it in Settings' });
    return readJsonBody(req, res, (body) => {
      try {
        const abs = crm.resolveDbPath(cfg.dbPath);
        return sendJson(res, 201, crm.createActivity(abs, body || {}));
      } catch (err) {
        return sendJson(res, 400, { error: err && err.message || String(err) });
      }
    });
  }
  if (req.method === 'PATCH' && pathname.startsWith('/api/crm/activities/')) {
    const cfg = getCrmSettings();
    if (!cfg.enabled) return sendJson(res, 404, { error: 'CRM is disabled — enable it in Settings' });
    const id = pathname.slice('/api/crm/activities/'.length);
    if (!/^\d+$/.test(id)) return sendJson(res, 400, { error: 'bad activity id' });
    return readJsonBody(req, res, (body) => {
      try {
        const abs = crm.resolveDbPath(cfg.dbPath);
        return sendJson(res, 200, crm.updateActivity(abs, id, body || {}));
      } catch (err) {
        return sendJson(res, 400, { error: err && err.message || String(err) });
      }
    });
  }
  if (req.method === 'DELETE' && pathname.startsWith('/api/crm/activities/')) {
    const cfg = getCrmSettings();
    if (!cfg.enabled) return sendJson(res, 404, { error: 'CRM is disabled — enable it in Settings' });
    const id = pathname.slice('/api/crm/activities/'.length);
    if (!/^\d+$/.test(id)) return sendJson(res, 400, { error: 'bad activity id' });
    try {
      const abs = crm.resolveDbPath(cfg.dbPath);
      return sendJson(res, 200, crm.deleteActivity(abs, id));
    } catch (err) {
      return sendJson(res, 500, { error: err && err.message || String(err) });
    }
  }

  if (req.method === 'GET' && pathname === '/api/crm/settings') {
    const cfg = getCrmSettings();
    const abs = crm.resolveDbPath(cfg.dbPath);
    return sendJson(res, 200, {
      enabled: cfg.enabled,
      dbPath: cfg.dbPath,
      resolvedDbPath: abs,
      exists: fs.existsSync(abs),
      defaultDbPath: crm.defaultDbPath(),
    });
  }

  if (req.method === 'POST' && pathname === '/api/crm/settings') {
    return readJsonBody(req, res, (b) => {
      try {
        const next = setCrmSettings(b || {});
        const abs = crm.resolveDbPath(next.dbPath);
        // Auto-init: if the user enabled CRM and the DB doesn't exist yet,
        // create the file + schema so the dashboard has something to query.
        if (next.enabled && !fs.existsSync(abs)) {
          crm.initDb(abs);
        }
        return sendJson(res, 200, {
          ok: true,
          enabled: next.enabled,
          dbPath: next.dbPath,
          resolvedDbPath: abs,
          exists: fs.existsSync(abs),
        });
      } catch (err) {
        return sendJson(res, 500, { error: 'Failed to save CRM settings: ' + (err && err.message || err) });
      }
    });
  }

  if (req.method === 'POST' && pathname === '/api/crm/init') {
    // Explicit re-init endpoint — useful if the user points at a fresh path
    // and wants to seed the schema without toggling enabled off/on.
    const cfg = getCrmSettings();
    try {
      const abs = crm.resolveDbPath(cfg.dbPath);
      crm.initDb(abs);
      return sendJson(res, 200, { ok: true, dbPath: abs });
    } catch (err) {
      return sendJson(res, 500, { error: err && err.message || String(err) });
    }
  }

  // ---- model provider (#43) ----
  if (req.method === 'GET' && pathname === '/api/provider') {
    const p = getProviderSettings();
    return sendJson(res, 200, {
      preset: p.preset, baseUrl: p.baseUrl, model: p.model, hasKey: !!p.apiKey,
    });
  }
  if (req.method === 'POST' && pathname === '/api/provider') {
    return readJsonBody(req, res, (b) => {
      try {
        const next = setProviderSettings(b || {});
        sendJson(res, 200, {
          ok: true, preset: next.preset, baseUrl: next.baseUrl, model: next.model, hasKey: !!next.apiKey,
        });
      } catch (err) {
        sendJson(res, 500, { error: 'Failed to save provider settings: ' + err.message });
      }
    });
  }

  // ---- Gemini (nano banana asset generation) ----
  if (req.method === 'GET' && pathname === '/api/gemini') {
    const g = getGeminiSettings();
    return sendJson(res, 200, {
      baseUrl: g.baseUrl, defaultModel: g.defaultModel, imageModel: g.imageModel, hasKey: !!g.apiKey,
    });
  }
  if (req.method === 'POST' && pathname === '/api/gemini') {
    return readJsonBody(req, res, (b) => {
      try {
        const next = setGeminiSettings(b || {});
        sendJson(res, 200, {
          ok: true, baseUrl: next.baseUrl, defaultModel: next.defaultModel, imageModel: next.imageModel, hasKey: !!next.apiKey,
        });
      } catch (err) {
        sendJson(res, 500, { error: 'Failed to save Gemini settings: ' + err.message });
      }
    });
  }

  // Generate an image asset with Gemini ("nano banana") and write it straight
  // into a workspace. `path` is workspace-prefixed (e.g. "Business/Products/
  // cartaja/assets/hero.png"); `refs` is an optional array of workspace-
  // prefixed paths to existing images to compose/edit alongside the prompt.
  // This is the same call the bundled `nano-banana` skill makes from inside
  // an embedded agent session — see gemini-image.js's header comment.
  if (req.method === 'POST' && pathname === '/api/gemini/generate-image') {
    return readJsonBody(req, res, async (b) => {
      try {
        const g = getGeminiSettings();
        const prompt = typeof (b && b.prompt) === 'string' ? b.prompt.trim() : '';
        if (!prompt) return sendJson(res, 400, { error: 'missing prompt' });
        const outPrefixed = b && b.path;
        if (!outPrefixed) return sendJson(res, 400, { error: 'missing path' });
        const r = resolveWorkspacePath(outPrefixed);
        if (!r) return sendJson(res, 403, { error: 'forbidden or unknown workspace path' });

        const refFps = [];
        if (Array.isArray(b.refs)) {
          for (const rp of b.refs) {
            const rr = resolveWorkspacePath(rp);
            if (!rr || !fs.existsSync(rr.fp)) {
              return sendJson(res, 400, { error: 'reference image not found: ' + rp });
            }
            refFps.push(rr.fp);
          }
        }

        const model = typeof b.model === 'string' && b.model.trim() ? b.model.trim() : g.imageModel;
        const result = await geminiImage.generateImage({
          apiKey: g.apiKey, baseUrl: g.baseUrl, model, prompt, refPaths: refFps,
        });

        fs.mkdirSync(path.dirname(r.fp), { recursive: true });
        const tmp = r.fp + '.clawdoc-tmp-' + process.pid + '-' + Date.now();
        fs.writeFileSync(tmp, result.data);
        fs.renameSync(tmp, r.fp);
        try { scheduleAutoCommit(r.root.name, r.rel); } catch {}

        const stat = fs.statSync(r.fp);
        sendJson(res, 200, {
          ok: true, path: outPrefixed, bytes: stat.size, mimeType: result.mimeType,
          text: result.text || undefined,
        });
      } catch (err) {
        sendJson(res, 500, { error: err && err.message || String(err) });
      }
    });
  }

  // ---- git / github routes ----
  if (req.method === 'GET' && pathname === '/api/git/status') {
    return handleGitStatus(res, query);
  }
  if (req.method === 'POST' && pathname === '/api/git/init') {
    return readJsonBody(req, res, (b) => handleGitInit(res, b));
  }
  if (req.method === 'POST' && pathname === '/api/git/commit') {
    return readJsonBody(req, res, (b) => handleGitCommit(res, b));
  }
  if (req.method === 'POST' && pathname === '/api/git/push') {
    return readJsonBody(req, res, (b) => handleGitPush(res, b));
  }
  if (req.method === 'POST' && pathname === '/api/git/pull') {
    return readJsonBody(req, res, (b) => handleGitPull(res, b));
  }
  if (req.method === 'POST' && pathname === '/api/git/configure') {
    return readJsonBody(req, res, (b) => handleGitConfigure(res, b));
  }
  if (req.method === 'GET' && pathname === '/api/git/log') {
    return handleGitLog(res, query);
  }
  if (req.method === 'GET' && pathname === '/api/git/diff') {
    return handleGitDiff(res, query);
  }
  if (req.method === 'GET' && pathname === '/agent/sessions') {
    try { return sendJson(res, 200, { sessions: listAgentSessions(50) }); }
    catch (err) { return sendJson(res, 500, { error: String(err && err.message || err) }); }
  }
  if (req.method === 'GET' && pathname === '/agent/search') {
    // Full-text search across every stored transcript for a mounted workspace.
    // Called by the "Past conversations" modal as the user types.
    const q = String((query && query.q) || '');
    const limit = Math.max(1, Math.min(100, Number((query && query.limit) || 50)));
    try { return sendJson(res, 200, { query: q, sessions: searchAgentSessions(q, limit) }); }
    catch (err) { return sendJson(res, 500, { error: String(err && err.message || err) }); }
  }
  if (req.method === 'GET' && pathname === '/agent/session') {
    const fp = findSessionFile((query && query.id) || '');
    if (!fp) return sendJson(res, 404, { error: 'session not found' });
    const data = readSessionTranscript(fp);
    if (!data) return sendJson(res, 500, { error: 'could not read session' });
    return sendJson(res, 200, Object.assign({ id: query.id }, data));
  }
  if (req.method === 'GET' && pathname === '/api/github/me') {
    return handleGithubMe(res);
  }
  if (req.method === 'POST' && pathname === '/api/github/connect') {
    return readJsonBody(req, res, (b) => handleGithubConnect(res, b));
  }
  if (req.method === 'POST' && pathname === '/api/github/disconnect') {
    return handleGithubDisconnect(res);
  }
  if (req.method === 'POST' && pathname === '/api/github/device/start') {
    return handleGithubDeviceStart(res);
  }
  if (req.method === 'GET' && pathname === '/api/github/device/poll') {
    return handleGithubDevicePoll(res, query);
  }
  if (req.method === 'POST' && pathname === '/api/github/repo/create') {
    return readJsonBody(req, res, (b) => handleGithubCreateRepo(res, b));
  }

  if (req.method === 'GET' && pathname === '/api/pick-folder') {
    // macOS-only convenience — show a native folder picker via osascript.
    const child = spawn('osascript', ['-e', 'POSIX path of (choose folder)'], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    child.stdout.on('data', d => out += d.toString());
    child.stderr.on('data', d => err += d.toString());
    child.on('close', () => {
      const p = out.trim();
      sendText(res, 200,
        JSON.stringify(p ? { path: p } : { cancelled: true }),
        'application/json; charset=utf-8');
    });
    child.on('error', () => {
      sendText(res, 500, JSON.stringify({ error: 'osascript not available' }), 'application/json; charset=utf-8');
    });
    return;
  }

  sendText(res, 404, 'Not found');
});

// ---------- settings (workspaces) endpoint ----------
function handleSaveSettings(req, res) {
  let body = '';
  req.on('data', (c) => {
    body += c;
    if (body.length > 64 * 1024) req.destroy();
  });
  req.on('end', () => {
    let data;
    try { data = JSON.parse(body); } catch {
      return sendText(res, 400, '{"error":"bad json"}', 'application/json; charset=utf-8');
    }
    const incoming = Array.isArray(data.workspaces) ? data.workspaces : null;
    if (!incoming || !incoming.length) {
      return sendText(res, 400, '{"error":"need at least one workspace"}', 'application/json; charset=utf-8');
    }
    const seen = new Set();
    const resolved = [];
    for (const raw of incoming) {
      const s = String(raw || '').trim();
      if (!s) continue;
      const abs = path.resolve(s);
      if (seen.has(abs)) continue; // dedupe
      let stat;
      try { stat = fs.statSync(abs); } catch {
        return sendText(res, 400,
          JSON.stringify({ error: 'Not found: ' + abs }),
          'application/json; charset=utf-8');
      }
      if (!stat.isDirectory()) {
        return sendText(res, 400,
          JSON.stringify({ error: 'Not a directory: ' + abs }),
          'application/json; charset=utf-8');
      }
      seen.add(abs);
      resolved.push(abs);
    }
    if (!resolved.length) {
      return sendText(res, 400, '{"error":"no valid paths"}', 'application/json; charset=utf-8');
    }
    try {
      saveSettingsFile({ ...readSettings(), workspaces: resolved });
    } catch (err) {
      return sendText(res, 500,
        JSON.stringify({ error: 'Failed to write settings.json: ' + err.message }),
        'application/json; charset=utf-8');
    }
    // Hot-swap the in-memory workspace list.
    ROOTS = namedRoots(resolved);
    ROOT_BY_NAME = new Map(ROOTS.map(r => [r.name, r]));
    // Re-attach watchers to the new root set, and re-baseline the sweep —
    // the old scan describes workspaces we no longer serve.
    startWatchers();
    lastScan = null;
    refreshScanBaseline();
    sendText(res, 200,
      JSON.stringify({ ok: true, workspaces: ROOTS.map(r => ({ name: r.name, path: r.path })) }),
      'application/json; charset=utf-8');
  });
  req.on('error', () => {
    try { sendText(res, 500, '{"error":"request error"}', 'application/json'); } catch {}
  });
}

// ---------- save endpoint ----------
function handleSave(req, res, query) {
  const prefixed = (query && query.path) || '';
  if (!prefixed) return sendText(res, 400, '{"error":"missing path"}', 'application/json');
  const r = resolveWorkspacePath(prefixed);
  if (!r) return sendText(res, 403, '{"error":"forbidden or unknown workspace"}', 'application/json');
  const fp = r.fp;
  const ext = path.extname(fp).toLowerCase();
  // Saveable kinds: markdown (text), the binary round-trips — .csv (text) and
  // .xlsx (binary) from #24, and .docx (binary) from #27 — plus the plain-text
  // formats editable in the in-app code editor (must mirror TEXT_EXTS in
  // app.js). Everything else stays read-only. We never utf8-decode the body for
  // any kind: the raw request bytes are written through verbatim, which is
  // byte-exact for text too and lossless for binary office files.
  const TEXT_SAVEABLE = ['.txt', '.text', '.tsv', '.json', '.jsonc', '.yaml', '.yml',
    '.xml', '.toml', '.ini', '.cfg', '.conf', '.log', '.js', '.mjs', '.cjs', '.ts',
    '.tsx', '.jsx', '.css', '.scss', '.less', '.py', '.rb', '.go', '.rs', '.java',
    '.c', '.h', '.cpp', '.hpp', '.cc', '.cs', '.php', '.sh', '.bash', '.zsh', '.sql',
    '.r', '.lua', '.pl', '.swift', '.kt', '.dart', '.vue', '.svelte',
    '.html', '.htm'];  // HTML edits as source in the code editor
  const SAVEABLE = new Set(['.md', '.markdown', '.csv', '.xlsx', '.docx', ...TEXT_SAVEABLE]);
  if (!SAVEABLE.has(ext)) {
    return sendText(res, 400, '{"error":"this file type is read-only and cannot be saved"}', 'application/json');
  }

  const MAX = 25 * 1024 * 1024; // 25 MB cap (xlsx/docx binaries + large inlined HTML decks)
  const chunks = [];
  let size = 0;
  req.on('data', (chunk) => {
    size += chunk.length;
    if (size > MAX) {
      req.destroy();
      return;
    }
    chunks.push(chunk);
  });
  req.on('end', () => {
    if (size > MAX) {
      return sendText(res, 413, '{"error":"file too large"}', 'application/json');
    }
    const body = Buffer.concat(chunks);
    try {
      // Write atomically: temp file in the same dir + rename. Write the raw
      // Buffer (no encoding) so binary .xlsx bytes survive intact and text
      // bodies stay byte-exact.
      const tmp = fp + '.clawdoc-tmp-' + process.pid + '-' + Date.now();
      fs.writeFileSync(tmp, body);
      fs.renameSync(tmp, fp);
      const stat = fs.statSync(fp);
      sendText(res, 200,
        JSON.stringify({ ok: true, size: stat.size, mtime: stat.mtimeMs }),
        'application/json; charset=utf-8'
      );
      // Trigger debounced auto-commit (no-ops silently if not a git repo or
      // autoCommit is off).
      try { scheduleAutoCommit(r.root.name, r.rel); } catch {}
    } catch (err) {
      sendText(res, 500,
        JSON.stringify({ error: err.message }),
        'application/json; charset=utf-8'
      );
    }
  });
  req.on('error', () => {
    try { sendText(res, 500, '{"error":"request error"}', 'application/json'); } catch {}
  });
}

// ---------- delete / rename ----------
// Deletion goes through Finder's "move to Trash" on macOS so the user can
// Cmd+Z it back — much safer than fs.rm for documents the user cares about.
// Falls back to fs.rm on other platforms or if osascript is unavailable.
//
// Rename is a same-directory operation: the new name can't escape its parent
// folder. Cross-folder moves aren't supported here (do those by drag-and-drop
// in Finder, or in a future revision).
//
// We don't broadcast SSE manually — chokidar will see the change and the
// existing debounced reindex pipeline will push `index-changed` to clients.

function isWorkspaceRoot(resolved) {
  // resolved is { fp, root, rel }. Empty rel means the user targeted the root
  // itself; don't let them blow away an entire workspace via the context menu.
  return !resolved.rel || resolved.rel === '.';
}

// Move a path into the user's Trash by renaming. Doesn't need any special
// macOS permissions (unlike the osascript→Finder route, which requires
// Automation access). Drawback: Finder won't show a "Put Back" option since
// the move bypasses Finder's bookkeeping — the file is still recoverable by
// the user dragging it out of Trash manually.
function moveToUserTrash(absPath) {
  const home = process.env.HOME || '';
  const trashDir = process.platform === 'darwin'
    ? path.join(home, '.Trash')
    : path.join(home, '.local', 'share', 'Trash', 'files'); // XDG; best-effort on Linux
  if (!home || !fs.existsSync(trashDir)) {
    return { ok: false, error: 'trash directory not found at ' + trashDir };
  }
  const base = path.basename(absPath);
  let dest = path.join(trashDir, base);
  // Avoid clobbering an existing entry in Trash with the same name.
  if (fs.existsSync(dest)) {
    const ts = new Date().toISOString().replace(/[:.]/g, '-').replace('T', ' ').slice(0, 19);
    const ext = path.extname(base);
    const stem = ext ? base.slice(0, -ext.length) : base;
    dest = path.join(trashDir, `${stem} ${ts}${ext}`);
  }
  try {
    fs.renameSync(absPath, dest);
    return { ok: true, dest };
  } catch (err) {
    if (err.code !== 'EXDEV') return { ok: false, error: err.message };
    // Cross-volume (e.g. external drive → home Trash) — fall back to
    // copy + delete so the move still appears atomic to the caller.
    try {
      const isDir = fs.statSync(absPath).isDirectory();
      if (isDir) fs.cpSync(absPath, dest, { recursive: true, force: false });
      else fs.copyFileSync(absPath, dest);
      if (isDir) fs.rmSync(absPath, { recursive: true, force: false });
      else fs.unlinkSync(absPath);
      return { ok: true, dest };
    } catch (e2) {
      return { ok: false, error: e2.message };
    }
  }
}

async function handleDelete(res, body) {
  const prefixed = String((body && body.path) || '');
  if (!prefixed) return sendJson(res, 400, { error: 'missing path' });
  const r = resolveWorkspacePath(prefixed);
  if (!r) return sendJson(res, 403, { error: 'forbidden or unknown workspace' });
  if (isWorkspaceRoot(r)) return sendJson(res, 400, { error: 'cannot delete a workspace root' });
  let stat;
  try { stat = fs.statSync(r.fp); } catch { return sendJson(res, 404, { error: 'not found' }); }
  const kind = stat.isDirectory() ? 'folder' : 'file';

  // Reconcile the panes promptly instead of waiting on chokidar (#46).
  const nudgeReindex = () => { pendingChangedPaths.add(prefixed); scheduleReindex(); };

  const t = moveToUserTrash(r.fp);
  if (t.ok) { nudgeReindex(); return sendJson(res, 200, { ok: true, trashed: true, kind, dest: t.dest }); }

  // Fall back to permanent delete only if the caller explicitly opted in.
  if (!body.force) return sendJson(res, 500, { error: 'move to Trash failed: ' + t.error });
  try {
    if (kind === 'folder') fs.rmSync(r.fp, { recursive: true, force: false });
    else fs.unlinkSync(r.fp);
    nudgeReindex();
    return sendJson(res, 200, { ok: true, trashed: false, kind });
  } catch (err) {
    return sendJson(res, 500, { error: err.message });
  }
}

function validateRenameName(name) {
  if (!name || typeof name !== 'string') return 'name required';
  const trimmed = name.trim();
  if (!trimmed) return 'name required';
  if (trimmed.includes('/') || trimmed.includes('\\')) return 'name cannot contain a slash';
  if (trimmed === '.' || trimmed === '..') return 'invalid name';
  if (trimmed.length > 255) return 'name too long';
  return null;
}

async function handleRename(res, body) {
  const prefixed = String((body && body.path) || '');
  const newName = String((body && body.newName) || '').trim();
  if (!prefixed) return sendJson(res, 400, { error: 'missing path' });
  const validation = validateRenameName(newName);
  if (validation) return sendJson(res, 400, { error: validation });

  const r = resolveWorkspacePath(prefixed);
  if (!r) return sendJson(res, 403, { error: 'forbidden or unknown workspace' });
  if (isWorkspaceRoot(r)) return sendJson(res, 400, { error: 'cannot rename a workspace root' });
  try { fs.statSync(r.fp); } catch { return sendJson(res, 404, { error: 'not found' }); }

  const parentDir = path.dirname(r.fp);
  const destFp = path.join(parentDir, newName);
  // Defense in depth: the joined path must still live inside the workspace.
  if (!safeInside(r.root.path, destFp)) return sendJson(res, 400, { error: 'destination escapes workspace' });
  if (destFp === r.fp) return sendJson(res, 200, { ok: true, unchanged: true });
  if (fs.existsSync(destFp)) return sendJson(res, 409, { error: 'a file or folder with that name already exists' });

  try {
    fs.renameSync(r.fp, destFp);
    const newRel = path.relative(r.root.path, destFp).split(path.sep).join('/');
    return sendJson(res, 200, {
      ok: true,
      oldPath: prefixed,
      newPath: r.root.name + '/' + newRel,
    });
  } catch (err) {
    return sendJson(res, 500, { error: err.message });
  }
}

// ---------- move (drag-drop within a workspace) ----------
// Moves a file or folder into a destination folder, both expressed as
// workspace-prefixed paths. Same workspace only — cross-workspace moves are
// rejected because the two roots may be different git repos or volumes and
// the user almost never wants the implicit history rewrite that comes with
// crossing them.

async function handleMove(res, body) {
  const srcPrefixed = String((body && body.srcPath) || '');
  const destPrefixed = String((body && body.destFolder) || '');
  if (!srcPrefixed) return sendJson(res, 400, { error: 'missing srcPath' });
  // Empty destPrefixed is allowed — it means "the root of the source's
  // workspace" (i.e. drag a file to the workspace top level).

  const src = resolveWorkspacePath(srcPrefixed);
  if (!src) return sendJson(res, 403, { error: 'forbidden or unknown source workspace' });
  if (isWorkspaceRoot(src)) return sendJson(res, 400, { error: 'cannot move a workspace root' });

  let dest;
  if (destPrefixed) {
    dest = resolveWorkspacePath(destPrefixed);
    if (!dest) return sendJson(res, 403, { error: 'forbidden or unknown destination workspace' });
  } else {
    // Drop on a pane's blank area: assume same workspace, dest = root.
    dest = { fp: src.root.path, root: src.root, rel: '' };
  }

  let srcStat, destStat;
  try { srcStat = fs.statSync(src.fp); } catch { return sendJson(res, 404, { error: 'source not found' }); }
  try { destStat = fs.statSync(dest.fp); } catch { return sendJson(res, 404, { error: 'destination folder not found' }); }
  if (!destStat.isDirectory()) return sendJson(res, 400, { error: 'destination is not a folder' });

  // No-op: dragging onto its own parent.
  if (path.dirname(src.fp) === dest.fp) {
    return sendJson(res, 200, { ok: true, unchanged: true });
  }
  // Don't move a folder into itself or into one of its own descendants
  // (would orphan the tree).
  if (srcStat.isDirectory()) {
    const relInsideSrc = path.relative(src.fp, dest.fp);
    if (relInsideSrc === '' || (!relInsideSrc.startsWith('..') && !path.isAbsolute(relInsideSrc))) {
      return sendJson(res, 400, { error: 'cannot move a folder into itself' });
    }
  }

  const finalFp = path.join(dest.fp, path.basename(src.fp));
  // Defense in depth: the result must still live inside the destination
  // workspace (cross-workspace moves are allowed; cross-workspace *escapes*
  // via "../" parts are not).
  if (!safeInside(dest.root.path, finalFp)) {
    return sendJson(res, 400, { error: 'destination escapes workspace' });
  }
  if (fs.existsSync(finalFp)) {
    return sendJson(res, 409, { error: 'a file or folder with that name already exists at the destination' });
  }

  try {
    fs.renameSync(src.fp, finalFp);
  } catch (err) {
    if (err.code !== 'EXDEV') return sendJson(res, 500, { error: err.message });
    // Cross-volume — copy then delete.
    try {
      if (srcStat.isDirectory()) fs.cpSync(src.fp, finalFp, { recursive: true, force: false });
      else fs.copyFileSync(src.fp, finalFp);
      if (srcStat.isDirectory()) fs.rmSync(src.fp, { recursive: true, force: false });
      else fs.unlinkSync(src.fp);
    } catch (e2) {
      return sendJson(res, 500, { error: e2.message });
    }
  }

  const newRel = path.relative(dest.root.path, finalFp).split(path.sep).join('/');
  const newPath = dest.root.name + (newRel ? '/' + newRel : '');
  // Trigger the reindex explicitly rather than waiting on chokidar so the panes
  // reconcile promptly (and even if the FS event is missed) (#46).
  pendingChangedPaths.add(srcPrefixed);
  pendingChangedPaths.add(newPath);
  scheduleReindex();
  return sendJson(res, 200, {
    ok: true,
    oldPath: srcPrefixed,
    newPath,
    kind: srcStat.isDirectory() ? 'folder' : 'file',
  });
}

// ---------- copy (clipboard paste) ----------
// Same shape as /api/move but copies instead of renaming. On name collision
// at the destination, auto-renames with the Finder convention:
//   foo.md → foo copy.md → foo copy 2.md → …

function nextCopyName(destDir, name) {
  const ext = path.extname(name);
  const stem = ext ? name.slice(0, -ext.length) : name;
  // First try "stem copy.ext", then "stem copy 2.ext", "stem copy 3.ext", …
  const baseCopy = stem + ' copy' + ext;
  if (!fs.existsSync(path.join(destDir, baseCopy))) return baseCopy;
  for (let n = 2; n < 1000; n++) {
    const candidate = stem + ' copy ' + n + ext;
    if (!fs.existsSync(path.join(destDir, candidate))) return candidate;
  }
  // Last-resort timestamp suffix — should never realistically hit this.
  return stem + ' copy ' + Date.now() + ext;
}

async function handleCopy(res, body) {
  const srcPrefixed = String((body && body.srcPath) || '');
  const destPrefixed = String((body && body.destFolder) || '');
  if (!srcPrefixed) return sendJson(res, 400, { error: 'missing srcPath' });

  const src = resolveWorkspacePath(srcPrefixed);
  if (!src) return sendJson(res, 403, { error: 'forbidden or unknown source workspace' });
  if (isWorkspaceRoot(src)) return sendJson(res, 400, { error: 'cannot copy a workspace root' });

  let dest;
  if (destPrefixed) {
    dest = resolveWorkspacePath(destPrefixed);
    if (!dest) return sendJson(res, 403, { error: 'forbidden or unknown destination workspace' });
  } else {
    dest = { fp: src.root.path, root: src.root, rel: '' };
  }

  let srcStat, destStat;
  try { srcStat = fs.statSync(src.fp); } catch { return sendJson(res, 404, { error: 'source not found' }); }
  try { destStat = fs.statSync(dest.fp); } catch { return sendJson(res, 404, { error: 'destination folder not found' }); }
  if (!destStat.isDirectory()) return sendJson(res, 400, { error: 'destination is not a folder' });

  // Don't recursively copy a folder into itself or one of its descendants —
  // would infinitely nest until we ran out of name budget.
  if (srcStat.isDirectory()) {
    const relInsideSrc = path.relative(src.fp, dest.fp);
    if (relInsideSrc === '' || (!relInsideSrc.startsWith('..') && !path.isAbsolute(relInsideSrc))) {
      return sendJson(res, 400, { error: 'cannot copy a folder into itself' });
    }
  }

  const origName = path.basename(src.fp);
  // Auto-rename on conflict. Pasting "foo.md" into a folder that already has
  // it produces "foo copy.md", matching Finder.
  const destName = fs.existsSync(path.join(dest.fp, origName))
    ? nextCopyName(dest.fp, origName)
    : origName;
  const finalFp = path.join(dest.fp, destName);
  if (!safeInside(dest.root.path, finalFp)) {
    return sendJson(res, 400, { error: 'destination escapes workspace' });
  }

  try {
    if (srcStat.isDirectory()) {
      fs.cpSync(src.fp, finalFp, { recursive: true, force: false, errorOnExist: true });
    } else {
      fs.copyFileSync(src.fp, finalFp, fs.constants.COPYFILE_EXCL);
    }
  } catch (err) {
    return sendJson(res, 500, { error: err.message });
  }

  const newRel = path.relative(dest.root.path, finalFp).split(path.sep).join('/');
  return sendJson(res, 200, {
    ok: true,
    srcPath: srcPrefixed,
    newPath: dest.root.name + (newRel ? '/' + newRel : ''),
    kind: srcStat.isDirectory() ? 'folder' : 'file',
    renamed: destName !== origName,
  });
}

// ---------- create folder / create markdown file ----------
// Both endpoints take {parent, name} where parent is a workspace-prefixed
// folder path (e.g. "Business/Misc") — the workspace name alone is allowed
// for creating at the workspace root. Name validation matches rename.

async function handleMkdir(res, body) {
  const parentPrefixed = String((body && body.parent) || '');
  const name = String((body && body.name) || '').trim();
  if (!parentPrefixed) return sendJson(res, 400, { error: 'missing parent' });
  const v = validateRenameName(name);
  if (v) return sendJson(res, 400, { error: v });

  const r = resolveWorkspacePath(parentPrefixed);
  if (!r) return sendJson(res, 403, { error: 'forbidden or unknown workspace' });
  let stat;
  try { stat = fs.statSync(r.fp); } catch { return sendJson(res, 404, { error: 'parent not found' }); }
  if (!stat.isDirectory()) return sendJson(res, 400, { error: 'parent is not a folder' });

  const destFp = path.join(r.fp, name);
  if (!safeInside(r.root.path, destFp)) return sendJson(res, 400, { error: 'destination escapes workspace' });
  if (fs.existsSync(destFp)) return sendJson(res, 409, { error: 'a file or folder with that name already exists' });

  try {
    fs.mkdirSync(destFp);
    const rel = path.relative(r.root.path, destFp).split(path.sep).join('/');
    const prefixed = r.root.name + '/' + rel;
    // Don't rely on chokidar's `addDir` here. It can be missed for a freshly
    // created empty directory on some platforms/filesystems, leaving the new
    // folder out of index.json so it never appears — not even after a reload
    // (#44). Trigger the reindex explicitly so an empty folder is persisted.
    pendingChangedPaths.add(prefixed);
    scheduleReindex();
    return sendJson(res, 200, { ok: true, path: prefixed });
  } catch (err) {
    return sendJson(res, 500, { error: err.message });
  }
}

// ---------- empty office-file templates ----------
// OOXML files (.xlsx/.docx) are just ZIPs of XML parts, so we hand-build a valid
// empty workbook/document without pulling in a dependency. Entries are STORED
// (uncompressed) — simplest to emit and SheetJS / SuperDoc open them cleanly.
const CRC32_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c;
  }
  return t;
})();
function crc32(buf) {
  let c = -1;
  for (let i = 0; i < buf.length; i++) c = (c >>> 8) ^ CRC32_TABLE[(c ^ buf[i]) & 0xFF];
  return (c ^ -1) >>> 0;
}
function buildZip(entries) {
  const parts = [];
  const central = [];
  let offset = 0;
  for (const e of entries) {
    const nameBuf = Buffer.from(e.name, 'utf8');
    const data = Buffer.isBuffer(e.data) ? e.data : Buffer.from(e.data, 'utf8');
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);      // local file header signature
    local.writeUInt16LE(20, 4);              // version needed
    local.writeUInt16LE(0, 8);               // method: stored
    local.writeUInt16LE(0x21, 12);           // mod date (1980-01-01)
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);    // compressed size
    local.writeUInt32LE(data.length, 22);    // uncompressed size
    local.writeUInt16LE(nameBuf.length, 26);
    parts.push(local, nameBuf, data);

    const cen = Buffer.alloc(46);
    cen.writeUInt32LE(0x02014b50, 0);        // central directory signature
    cen.writeUInt16LE(20, 4);                // version made by
    cen.writeUInt16LE(20, 6);                // version needed
    cen.writeUInt16LE(0, 10);                // method: stored
    cen.writeUInt16LE(0x21, 14);             // mod date
    cen.writeUInt32LE(crc, 16);
    cen.writeUInt32LE(data.length, 20);
    cen.writeUInt32LE(data.length, 24);
    cen.writeUInt16LE(nameBuf.length, 28);
    cen.writeUInt32LE(offset, 42);           // local header offset
    central.push(cen, nameBuf);

    offset += local.length + nameBuf.length + data.length;
  }
  const centralBuf = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);          // end of central directory signature
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralBuf.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, centralBuf, end]);
}
const XML_DECL = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
function emptyXlsx() {
  return buildZip([
    { name: '[Content_Types].xml', data: XML_DECL +
      '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
      '<Default Extension="xml" ContentType="application/xml"/>' +
      '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
      '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>' +
      '</Types>' },
    { name: '_rels/.rels', data: XML_DECL +
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>' +
      '</Relationships>' },
    { name: 'xl/workbook.xml', data: XML_DECL +
      '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
      '<sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets></workbook>' },
    { name: 'xl/_rels/workbook.xml.rels', data: XML_DECL +
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>' +
      '</Relationships>' },
    { name: 'xl/worksheets/sheet1.xml', data: XML_DECL +
      '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData/></worksheet>' },
  ]);
}
function emptyDocx() {
  return buildZip([
    { name: '[Content_Types].xml', data: XML_DECL +
      '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
      '<Default Extension="xml" ContentType="application/xml"/>' +
      '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
      '</Types>' },
    { name: '_rels/.rels', data: XML_DECL +
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>' +
      '</Relationships>' },
    { name: 'word/document.xml', data: XML_DECL +
      '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
      '<w:body><w:p/><w:sectPr/></w:body></w:document>' },
  ]);
}

async function handleTouch(res, body) {
  const parentPrefixed = String((body && body.parent) || '');
  let name = String((body && body.name) || '').trim();
  const kind = String((body && body.kind) || 'md').toLowerCase();
  if (!parentPrefixed) return sendJson(res, 400, { error: 'missing parent' });
  if (!name) return sendJson(res, 400, { error: 'name required' });

  // Resolve the target extension + initial bytes from the requested kind.
  let payload, encoding;
  if (kind === 'xlsx') {
    if (!/\.xlsx$/i.test(name)) name = name + '.xlsx';
    payload = emptyXlsx(); encoding = null;
  } else if (kind === 'docx') {
    if (!/\.docx$/i.test(name)) name = name + '.docx';
    payload = emptyDocx(); encoding = null;
  } else {
    // Markdown (default). Auto-append .md if no markdown extension supplied.
    if (!/\.(md|markdown)$/i.test(name)) name = name + '.md';
    // Start blank — seeding a "# Title" heading duplicated the title in the
    // viewer, which already derives its own title header from the filename (#55).
    payload = (body && typeof body.content === 'string') ? body.content : '';
    encoding = 'utf8';
  }
  const v = validateRenameName(name);
  if (v) return sendJson(res, 400, { error: v });

  const r = resolveWorkspacePath(parentPrefixed);
  if (!r) return sendJson(res, 403, { error: 'forbidden or unknown workspace' });
  let stat;
  try { stat = fs.statSync(r.fp); } catch { return sendJson(res, 404, { error: 'parent not found' }); }
  if (!stat.isDirectory()) return sendJson(res, 400, { error: 'parent is not a folder' });

  const destFp = path.join(r.fp, name);
  if (!safeInside(r.root.path, destFp)) return sendJson(res, 400, { error: 'destination escapes workspace' });
  if (fs.existsSync(destFp)) return sendJson(res, 409, { error: 'a file with that name already exists' });

  try {
    // Atomic create: write to .clawdoc-tmp-* then rename. Matches the editor's
    // save path so chokidar's ignore filter still catches the temp.
    const tmp = destFp + '.clawdoc-tmp-' + process.pid + '-' + Date.now();
    fs.writeFileSync(tmp, payload, encoding ? { encoding, flag: 'wx' } : { flag: 'wx' });
    fs.renameSync(tmp, destFp);
    const rel = path.relative(r.root.path, destFp).split(path.sep).join('/');
    return sendJson(res, 200, { ok: true, path: r.root.name + '/' + rel });
  } catch (err) {
    return sendJson(res, 500, { error: err.message });
  }
}

// ---------- live reindex (chokidar → SSE) ----------
// One watcher per workspace root. Filesystem events get debounced and
// coalesced into a single full reindex; on success we broadcast an
// `index-changed` SSE event with the set of paths that triggered it so the
// client can decide what to refresh (tree always; current doc if affected).
//
// Atomic-write-then-rename (the pattern editors and Claude both use) is
// handled by the simple act of "any event triggers a full reindex" — chokidar
// surfaces it as some combination of add/change/unlink and we don't need to
// disambiguate. The 250ms debounce absorbs the burst.

const REINDEX_DEBOUNCE_MS = 250;
const SSE_HEARTBEAT_MS = 25_000;

const sseClients = new Set();
const pendingChangedPaths = new Set(); // workspace-prefixed paths
let reindexTimer = null;
let reindexInFlight = false;
let reindexQueued = false; // a change arrived while we were reindexing
let watchers = [];

function broadcastEvent(event, data) {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of sseClients) {
    try { res.write(payload); } catch {}
  }
}

function handleEventsStream(req, res) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    'Connection': 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.write(': connected\n\n');
  sseClients.add(res);

  const heartbeat = setInterval(() => {
    try { res.write(': ping\n\n'); } catch {}
  }, SSE_HEARTBEAT_MS);

  const cleanup = () => {
    clearInterval(heartbeat);
    sseClients.delete(res);
  };
  req.on('close', cleanup);
  res.on('close', cleanup);
}

// Skip events for files ClawDoc itself touches, dotfiles/build artifacts that
// can never be in the index, and the indexer's own output. Mirrors the spirit
// of .clawdocignore without re-parsing it (chokidar's `ignored` runs per event,
// so this stays hot).
function shouldIgnoreEvent(absPath) {
  const base = path.basename(absPath);
  if (!base) return false;
  // Self-loops: index.json is rewritten on every reindex; the temp file from
  // our atomic save would otherwise fire a noisy add+unlink burst.
  if (base === 'index.json' || base === 'search.json' || base === 'settings.json') return true;
  if (base.startsWith('.') && base !== '.') return true;     // dotfiles
  if (base.includes('.clawdoc-tmp-')) return true;             // our own atomic-write tmp
  if (base === 'node_modules' || base === '.git') return true;
  if (base === '__pycache__' || base.endsWith('.pyc')) return true;
  return false;
}

// Workspace-prefixed path the client uses as a key in docsByPath.
function workspacePrefixedPath(rootName, rootPath, absPath) {
  const rel = path.relative(rootPath, absPath);
  if (!rel || rel.startsWith('..')) return null;
  return rootName + (rel ? '/' + rel.split(path.sep).join('/') : '');
}

function scheduleReindex() {
  if (reindexInFlight) { reindexQueued = true; return; }
  if (reindexTimer) clearTimeout(reindexTimer);
  reindexTimer = setTimeout(runReindex, REINDEX_DEBOUNCE_MS);
}

function runReindex() {
  reindexTimer = null;
  reindexInFlight = true;
  const paths = Array.from(pendingChangedPaths);
  pendingChangedPaths.clear();

  const args = [path.join(SCRIPT_DIR, 'index.js')];
  for (const r of ROOTS) { args.push('-p', r.path); }
  // Re-baseline the sweep from here, not from when the child finishes: an
  // entry created during the child's walk then stays in the next diff, so a
  // redundant reindex is possible but a missed one isn't.
  refreshScanBaseline();
  const child = spawn(process.execPath, args, {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
  });
  let errBuf = '';
  child.stderr.on('data', d => { errBuf += d.toString(); });
  // A failed spawn emits 'error'; without a listener that throws and takes the
  // server down, which would silently end all live updates.
  child.on('error', (err) => {
    errBuf += (err && err.message) || String(err);
  });
  child.on('close', (code) => {
    reindexInFlight = false;
    if (code === 0) {
      broadcastEvent('index-changed', { paths });
    } else {
      broadcastEvent('index-error', { code, stderr: errBuf.slice(0, 2000) });
    }
    if (reindexQueued) {
      reindexQueued = false;
      scheduleReindex();
    }
  });
}

// ---------- watcher safety net ----------
// chokidar only reports what the OS tells it, and some filesystems tell it
// nothing: Google Drive / Dropbox virtual mounts, network shares, and files
// landing via a sync daemon. On those, a folder or document added "from the
// filesystem" never reaches the tree. So we also poll — a readdir-only scan of
// the workspaces, diffed against the state as of the last reindex. Set
// CLAWDOC_SWEEP_MS=0 to turn it off.
const SWEEP_MS = Number(process.env.CLAWDOC_SWEEP_MS ?? 10_000);
const SWEEP_MAX_MS = 120_000;
let lastScan = null;       // Set of entries as of the last reindex
let scanBusy = false;      // one scan at a time, whoever asked for it
let lastScanMs = 0;        // how long the last scan took, for backoff
let baselinePending = false;
let sweepTimer = null;

// Record the current workspace state as "indexed". Anything that shows up
// afterwards is what the sweep reports.
async function refreshScanBaseline() {
  // A scan is already running for the sweep; redo the baseline once it's done,
  // otherwise it would keep describing the workspace before this reindex.
  if (scanBusy) { baselinePending = true; return; }
  scanBusy = true;
  const t0 = Date.now();
  try { lastScan = await scanWorkspaces(ROOTS); }
  catch (err) { console.error('clawdoc sweep scan failed:', err && err.message || err); }
  finally {
    lastScanMs = Date.now() - t0;
    scanBusy = false;
  }
  if (baselinePending) { baselinePending = false; await refreshScanBaseline(); }
}

async function runSweep() {
  // A reindex already on its way will pick up everything anyway.
  if (scanBusy || reindexInFlight || reindexTimer) return;
  if (!lastScan) return refreshScanBaseline();
  scanBusy = true;
  const t0 = Date.now();
  let scan = null;
  try { scan = await scanWorkspaces(ROOTS); }
  catch (err) { console.error('clawdoc sweep scan failed:', err && err.message || err); }
  finally {
    lastScanMs = Date.now() - t0;
    scanBusy = false;
  }
  if (!scan) return;
  const changed = diffScans(lastScan, scan);
  lastScan = scan;
  if (!changed.length) return;
  console.log(`clawdoc: sweep found ${changed.length} change${changed.length === 1 ? '' : 's'} the watcher missed — reindexing`);
  for (const p of changed) pendingChangedPaths.add(p);
  scheduleReindex();
}

// Self-rescheduling so a slow scan (a large or remote workspace) can't stack
// up: the next tick is scheduled once the previous one finishes, and backs off
// to 10x the scan's own cost so the sweep stays a background concern.
function startSweeper() {
  if (sweepTimer) { clearTimeout(sweepTimer); sweepTimer = null; }
  if (!(SWEEP_MS > 0)) return;
  const tick = async () => {
    sweepTimer = null;
    try { await runSweep(); }
    catch (err) { console.error('clawdoc sweep error:', err && err.message || err); }
    const delay = Math.min(SWEEP_MAX_MS, Math.max(SWEEP_MS, lastScanMs * 10));
    sweepTimer = setTimeout(tick, delay);
    if (sweepTimer.unref) sweepTimer.unref();
  };
  sweepTimer = setTimeout(tick, SWEEP_MS);
  if (sweepTimer.unref) sweepTimer.unref();
}

function startWatchers() {
  for (const w of watchers) { try { w.close(); } catch {} }
  watchers = [];

  for (const root of ROOTS) {
    const watcher = chokidar.watch(root.path, {
      ignored: (p) => shouldIgnoreEvent(p),
      ignoreInitial: true,
      persistent: true,
      followSymlinks: false,
      // Wait for the file size to stop changing before firing — catches editors
      // that do progressive writes. Atomic rename appears as a new file at full
      // size, so this doesn't delay it.
      awaitWriteFinish: { stabilityThreshold: 200, pollInterval: 50 },
      // Avoid the ENOSPC trap on tight inotify limits (Linux-only concern, but
      // harmless on macOS where FSEvents is used).
      usePolling: false,
    });

    const onEvent = (absPath) => {
      const p = workspacePrefixedPath(root.name, root.path, absPath);
      if (p) pendingChangedPaths.add(p);
      scheduleReindex();
      // Also nudge auto-commit for filesystem edits made outside ClawDoc
      // (Claude writes, an external editor, etc).
      const rel = path.relative(root.path, absPath).split(path.sep).join('/');
      if (rel && !rel.startsWith('..')) {
        try { scheduleAutoCommit(root.name, rel); } catch {}
      }
    };
    watcher.on('add',       onEvent);
    watcher.on('change',    onEvent);
    watcher.on('unlink',    onEvent);
    watcher.on('addDir',    onEvent);
    watcher.on('unlinkDir', onEvent);
    watcher.on('error', (err) => {
      // Don't crash — log and keep going. A single watcher dying shouldn't
      // take down the server.
      console.error(`clawdoc watcher error (${root.name}):`, err && err.message || err);
    });

    watchers.push(watcher);
  }
}

// ---------- Claude Code embedded terminal ----------
// A WebSocket on /terminal binds a real pseudo-terminal to `claude`, so the
// browser-side xterm.js renders the actual TUI byte-for-byte (signals, alt
// screen buffer, colors, slash commands). Read/write capabilities and auth
// match whatever the user has in their normal shell — we just relay bytes.
//
// Wire protocol (text frames, JSON):
//   client → server: {t:'in', d:string}                 keyboard input
//                    {t:'resize', cols:number, rows:number}
//   server → client: {t:'out', d:string}                pty stdout
//                    {t:'exit', code:number|null, signal:string|null}
//                    {t:'error', message:string}
function findClaudeBinary() {
  // GUI launches (Spotlight, .app) get a stripped PATH that misses /opt/homebrew
  // and ~/.local/bin, so try absolute paths to common install locations first.
  // Fall back to bare 'claude' last — useful only when the parent's PATH is
  // already rich (dev mode from a terminal).
  const candidates = [];
  for (const p of [
    '/opt/homebrew/bin/claude',
    '/usr/local/bin/claude',
    path.join(process.env.HOME || '', '.local/bin/claude'),
    path.join(process.env.HOME || '', '.claude/local/claude'),
  ]) {
    try { if (fs.existsSync(p)) candidates.push(p); } catch {}
  }
  candidates.push('claude');
  return candidates;
}

function pickTerminalCwd(query) {
  // An explicit cwd (used when resuming a restored conversation whose root may
  // differ from the current selection) wins, but only if it's inside a mounted
  // root — never let the client spawn a process outside the workspaces.
  const cwdParam = (query && query.cwd) || '';
  if (cwdParam) {
    const c = path.resolve(cwdParam);
    if (ROOTS.some(r => c === r.path || c.startsWith(r.path + path.sep))) return c;
  }
  const docPath = (query && query.docPath) || '';
  const folderPath = (query && query.folderPath) || '';
  if (docPath) {
    const r = resolveWorkspacePath(docPath);
    if (r) return r.root.path;
  }
  if (folderPath) {
    const r = resolveWorkspacePath(folderPath);
    if (r) return r.root.path;
  }
  return ROOTS[0].path;
}

// Hosts the browser may use in its Host header. The server binds to loopback,
// so every connection already comes from this machine; this check is what stops
// DNS rebinding (a remote page pointing its own domain at 127.0.0.1 and then
// opening /agent, which would hand it a Claude session). Loopback literals and
// this machine's own hostname are allowed; anything else — an /etc/hosts alias
// like http://clawdoc:7878, a .local name, a reverse proxy — must be listed in
// CLAWDOC_ALLOWED_HOSTS (comma-separated, or "*" to allow any host).
// Names the hosts file maps to loopback (e.g. `127.0.0.1  clawdoc`). Trusted
// because only someone with local root can add them — unlike DNS, where an
// attacker controls what their own domain resolves to.
function loopbackHostsFileNames() {
  const file = process.platform === 'win32'
    ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'drivers', 'etc', 'hosts')
    : '/etc/hosts';
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch { return []; }
  const names = [];
  for (const line of text.split(/\r?\n/)) {
    const [addr, ...rest] = line.replace(/#.*$/, '').trim().split(/\s+/);
    if (!isLoopbackAddress(addr)) continue;
    for (const n of rest) if (n) names.push(n.toLowerCase());
  }
  return names;
}

const ALLOWED_HOSTS = (() => {
  const set = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);
  const hn = os.hostname();
  if (hn) {
    set.add(hn.toLowerCase());
    set.add(hn.toLowerCase().replace(/\..*$/, ''));
  }
  for (const h of loopbackHostsFileNames()) set.add(h);
  for (const h of (process.env.CLAWDOC_ALLOWED_HOSTS || '').split(',')) {
    const t = h.trim().toLowerCase();
    if (t) set.add(t);
  }
  return set;
})();
const ALLOW_ANY_HOST = ALLOWED_HOSTS.has('*');

function isLoopbackAddress(addr) {
  if (!addr) return false;
  const a = addr.replace(/^::ffff:/, '');
  return a === '::1' || a === '127.0.0.1' || a.startsWith('127.');
}

// Accepts the request's Host header (port stripped, so any port is fine).
function isAllowedHost(req) {
  const host = req.headers.host || '';
  // Strip the port, keeping bracketed IPv6 literals intact.
  const name = host.startsWith('[')
    ? host.slice(0, host.indexOf(']') + 1).toLowerCase()
    : host.split(':')[0].toLowerCase();
  if (!name) return false;
  if (ALLOW_ANY_HOST) return true;
  return ALLOWED_HOSTS.has(name);
}

const wss = new WebSocketServer({ noServer: true });

server.on('upgrade', (req, socket, head) => {
  let pathname;
  let query;
  try {
    const u = url.parse(req.url, true);
    pathname = u.pathname;
    query = u.query;
  } catch {
    socket.destroy();
    return;
  }
  if (pathname !== '/terminal' && pathname !== '/agent') {
    socket.destroy();
    return;
  }
  // Loopback-only, and only for hostnames we trust — see ALLOWED_HOSTS. A
  // silent destroy here used to look like "Claude just doesn't respond", so
  // say why on the server log and in the 403 the browser can surface.
  if (!isLoopbackAddress(req.socket && req.socket.remoteAddress) || !isAllowedHost(req)) {
    console.log(`clawdoc: refused ${pathname} from host "${req.headers.host || '?'}"`
      + ` — add it to CLAWDOC_ALLOWED_HOSTS to allow it`);
    socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return;
  }
  wss.handleUpgrade(req, socket, head, (ws) => {
    if (pathname === '/agent') attachAgent(ws, query);
    else attachTerminal(ws, query);
  });
});

async function attachTerminal(ws, query) {
  const cwd = pickTerminalCwd(query);
  const cols = Math.max(20, Math.min(500, parseInt((query && query.cols) || '100', 10) || 100));
  const rows = Math.max(5,  Math.min(200, parseInt((query && query.rows) || '32',  10) || 32));

  const send = (obj) => {
    if (ws.readyState === 1) ws.send(JSON.stringify(obj));
  };

  // pty.spawn returns "success" even when the target binary can't be exec'd —
  // node-pty forks a helper that does the actual exec, so PATH-lookup failures
  // surface as the child exiting almost immediately with no output. Probe each
  // candidate by buffering its first ~120ms of activity; if the helper exits
  // with non-zero before writing anything, treat it as exec failure and try
  // the next candidate. Otherwise commit: replay the buffered bytes to the
  // client and switch to direct forwarding.
  let term;
  let lastErr;
  let chosenBin;
  let bufferedOut = '';
  const candidates = findClaudeBinary();
  for (const bin of candidates) {
    let trial;
    try {
      trial = pty.spawn(bin, [], {
        name: 'xterm-256color',
        cols, rows,
        cwd,
        env: terminalEnv({ TERM: 'xterm-256color', COLORTERM: 'truecolor' }),
      });
    } catch (err) {
      lastErr = err;
      continue;
    }
    const decided = await new Promise((resolve) => {
      let buf = '';
      let exited = null;
      const dataSub = trial.onData((d) => {
        buf += d;
        // First real data → this is a working process; commit immediately.
        resolve({ ok: true, buf, exited: null });
      });
      const exitSub = trial.onExit((e) => {
        exited = e;
        // Exit with no output → likely exec failure. Exit with output is fine
        // (claude could legitimately print and exit), but the data handler
        // above would have already resolved in that case.
        if (buf.length === 0) resolve({ ok: false, buf, exited });
        else resolve({ ok: true, buf, exited });
      });
      // If neither fires within the probe window, the process is alive and
      // initializing silently — accept it.
      setTimeout(() => resolve({ ok: true, buf, exited: null }), 150);
      // We don't dispose dataSub/exitSub here — they're forwarded below when ok.
      trial._clawdocSubs = { dataSub, exitSub };
    });
    if (!decided.ok) {
      console.log(`[terminal] probe ${bin}: exec failed (exit=${decided.exited && decided.exited.exitCode} in <150ms, 0b)`);
      lastErr = new Error(`exec failed for "${bin}" (exit ${decided.exited && decided.exited.exitCode})`);
      try { trial._clawdocSubs.dataSub.dispose(); trial._clawdocSubs.exitSub.dispose(); } catch {}
      try { trial.kill(); } catch {}
      continue;
    }
    term = trial;
    chosenBin = bin;
    bufferedOut = decided.buf;
    // Tear down the probe listeners; the main handlers below take over.
    try { trial._clawdocSubs.dataSub.dispose(); trial._clawdocSubs.exitSub.dispose(); } catch {}
    break;
  }
  console.log(`[terminal] spawn bin=${chosenBin || '(none)'} cwd=${cwd} cols=${cols} rows=${rows} tried=${candidates.length} probe_bytes=${bufferedOut.length}`);
  if (!term) {
    send({ t: 'error', message:
      'Could not start Claude Code. Tried: ' + findClaudeBinary().join(', ') +
      '. Install with `npm i -g @anthropic-ai/claude-code` or from claude.ai/download. ' +
      'Underlying error: ' + (lastErr && lastErr.message || 'unknown')
    });
    try { ws.close(); } catch {}
    return;
  }

  // Replay anything the probe captured before the main handler took over.
  if (bufferedOut) send({ t: 'out', d: bufferedOut });
  term.onData((d) => send({ t: 'out', d }));
  term.onExit((e) => {
    send({ t: 'exit', code: e.exitCode, signal: e.signal || null });
    try { ws.close(); } catch {}
  });

  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch { return; }
    if (msg.t === 'in' && typeof msg.d === 'string') {
      try { term.write(msg.d); } catch {}
    } else if (msg.t === 'resize') {
      const c = Math.max(20, Math.min(500, parseInt(msg.cols, 10) || cols));
      const r = Math.max(5,  Math.min(200, parseInt(msg.rows, 10) || rows));
      try { term.resize(c, r); } catch {}
    }
  });

  ws.on('close', () => {
    try { term.kill(); } catch {}
  });
  ws.on('error', () => {
    try { term.kill(); } catch {}
  });
}

// ---------- Claude Code structured ("rich") client ----------
// A WebSocket on /agent runs `claude` in stream-json mode and relays the typed
// event stream to a structured renderer, instead of piping a PTY of the TUI.
// Same binary / auth / cwd as /terminal — the only thing that differs is the
// front-end, so the two can be compared head-to-head. The exact event shapes
// this codes to are captured in docs/roadmap/stream-json-notes.md.
//
// Wire protocol (text frames, JSON):
//   client → server: {t:'input', text:string}            one user turn
//                    {t:'interrupt'}                      SIGINT the current turn
//                    {t:'permission', requestId, decision:'allow'|'deny', updatedInput?, message?}
//   server → client: {t:'started', bin, cwd}
//                    {t:'event', ev:<stream-json object>} one CLI event, verbatim
//                    {t:'exit', code, signal}
//                    {t:'error', message}
const VALID_PERMISSION_MODES = new Set(['default', 'plan', 'acceptEdits', 'bypassPermissions']);

function attachAgent(ws, query) {
  const cwd = pickTerminalCwd(query);
  const send = (obj) => { if (ws.readyState === 1) ws.send(JSON.stringify(obj)); };

  const mode = VALID_PERMISSION_MODES.has((query && query.mode) || '') ? query.mode : 'default';
  // stream-json input keeps the process alive across turns (see notes); the
  // `result` event ends a turn, not the session.
  const args = ['--input-format', 'stream-json', '--output-format', 'stream-json',
    '--verbose', '-p', '--permission-mode', mode];
  // Grant the session access to every mounted workspace, not just its cwd root,
  // so the user can @-reference a file from any folder in the tree (the rich
  // panel inserts an absolute path for files outside the cwd root).
  const extraDirs = ROOTS.map(r => r.path).filter(p => p && p !== cwd);
  if (extraDirs.length) args.push('--add-dir', ...extraDirs);
  // Per-session pre-approved tools (e.g. WebFetch) — the rich panel adds the
  // exact tool the user approved after it was blocked, so it runs next turn
  // without needing an interactive prompt this headless mode can't show.
  const allow = ((query && query.allow) || '').split(',')
    .map(s => s.trim()).filter(s => /^[A-Za-z][A-Za-z0-9_]*$/.test(s));
  if (allow.length) args.push('--allowedTools', ...allow);
  const resume = ((query && query.resume) || '').trim();
  if (/^[A-Za-z0-9-]{8,}$/.test(resume)) args.push('--resume', resume);

  // Same candidate list as the PTY path, but a plain pipe spawn — no PTY needed
  // since we consume JSON, not a TUI.
  let child = null, chosenBin, lastErr;
  for (const bin of findClaudeBinary()) {
    try {
      child = spawn(bin, args, { cwd, env: terminalEnv(), stdio: ['pipe', 'pipe', 'pipe'] });
      chosenBin = bin;
      break;
    } catch (err) { lastErr = err; child = null; }
  }
  if (!child) {
    send({ t: 'error', message:
      'Could not start Claude Code. Tried: ' + findClaudeBinary().join(', ') +
      '. Install with `npm i -g @anthropic-ai/claude-code` or from claude.ai/download. ' +
      'Underlying error: ' + (lastErr && lastErr.message || 'unknown') });
    try { ws.close(); } catch {}
    return;
  }
  console.log(`[agent] spawn bin=${chosenBin} cwd=${cwd} mode=${mode}${resume ? ' resume=' + resume : ''}`);
  send({ t: 'started', bin: chosenBin, cwd });

  // stdout is newline-delimited JSON; buffer partial lines across chunks.
  let buf = '';
  child.stdout.on('data', (chunk) => {
    buf += chunk.toString();
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      let ev;
      try { ev = JSON.parse(line); } catch { continue; }
      send({ t: 'event', ev });
    }
  });
  let stderrBuf = '';
  child.stderr.on('data', (d) => {
    stderrBuf += d.toString();
    if (stderrBuf.length > 8192) stderrBuf = stderrBuf.slice(-8192);
  });

  child.on('exit', (code, signal) => {
    if (stderrBuf.trim()) send({ t: 'error', message: stderrBuf.trim().slice(0, 2000) });
    send({ t: 'exit', code, signal: signal || null });
    try { ws.close(); } catch {}
  });
  child.on('error', (err) => send({ t: 'error', message: err.message }));

  const writeStdin = (obj) => {
    try { child.stdin.write(JSON.stringify(obj) + '\n'); } catch {}
  };

  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch { return; }
    if (msg.t === 'input' && typeof msg.text === 'string') {
      writeStdin({ type: 'user', message: { role: 'user', content: msg.text } });
    } else if (msg.t === 'interrupt') {
      try { child.kill('SIGINT'); } catch {}
    } else if (msg.t === 'permission' && msg.requestId) {
      // Defensive: only meaningful if the CLI emitted a can_use_tool
      // control_request. No-op otherwise (see notes — permission protocol).
      const allow = msg.decision === 'allow';
      writeStdin({
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: msg.requestId,
          response: allow
            ? { behavior: 'allow', updatedInput: msg.updatedInput || undefined }
            : { behavior: 'deny', message: msg.message || 'Denied by user' },
        },
      });
    }
  });

  ws.on('close', () => { try { child.kill('SIGKILL'); } catch {} });
  ws.on('error', () => { try { child.kill('SIGKILL'); } catch {} });
}

// ---------- Claude session history (restore past conversations) ----------
// Claude Code persists each conversation as newline-delimited JSON under
// ~/.claude/projects/<encoded-cwd>/<sessionId>.jsonl. We surface those so the
// rich client can list past conversations and re-open one (client renders the
// transcript, then continues it via --resume). See app.js agHistory* / agRestore.
const CLAUDE_PROJECTS_DIR = path.join(require('os').homedir() || process.env.HOME || '', '.claude', 'projects');

function cleanTranscriptText(t) {
  return String(t || '')
    .replace(/<ide_[a-z_]+>[\s\S]*?<\/ide_[a-z_]+>/g, '')
    .replace(/<ide_[a-z_]+>[^<]*/g, '')
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '')
    .replace(/<command-[a-z-]+>[\s\S]*?<\/command-[a-z-]+>/g, '')
    .replace(/<local-command-[a-z-]+>[\s\S]*?<\/local-command-[a-z-]+>/g, '')
    .replace(/\[Image[^\]]*\]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function extractUserText(message) {
  if (!message) return '';
  const c = message.content;
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) {
    if (c.some(b => b && b.type === 'tool_result')) return ''; // synthetic result line
    return c.filter(b => b && b.type === 'text').map(b => b.text || '').join('\n');
  }
  return '';
}

// Lightweight metadata for the session list (title, first prompt, cwd, mtime).
function readSessionMeta(fp) {
  let raw;
  try {
    const st = fs.statSync(fp);
    if (st.size > 60 * 1024 * 1024) return null;
    raw = fs.readFileSync(fp, 'utf8');
  } catch { return null; }
  let cwd = '', title = '', preview = '', gitBranch = '', messages = 0;
  for (const line of raw.split('\n')) {
    if (!line) continue;
    if (line.includes('"type":"assistant"')) messages++;
    let o; try { o = JSON.parse(line); } catch { continue; }
    if (o.aiTitle) title = o.aiTitle;             // last (most-refined) wins
    if (!cwd && o.cwd) cwd = o.cwd;
    if (!gitBranch && o.gitBranch) gitBranch = o.gitBranch;
    if (!preview && o.type === 'user') {
      const p = cleanTranscriptText(extractUserText(o.message));
      if (p) preview = p.slice(0, 160);
    }
  }
  return { cwd, title, preview, gitBranch, messages };
}

// List recent conversations whose cwd is inside a mounted root, newest first.
function listAgentSessions(limit) {
  limit = limit || 50;
  let dirs;
  try { dirs = fs.readdirSync(CLAUDE_PROJECTS_DIR); } catch { return []; }
  const files = [];
  for (const d of dirs) {
    const full = path.join(CLAUDE_PROJECTS_DIR, d);
    let entries;
    try {
      if (!fs.statSync(full).isDirectory()) continue;
      entries = fs.readdirSync(full);
    } catch { continue; }
    for (const f of entries) {
      if (!f.endsWith('.jsonl')) continue;
      const fp = path.join(full, f);
      try { files.push({ fp, id: f.slice(0, -6), mtime: fs.statSync(fp).mtimeMs }); } catch {}
    }
  }
  files.sort((a, b) => b.mtime - a.mtime);
  const out = [];
  for (const file of files) {
    if (out.length >= limit) break;
    const meta = readSessionMeta(file.fp);
    if (!meta || !meta.cwd) continue;
    const root = ROOTS.find(r => meta.cwd === r.path || meta.cwd.startsWith(r.path + path.sep));
    if (!root) continue;
    if (!meta.messages) continue; // skip empty / aborted sessions
    out.push({
      id: file.id,
      title: meta.title || meta.preview || 'Conversation',
      preview: meta.preview || '',
      messages: meta.messages,
      mtime: file.mtime,
      cwd: meta.cwd,
      workspace: root.name,
      gitBranch: meta.gitBranch || '',
    });
  }
  return out;
}

// Full-text search across every stored transcript whose cwd is inside a
// mounted workspace. Matches on title/preview + the actual message bodies.
// Returns the standard session shape plus `hits` (occurrence count) and
// `snippet` (a window around the first hit) so the UI can render a preview
// with the matched context.
function searchAgentSessions(query, limit) {
  const q = String(query || '').trim();
  if (!q) return [];
  limit = limit || 50;
  const needle = q.toLowerCase();
  let dirs;
  try { dirs = fs.readdirSync(CLAUDE_PROJECTS_DIR); } catch { return []; }
  const files = [];
  for (const d of dirs) {
    const full = path.join(CLAUDE_PROJECTS_DIR, d);
    let entries;
    try {
      if (!fs.statSync(full).isDirectory()) continue;
      entries = fs.readdirSync(full);
    } catch { continue; }
    for (const f of entries) {
      if (!f.endsWith('.jsonl')) continue;
      const fp = path.join(full, f);
      try { files.push({ fp, id: f.slice(0, -6), mtime: fs.statSync(fp).mtimeMs }); } catch {}
    }
  }
  files.sort((a, b) => b.mtime - a.mtime);
  const results = [];
  for (const file of files) {
    let raw;
    try {
      const st = fs.statSync(file.fp);
      if (st.size > 60 * 1024 * 1024) continue; // skip absurdly large files
      raw = fs.readFileSync(file.fp, 'utf8');
    } catch { continue; }
    let cwd = '', title = '', preview = '', gitBranch = '', messages = 0;
    let hits = 0, snippet = '';
    for (const line of raw.split('\n')) {
      if (!line) continue;
      if (line.includes('"type":"assistant"')) messages++;
      let o; try { o = JSON.parse(line); } catch { continue; }
      if (o.aiTitle) title = o.aiTitle;
      if (!cwd && o.cwd) cwd = o.cwd;
      if (!gitBranch && o.gitBranch) gitBranch = o.gitBranch;
      if ((o.type === 'user' || o.type === 'assistant') && o.message && !o.isSidechain && !o.isMeta) {
        const text = cleanTranscriptText(extractUserText(o.message) ||
          (Array.isArray(o.message.content)
            ? o.message.content.filter(b => b && b.type === 'text').map(b => b.text || '').join(' ')
            : ''));
        if (o.type === 'user' && !preview && text) preview = text.slice(0, 160);
        if (text) {
          const lower = text.toLowerCase();
          let idx = lower.indexOf(needle);
          while (idx !== -1) {
            hits++;
            if (!snippet) {
              const start = Math.max(0, idx - 60);
              const end = Math.min(text.length, idx + needle.length + 80);
              snippet = (start > 0 ? '…' : '') + text.slice(start, end) + (end < text.length ? '…' : '');
            }
            idx = lower.indexOf(needle, idx + needle.length);
          }
        }
      }
    }
    // Title match counts too, even without a body hit.
    const titleHit = title && title.toLowerCase().includes(needle);
    if (!hits && !titleHit) continue;
    if (!cwd) continue;
    const root = ROOTS.find(r => cwd === r.path || cwd.startsWith(r.path + path.sep));
    if (!root) continue;
    results.push({
      id: file.id,
      title: title || preview || 'Conversation',
      preview,
      snippet: snippet || preview,
      hits: hits + (titleHit ? 1 : 0),
      messages,
      mtime: file.mtime,
      cwd,
      workspace: root.name,
      gitBranch,
    });
    if (results.length >= limit) break;
  }
  // Rank: primarily by hit count (more matches = more relevant), then by
  // recency so ties break in favor of the freshest conversation.
  results.sort((a, b) => (b.hits - a.hits) || (b.mtime - a.mtime));
  return results;
}

function findSessionFile(id) {
  if (!/^[A-Za-z0-9-]{8,}$/.test(id || '')) return null;
  let dirs;
  try { dirs = fs.readdirSync(CLAUDE_PROJECTS_DIR); } catch { return null; }
  for (const d of dirs) {
    const fp = path.join(CLAUDE_PROJECTS_DIR, d, id + '.jsonl');
    if (fs.existsSync(fp)) return fp;
  }
  return null;
}

// Truncate very large block content so a re-opened transcript stays light.
function capBlockContent(content) {
  const CAP = 8000;
  if (typeof content === 'string') return content.length > CAP ? content.slice(0, CAP) + '\n… (truncated)' : content;
  if (Array.isArray(content)) {
    return content.map(b => {
      if (b && typeof b.text === 'string' && b.text.length > CAP) return Object.assign({}, b, { text: b.text.slice(0, CAP) + '\n… (truncated)' });
      return b;
    });
  }
  return content;
}

// Parse a transcript into the same {type, message} shape the live event stream
// uses, so the client can render it with the existing renderers.
function readSessionTranscript(fp) {
  let raw;
  try { raw = fs.readFileSync(fp, 'utf8'); } catch { return null; }
  const events = [];
  let cwd = '', title = '', model = '', gitBranch = '';
  for (const line of raw.split('\n')) {
    if (!line) continue;
    let o; try { o = JSON.parse(line); } catch { continue; }
    if (o.aiTitle) title = o.aiTitle;
    if (!cwd && o.cwd) cwd = o.cwd;
    if (!gitBranch && o.gitBranch) gitBranch = o.gitBranch;
    if ((o.type === 'user' || o.type === 'assistant') && o.message && !o.isSidechain && !o.isMeta) {
      if (o.type === 'assistant' && o.message.model) model = o.message.model;
      let content = o.message.content;
      if (o.type === 'user' && Array.isArray(content)) {
        content = content.map(b => (b && b.type === 'tool_result') ? Object.assign({}, b, { content: capBlockContent(b.content) }) : b);
      }
      events.push({ type: o.type, message: { content } });
    }
  }
  const MAX = 2000;
  const trimmed = events.length > MAX ? events.slice(events.length - MAX) : events;
  return { title, cwd, model, gitBranch, events: trimmed, truncated: events.length > MAX };
}

// ---------- git / github handlers ----------

function readJsonBody(req, res, cb) {
  let body = '';
  req.on('data', (c) => {
    body += c;
    if (body.length > 256 * 1024) req.destroy();
  });
  req.on('end', () => {
    let data = {};
    if (body.length) {
      try { data = JSON.parse(body); }
      catch { return sendJson(res, 400, { error: 'bad json' }); }
    }
    cb(data);
  });
  req.on('error', () => sendJson(res, 500, { error: 'request error' }));
}

function sendJson(res, code, obj) {
  sendText(res, code, JSON.stringify(obj), 'application/json; charset=utf-8');
}

function requireWorkspaceByName(name) {
  const root = ROOT_BY_NAME.get(name);
  if (!root) return null;
  return root;
}

function gitSettingsView(absPath) {
  const cfg = getGitSettingsFor(absPath) || {};
  return {
    autoCommit: cfg.autoCommit !== false,   // default on
    autoPush:   cfg.autoPush   !== false,   // default on (only matters if connected)
    repo:       cfg.repo || null,           // "owner/name"
    branch:     cfg.branch || 'main',
    identity:   cfg.identity || null,
  };
}

async function handleGitStatus(res, query) {
  const name = query && query.workspace;
  const root = requireWorkspaceByName(name);
  if (!root) return sendJson(res, 404, { error: 'unknown workspace' });
  try {
    const st = await gitOps.status(root.path);
    const cfg = gitSettingsView(root.path);
    const gh = readSettings().github;
    sendJson(res, 200, {
      ok: true,
      workspace: { name: root.name, path: root.path },
      git: st,
      config: cfg,
      github: { connected: !!gh.token, login: gh.login || null, name: gh.name || null,
                deviceFlow: github.deviceFlowAvailable() },
    });
  } catch (err) {
    sendJson(res, 500, { error: err.message });
  }
}

async function handleGitInit(res, body) {
  const root = requireWorkspaceByName(body.workspace);
  if (!root) return sendJson(res, 404, { error: 'unknown workspace' });
  try {
    if (!gitOps.isRepo(root.path)) {
      await gitOps.init(root.path, {
        branch: body.branch || 'main',
        name: body.identity && body.identity.name,
        email: body.identity && body.identity.email,
      });
    }
    if (body.repoUrl) await gitOps.addRemote(root.path, body.repoUrl);
    // Persist identity so future commits use it.
    if (body.identity) setGitSettingsFor(root.path, { identity: body.identity });
    const st = await gitOps.status(root.path);
    sendJson(res, 200, { ok: true, git: st });
  } catch (err) {
    sendJson(res, 500, { error: err.message });
  }
}

async function handleGitCommit(res, body) {
  const root = requireWorkspaceByName(body.workspace);
  if (!root) return sendJson(res, 404, { error: 'unknown workspace' });
  try {
    const r = await gitOps.commitAll(root.path, body.message || 'Update from ClawDoc');
    if (!r) return sendJson(res, 200, { ok: true, noop: true });
    broadcastEvent('git-changed', { workspace: root.name, sha: r.sha });
    sendJson(res, 200, { ok: true, sha: r.sha, staged: r.staged });
  } catch (err) {
    sendJson(res, 500, { error: err.message });
  }
}

async function handleGitPush(res, body) {
  const root = requireWorkspaceByName(body.workspace);
  if (!root) return sendJson(res, 404, { error: 'unknown workspace' });
  const token = getGithubToken();
  if (!token) return sendJson(res, 401, { error: 'not connected to github' });
  try {
    await gitOps.push(root.path, token, { branch: body.branch });
    const st = await gitOps.status(root.path);
    broadcastEvent('git-pushed', { workspace: root.name });
    sendJson(res, 200, { ok: true, git: st });
  } catch (err) {
    sendJson(res, 500, { error: err.message });
  }
}

async function handleGitPull(res, body) {
  const root = requireWorkspaceByName(body.workspace);
  if (!root) return sendJson(res, 404, { error: 'unknown workspace' });
  const token = getGithubToken();
  if (!token) return sendJson(res, 401, { error: 'not connected to github' });
  try {
    await gitOps.pull(root.path, token, { branch: body.branch });
    const st = await gitOps.status(root.path);
    sendJson(res, 200, { ok: true, git: st });
  } catch (err) {
    sendJson(res, 500, { error: err.message });
  }
}

async function handleGitConfigure(res, body) {
  const root = requireWorkspaceByName(body.workspace);
  if (!root) return sendJson(res, 404, { error: 'unknown workspace' });
  const cur = getGitSettingsFor(root.path) || {};
  const next = {
    ...cur,
    autoCommit: body.autoCommit !== undefined ? !!body.autoCommit : cur.autoCommit,
    autoPush:   body.autoPush   !== undefined ? !!body.autoPush   : cur.autoPush,
    repo:       body.repo !== undefined ? body.repo : cur.repo,
    branch:     body.branch || cur.branch || 'main',
    identity:   body.identity || cur.identity,
  };
  setGitSettingsFor(root.path, next);
  sendJson(res, 200, { ok: true, config: gitSettingsView(root.path) });
}

async function handleGitLog(res, query) {
  const root = requireWorkspaceByName(query && query.workspace);
  if (!root) return sendJson(res, 404, { error: 'unknown workspace' });
  if (!gitOps.isRepo(root.path)) return sendJson(res, 200, { ok: true, commits: [] });
  const filepath = (query && query.path) || '';
  if (!filepath) return sendJson(res, 400, { error: 'missing path' });
  const limit = Math.min(500, parseInt(query.limit, 10) || 100);
  try {
    const commits = await gitOps.logForFile(root.path, filepath, limit);
    sendJson(res, 200, { ok: true, commits });
  } catch (err) {
    sendJson(res, 500, { error: err.message });
  }
}

async function handleGitDiff(res, query) {
  const root = requireWorkspaceByName(query && query.workspace);
  if (!root) return sendJson(res, 404, { error: 'unknown workspace' });
  const filepath = query.path;
  if (!filepath) return sendJson(res, 400, { error: 'missing path' });
  const oid = query.oid || null;
  const parent = query.parent || null;
  const working = query.working === '1';
  try {
    let r;
    if (working) {
      r = await gitOps.fileDiffAgainstWorking(root.path, filepath, oid);
    } else {
      r = await gitOps.fileDiff(root.path, parent, oid, filepath);
    }
    sendJson(res, 200, { ok: true, ...r });
  } catch (err) {
    sendJson(res, 500, { error: err.message });
  }
}

async function handleGithubMe(res) {
  const s = readSettings();
  if (!s.github.token) return sendJson(res, 200, { connected: false, deviceFlow: github.deviceFlowAvailable() });
  // Don't re-validate on every call — return what we cached. The user can hit
  // disconnect/reconnect if the token has rotted.
  sendJson(res, 200, {
    connected: true, login: s.github.login || null, name: s.github.name || null,
    deviceFlow: github.deviceFlowAvailable(),
  });
}

async function handleGithubConnect(res, body) {
  const token = body && body.token;
  if (!token || typeof token !== 'string') return sendJson(res, 400, { error: 'missing token' });
  try {
    const me = await github.whoami(token);
    setGithubToken(token, me);
    sendJson(res, 200, { ok: true, connected: true, login: me.login, name: me.name });
  } catch (err) {
    sendJson(res, 401, { error: 'token rejected: ' + err.message });
  }
}

function handleGithubDisconnect(res) {
  setGithubToken(null);
  sendJson(res, 200, { ok: true });
}

function handleGithubDeviceStart(res) {
  if (!github.deviceFlowAvailable()) {
    return sendJson(res, 400, { error: 'device flow disabled (set CLAWDOC_GITHUB_CLIENT_ID)' });
  }
  try {
    const s = github.startDeviceFlow();
    sendJson(res, 200, { ok: true, id: s.id });
  } catch (err) {
    sendJson(res, 500, { error: err.message });
  }
}

async function handleGithubDevicePoll(res, query) {
  const id = query && query.id;
  if (!id) return sendJson(res, 400, { error: 'missing id' });
  const s = github.pollDeviceFlow(id);
  if (s.error) return sendJson(res, 500, { error: s.error });
  if (s.token) {
    try {
      const me = await github.whoami(s.token);
      setGithubToken(s.token, me);
      github.cancelDeviceFlow(id);
      return sendJson(res, 200, { ok: true, done: true, login: me.login, name: me.name });
    } catch (err) {
      return sendJson(res, 500, { error: 'token validation failed: ' + err.message });
    }
  }
  sendJson(res, 200, { ok: true, done: false, verification: s.verification || null });
}

async function handleGithubCreateRepo(res, body) {
  const token = getGithubToken();
  if (!token) return sendJson(res, 401, { error: 'not connected to github' });
  if (!body.name) return sendJson(res, 400, { error: 'missing name' });
  try {
    const repo = await github.createRepo(token, {
      name: body.name,
      owner: body.owner,
      isPrivate: body.private !== false,
      description: body.description,
    });
    sendJson(res, 200, {
      ok: true,
      fullName: repo.full_name,
      cloneUrl: repo.clone_url,
      htmlUrl: repo.html_url,
      defaultBranch: repo.default_branch || 'main',
    });
  } catch (err) {
    sendJson(res, 500, { error: err.message });
  }
}

// ---------- auto-commit / auto-push ----------
// Debounced per-workspace. Coalesces many saves into one commit; an autoPush
// follows when configured and GitHub is connected. Errors are broadcast over
// SSE but never thrown to the saver — autosave must not break user flow.

const AUTOCOMMIT_DELAY_MS = 8000;
const autoCommitTimers = new Map();
const autoCommitPending = new Map();

function scheduleAutoCommit(rootName, relPath) {
  const root = requireWorkspaceByName(rootName);
  if (!root || !gitOps.isRepo(root.path)) return;
  const cfg = gitSettingsView(root.path);
  if (!cfg.autoCommit) return;
  let set = autoCommitPending.get(rootName);
  if (!set) { set = new Set(); autoCommitPending.set(rootName, set); }
  if (relPath) set.add(relPath);
  if (autoCommitTimers.has(rootName)) clearTimeout(autoCommitTimers.get(rootName));
  autoCommitTimers.set(rootName, setTimeout(() => runAutoCommit(rootName), AUTOCOMMIT_DELAY_MS));
}

async function runAutoCommit(rootName) {
  autoCommitTimers.delete(rootName);
  const root = requireWorkspaceByName(rootName);
  if (!root) return;
  const cfg = gitSettingsView(root.path);
  const files = Array.from(autoCommitPending.get(rootName) || []);
  autoCommitPending.delete(rootName);
  const msg = files.length === 1
    ? `clawdoc: edit ${files[0]}`
    : `clawdoc: edit ${files.length} files`;
  try {
    const r = await gitOps.commitAll(root.path, msg);
    if (!r) return;
    broadcastEvent('git-changed', { workspace: rootName, sha: r.sha, files });
    const token = getGithubToken();
    if (cfg.autoPush && token) {
      try {
        await gitOps.push(root.path, token);
        broadcastEvent('git-pushed', { workspace: rootName });
      } catch (err) {
        broadcastEvent('git-error', { workspace: rootName, op: 'push', message: err.message });
      }
    }
  } catch (err) {
    broadcastEvent('git-error', { workspace: rootName, op: 'commit', message: err.message });
  }
}

server.listen(PORT, '127.0.0.1', () => {
  console.log(`clawdoc: http://127.0.0.1:${PORT}/`);
  for (const r of ROOTS) console.log(`       workspace: ${r.name}  →  ${r.path}`);
  if (!fs.existsSync(INDEX_PATH)) {
    console.log(`       no index found — click "Reindex" in the UI or run: node ${path.relative(process.cwd(), path.join(SCRIPT_DIR, 'index.js'))}`);
  }
  startWatchers();
  refreshScanBaseline();
  startSweeper();
  console.log(`       watching ${ROOTS.length} workspace${ROOTS.length === 1 ? '' : 's'} for changes`
    + (SWEEP_MS > 0 ? ` (+ ${Math.round(SWEEP_MS / 1000)}s sweep for filesystems that don't report them)` : ''));
});
