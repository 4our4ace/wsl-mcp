#!/usr/bin/env node
// wsl-mcp: a lean, zero-dependency MCP server for this WSL machine.
//   - MCP over Streamable HTTP at /mcp (stateless, plain JSON responses)
//   - Minimal OAuth 2.1: discovery metadata, dynamic client registration, PKCE (S256).
//     Every new connection must be approved on this machine: `wsl-mcp approve CODE`.
//   - Tools: run, read_file, write_file, edit_file, list_dir, grep, glob, open_project, skill
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFile } from 'node:child_process';

const VERSION = '1.3.1';
const HOME = os.homedir();
const PORT = Number(process.env.WSL_MCP_PORT || 8765);
const BIND = process.env.WSL_MCP_BIND || '127.0.0.1';
const STATE_DIR = process.env.WSL_MCP_STATE || path.join(HOME, '.local', 'state', 'wsl-mcp');
const STATE_FILE = path.join(STATE_DIR, 'state.json');
const PENDING_DIR = path.join(STATE_DIR, 'pending');
const APPROVED_DIR = path.join(STATE_DIR, 'approved');
// Skill folders (each holds <name>/SKILL.md), colon-separated. Default: where coding agents keep them.
const SKILL_DIRS = (process.env.WSL_MCP_SKILLS || '~/.claude/skills:~/.agents/skills:~/.gemini/skills').split(':').filter(Boolean)
  .map((d) => path.resolve(HOME, d.replace(/^~(?=$|\/)/, HOME)));

const ACCESS_TTL = 24 * 3600; // seconds
const REFRESH_TTL = 365 * 24 * 3600; // sliding: renewed on every refresh
const PENDING_TTL = 15 * 60;
const CODE_TTL = 5 * 60;
const MAX_CLIENTS = 50;
const MAX_PENDING = 50; // open approval requests; anyone who knows the URL can create one
const HEAD_KEEP = 20_000; // tool output budget, in characters
const TAIL_KEEP = 80_000;
const PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const INSTRUCTIONS = `Tools for the user's Linux machine (WSL on Windows, user ${os.userInfo().username}, home ${HOME}). `
  + 'Paths may start with ~. Windows drives are mounted under /mnt/<letter>. '
  + 'Before working on a codebase, call open_project on it and follow the instructions it returns. '
  + 'When a task matches one of the skills listed in the skill tool, load that skill first and follow it. '
  + 'Use grep to search file contents, glob to find files by name, and run for anything else a terminal can do. '
  + 'Read a file before editing it, and prefer edit_file for small changes.';

const now = () => Math.floor(Date.now() / 1000);
const rand = (n = 32) => crypto.randomBytes(n).toString('base64url');
const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('base64url');
const safeEq = (a, b) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
const expand = (p) => path.resolve(HOME, String(p ?? '').replace(/^~(?=$|\/)/, HOME));
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const log = (...a) => console.log(new Date().toTimeString().slice(0, 8), ...a);
const fail = (message, code = -32602) => Object.assign(new Error(message), { code });

// ---------------------------------------------------------------- state ----
// Clients and tokens persist in STATE_FILE (tokens stored only as hashes).
// Pending approvals live in memory, mirrored as files so the CLI can see them.
let state = { clients: {}, tokens: {} };
let stateMtime = -1;
const pending = new Map(); // id -> authorization request waiting for local approval
const codes = new Map(); // authorization code -> grant

function loadState() {
  try {
    const m = fs.statSync(STATE_FILE).mtimeMs;
    if (m !== stateMtime) {
      state = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
      stateMtime = m;
    }
  } catch (e) {
    if (e.code !== 'ENOENT') log('state load failed:', e.message);
  }
  state.clients ||= {};
  state.tokens ||= {};
}

function saveState() {
  const t = now();
  for (const [k, v] of Object.entries(state.tokens)) if (v.exp < t || !state.clients[v.client]) delete state.tokens[k];
  const used = new Set(Object.values(state.tokens).map((v) => v.client));
  const idle = Object.values(state.clients).filter((c) => !used.has(c.id)).sort((a, b) => a.created - b.created);
  for (const c of idle) if (t - c.created > 86400 || Object.keys(state.clients).length > MAX_CLIENTS) delete state.clients[c.id];
  fs.mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });
  fs.writeFileSync(`${STATE_FILE}.tmp`, JSON.stringify(state, null, 1), { mode: 0o600 });
  fs.renameSync(`${STATE_FILE}.tmp`, STATE_FILE);
  stateMtime = fs.statSync(STATE_FILE).mtimeMs;
}

// ---------------------------------------------------------------- http -----
const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Authorization, Content-Type, Mcp-Session-Id, Mcp-Protocol-Version, Last-Event-ID',
  'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
  'Access-Control-Expose-Headers': 'WWW-Authenticate, Mcp-Session-Id',
};

function send(res, status, data, headers = {}) {
  const json = typeof data !== 'string';
  res.writeHead(status, { 'Content-Type': json ? 'application/json' : 'text/plain; charset=utf-8', ...CORS, ...headers });
  res.end(json ? JSON.stringify(data) : data);
}

function readRaw(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(Object.assign(new Error('request body too large'), { status: 413 }));
        req.destroy();
      } else chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

async function readForm(req) {
  const raw = await readRaw(req, 1e6);
  if ((req.headers['content-type'] || '').includes('json')) return raw ? JSON.parse(raw) : {};
  return Object.fromEntries(new URLSearchParams(raw));
}

// The public origin, as seen through the tunnel (Host + X-Forwarded-Proto).
function baseUrl(req) {
  if (process.env.WSL_MCP_PUBLIC_URL) return process.env.WSL_MCP_PUBLIC_URL.replace(/\/+$/, '');
  const host = String(req.headers['x-forwarded-host'] || req.headers.host || `127.0.0.1:${PORT}`).split(',')[0].trim();
  const local = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(host);
  const proto = String(req.headers['x-forwarded-proto'] || (local ? 'http' : 'https')).split(',')[0].trim();
  return `${proto}://${host}`;
}

function redirectTo(res, uri, params) {
  const u = new URL(uri);
  for (const [k, v] of Object.entries(params)) if (v != null) u.searchParams.set(k, v);
  res.writeHead(302, { Location: u.toString(), 'Cache-Control': 'no-store' });
  res.end();
}

function page(res, status, title, body) {
  res.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'",
  });
  res.end(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)} · wsl-mcp</title><style>
body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0d1117;color:#e6edf3;font:15px/1.5 system-ui,sans-serif}
main{max-width:440px;margin:16px;padding:28px;border:1px solid #30363d;border-radius:12px;background:#161b22}
h1{font-size:18px;margin:0 0 12px}code{font:14px ui-monospace,monospace;background:#0d1117;border:1px solid #30363d;border-radius:6px;padding:2px 6px}
.code{font:600 30px ui-monospace,monospace;letter-spacing:3px;text-align:center;margin:20px 0}.muted{color:#8b949e;font-size:13px}a{color:#58a6ff}
</style></head><body><main><h1>${esc(title)}</h1>${body}</main></body></html>`);
}

// ---------------------------------------------------------------- oauth ----
const asMetadata = (base) => ({
  issuer: base,
  authorization_endpoint: `${base}/authorize`,
  token_endpoint: `${base}/token`,
  registration_endpoint: `${base}/register`,
  response_types_supported: ['code'],
  grant_types_supported: ['authorization_code', 'refresh_token'],
  code_challenge_methods_supported: ['S256'],
  token_endpoint_auth_methods_supported: ['client_secret_basic', 'client_secret_post', 'none'],
  scopes_supported: ['mcp'],
});

const resourceMetadata = (base) => ({
  resource: `${base}/mcp`,
  authorization_servers: [base],
  scopes_supported: ['mcp'],
  bearer_methods_supported: ['header'],
  resource_name: 'WSL',
});

async function register(req, res) {
  const b = await readForm(req);
  const uris = Array.isArray(b.redirect_uris) ? b.redirect_uris.map(String) : [];
  const valid = uris.length > 0 && uris.every((u) => {
    try {
      const x = new URL(u);
      return x.protocol === 'https:' || (x.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(x.hostname));
    } catch { return false; }
  });
  if (!valid) return send(res, 400, { error: 'invalid_redirect_uri', error_description: 'redirect_uris must be https (or http on localhost)' });
  const method = b.token_endpoint_auth_method || 'client_secret_basic';
  if (!['none', 'client_secret_basic', 'client_secret_post'].includes(method)) {
    return send(res, 400, { error: 'invalid_client_metadata', error_description: `unsupported token_endpoint_auth_method: ${method}` });
  }
  const id = `c_${rand(12)}`;
  const secret = method === 'none' ? undefined : rand(32);
  const name = String(b.client_name || '').replace(/[\p{C}\p{Zl}\p{Zp}]/gu, '').slice(0, 80); // shown in the terminal: no control characters
  state.clients[id] = { id, name, redirect_uris: uris, method, secret: secret && sha(secret), created: now() };
  saveState();
  log(`registered client "${name || id}" (${uris.map((u) => new URL(u).host).join(', ')})`);
  send(res, 201, {
    client_id: id,
    ...(secret && { client_secret: secret, client_secret_expires_at: 0 }),
    client_id_issued_at: now(),
    client_name: name || undefined,
    redirect_uris: uris,
    token_endpoint_auth_method: method,
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
  });
}

function userCode() {
  const A = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // 32 symbols: unbiased over a byte
  const s = [...crypto.randomBytes(8)].map((x) => A[x % 32]).join('');
  return `${s.slice(0, 4)}-${s.slice(4)}`;
}

function authorize(req, res, url) {
  const q = Object.fromEntries(url.searchParams);
  const client = state.clients[q.client_id];
  if (!client) return page(res, 400, 'Unknown app', '<p>This app is not registered with wsl-mcp. Remove the connector and add it again.</p>');
  const redirect = q.redirect_uri || (client.redirect_uris.length === 1 ? client.redirect_uris[0] : '');
  if (!client.redirect_uris.includes(redirect)) return page(res, 400, 'Bad redirect', '<p>redirect_uri does not match the registered one.</p>');
  if (q.response_type !== 'code') return redirectTo(res, redirect, { error: 'unsupported_response_type', state: q.state });
  if (!q.code_challenge || q.code_challenge_method !== 'S256') {
    return redirectTo(res, redirect, { error: 'invalid_request', error_description: 'PKCE with S256 is required', state: q.state });
  }
  for (const x of pending.values()) if (x.exp < now()) dropPending(x);
  if (pending.size >= MAX_PENDING) return page(res, 429, 'Too many requests', '<p>Too many connection requests are waiting. Run <code>wsl-mcp restart</code> in WSL and try again.</p>');
  const p = {
    id: rand(18), code: userCode(), client: client.id, name: client.name || 'An app', redirect,
    state: q.state, challenge: q.code_challenge, exp: now() + PENDING_TTL,
  };
  pending.set(p.id, p);
  fs.mkdirSync(PENDING_DIR, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(PENDING_DIR, p.code), JSON.stringify({ client: p.name, redirect: new URL(redirect).host, exp: p.exp }));
  log(`"${p.name}" asks for access; approve with: wsl-mcp approve ${p.code}`);
  page(res, 200, 'Approve this connection', `<p><b>${esc(p.name)}</b> wants to use the tools on this WSL machine: run commands, read and edit files.</p>
<p>To allow it, confirm this code in the WSL window that is waiting for it, or run the command below in WSL:</p><div class="code">${p.code}</div><p><code>wsl-mcp approve ${p.code}</code></p>
<p class="muted" id="s">Waiting for approval…</p><p class="muted"><a href="/authorize/deny?id=${p.id}">Cancel</a></p>
<script>(async function poll(){try{const r=await fetch('/authorize/poll?id=${p.id}',{cache:'no-store'});const j=await r.json();
if(j.redirect){document.getElementById('s').textContent='Approved. Returning…';location.replace(j.redirect);return}
if(j.status==='expired'){document.getElementById('s').textContent='This request expired. Start connecting again.';return}}catch(e){}
setTimeout(poll,1500)})()</script>`);
}

function dropPending(p) {
  pending.delete(p.id);
  for (const d of [PENDING_DIR, APPROVED_DIR]) fs.rmSync(path.join(d, p.code), { force: true });
}

function poll(res, id) {
  const p = pending.get(id);
  if (!p || p.exp < now()) {
    if (p) dropPending(p);
    return send(res, 200, { status: 'expired' });
  }
  if (!fs.existsSync(path.join(APPROVED_DIR, p.code))) return send(res, 200, { status: 'pending' });
  dropPending(p);
  const code = rand(32);
  codes.set(code, { client: p.client, redirect: p.redirect, challenge: p.challenge, exp: now() + CODE_TTL });
  const u = new URL(p.redirect);
  u.searchParams.set('code', code);
  if (p.state != null) u.searchParams.set('state', p.state);
  log(`approved ${p.code} for "${p.name}"`);
  send(res, 200, { status: 'approved', redirect: u.toString() }, { 'Cache-Control': 'no-store' });
}

function deny(res, id) {
  const p = pending.get(id);
  if (!p) return page(res, 400, 'Nothing to cancel', '<p>This request already finished or expired.</p>');
  dropPending(p);
  log(`denied ${p.code} for "${p.name}"`);
  redirectTo(res, p.redirect, { error: 'access_denied', state: p.state });
}

async function token(req, res) {
  const b = await readForm(req);
  let id = b.client_id;
  let secret = b.client_secret;
  const basic = /^Basic\s+(\S+)$/i.exec(req.headers.authorization || '');
  if (basic) {
    const [u, ...rest] = Buffer.from(basic[1], 'base64').toString().split(':');
    try { id = decodeURIComponent(u); secret = decodeURIComponent(rest.join(':')); } catch { id = u; secret = rest.join(':'); }
  }
  const nostore = { 'Cache-Control': 'no-store', Pragma: 'no-cache' };
  const bad = (status, error, desc) => send(res, status, { error, error_description: desc }, nostore);
  const client = state.clients[id];
  if (!client) return bad(401, 'invalid_client', 'unknown client');
  if (client.secret && !(secret && safeEq(sha(secret), client.secret))) return bad(401, 'invalid_client', 'bad client secret');

  let refresh;
  if (b.grant_type === 'authorization_code') {
    const g = codes.get(b.code);
    codes.delete(b.code);
    if (!g || g.exp < now() || g.client !== id) return bad(400, 'invalid_grant', 'authorization code is invalid or expired');
    if (b.redirect_uri && b.redirect_uri !== g.redirect) return bad(400, 'invalid_grant', 'redirect_uri mismatch');
    if (!b.code_verifier || sha(b.code_verifier) !== g.challenge) return bad(400, 'invalid_grant', 'PKCE verification failed');
    refresh = `wr_${rand(32)}`;
    state.tokens[sha(refresh)] = { type: 'refresh', client: id, exp: now() + REFRESH_TTL };
    log(`issued tokens to "${client.name || id}"`);
  } else if (b.grant_type === 'refresh_token') {
    const t = state.tokens[sha(b.refresh_token || '')];
    if (!t || t.type !== 'refresh' || t.client !== id || t.exp < now()) return bad(400, 'invalid_grant', 'refresh token is invalid or expired');
    t.exp = now() + REFRESH_TTL;
    refresh = b.refresh_token;
  } else {
    return bad(400, 'unsupported_grant_type', 'use authorization_code or refresh_token');
  }
  const access = `wa_${rand(32)}`;
  state.tokens[sha(access)] = { type: 'access', client: id, exp: now() + ACCESS_TTL };
  saveState();
  send(res, 200, { access_token: access, token_type: 'Bearer', expires_in: ACCESS_TTL, refresh_token: refresh, scope: 'mcp' }, nostore);
}

function authorized(req) {
  const m = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization || '');
  const t = m && state.tokens[sha(m[1])];
  return Boolean(t && t.type === 'access' && t.exp > now() && state.clients[t.client]);
}

// ---------------------------------------------------------------- mcp ------
async function mcp(req, res, base) {
  if (!authorized(req)) {
    const err = /^Bearer\s/i.test(req.headers.authorization || '') ? ', error="invalid_token"' : '';
    return send(res, 401, { error: 'unauthorized' }, {
      'WWW-Authenticate': `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource"${err}, scope="mcp"`,
    });
  }
  if (req.method !== 'POST') return send(res, 405, { error: 'method_not_allowed' }, { Allow: 'POST' }); // no SSE, no sessions
  let msg;
  try {
    msg = JSON.parse(await readRaw(req, 20e6));
  } catch (e) {
    if (e.status) throw e;
    return send(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
  }
  const batch = Array.isArray(msg);
  const out = (await Promise.all((batch ? msg : [msg]).map(rpc))).filter(Boolean);
  if (!out.length) {
    res.writeHead(202, CORS);
    return res.end();
  }
  send(res, 200, batch ? out : out[0]);
}

async function rpc(m) {
  if (!m || typeof m !== 'object' || m.jsonrpc !== '2.0') return { jsonrpc: '2.0', id: m?.id ?? null, error: { code: -32600, message: 'Invalid Request' } };
  if (m.method === undefined) return null; // a response to us; we never send requests
  const notification = !('id' in m);
  try {
    const result = await dispatch(String(m.method), m.params || {});
    return notification ? null : { jsonrpc: '2.0', id: m.id, result };
  } catch (e) {
    return notification ? null : { jsonrpc: '2.0', id: m.id, error: { code: e.code || -32603, message: e.message } };
  }
}

async function dispatch(method, params) {
  switch (method) {
    case 'initialize':
      return {
        protocolVersion: PROTOCOL_VERSIONS.includes(params.protocolVersion) ? params.protocolVersion : PROTOCOL_VERSIONS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'wsl', title: 'WSL', version: VERSION },
        instructions: INSTRUCTIONS,
      };
    case 'ping': return {};
    case 'tools/list': return { tools: await toolList() };
    case 'tools/call': return callTool(params.name, params.arguments || {});
    case 'resources/list': return { resources: [] };
    case 'resources/templates/list': return { resourceTemplates: [] };
    case 'prompts/list': return { prompts: [] };
    case 'logging/setLevel': return {};
    default:
      if (method.startsWith('notifications/')) return {};
      throw fail(`Method not found: ${method}`, -32601);
  }
}

async function callTool(name, args) {
  const impl = Object.hasOwn(IMPL, name) ? IMPL[name] : null;
  if (!impl) throw fail(`Unknown tool: ${name}`);
  const t0 = Date.now();
  const what = String(name === 'run' ? args.command : args.pattern ? `${args.pattern} in ${args.path || '~'}` : args.name || args.path || '')
    .replace(/\s+/g, ' ').slice(0, 120);
  try {
    const r = await impl(args);
    log(`${name} ${what} (${Date.now() - t0} ms)`);
    return { content: [{ type: 'text', text: typeof r === 'string' ? r : r.text }], isError: Boolean(r.isError) };
  } catch (e) {
    log(`${name} ${what} failed: ${e.message}`);
    return { content: [{ type: 'text', text: `Error: ${e.message}` }], isError: true };
  }
}

// ---------------------------------------------------------------- tools ----
const str = (description) => ({ type: 'string', description });
const int = (description) => ({ type: 'integer', description });

const TOOLS = [
  {
    name: 'run',
    title: 'Run command',
    description: 'Run a bash command on the WSL machine in a login shell (same PATH and tools as a terminal) and return combined stdout/stderr plus the exit code. '
      + 'Use it for git, builds, tests, package managers and anything else; to search, prefer the grep and glob tools. '
      + 'There is no stdin, so interactive programs wait until the timeout. '
      + 'Start long-running background jobs with their output redirected, e.g. nohup cmd > log 2>&1 &',
    inputSchema: {
      type: 'object',
      properties: {
        command: str('The bash command line to run.'),
        cwd: str('Working directory. Defaults to the home directory; ~ is allowed.'),
        timeout: int('Seconds before the command is killed. Default 120, max 1800.'),
      },
      required: ['command'],
    },
    annotations: { title: 'Run command', readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  },
  {
    name: 'read_file',
    title: 'Read file',
    description: 'Read a UTF-8 text file. For large files pass offset and limit (in lines).',
    inputSchema: {
      type: 'object',
      properties: { path: str('File path, absolute or relative to home; ~ is allowed.'), offset: int('First line to return, starting at 1.'), limit: int('Number of lines to return.') },
      required: ['path'],
    },
    annotations: { title: 'Read file', readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'write_file',
    title: 'Write file',
    description: 'Create or overwrite a file with the given content. Missing parent directories are created.',
    inputSchema: {
      type: 'object',
      properties: { path: str('File path, absolute or relative to home; ~ is allowed.'), content: str('The full new content of the file.') },
      required: ['path', 'content'],
    },
    annotations: { title: 'Write file', readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'edit_file',
    title: 'Edit file',
    description: 'Replace an exact piece of text in a file. old_string must match the file exactly, including whitespace and indentation, '
      + 'and must be unique in the file unless replace_all is true. Read the file first.',
    inputSchema: {
      type: 'object',
      properties: {
        path: str('File path, absolute or relative to home; ~ is allowed.'),
        old_string: str('The exact text to replace.'),
        new_string: str('The replacement text.'),
        replace_all: { type: 'boolean', description: 'Replace every occurrence instead of exactly one. Default false.' },
      },
      required: ['path', 'old_string', 'new_string'],
    },
    annotations: { title: 'Edit file', readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  },
  {
    name: 'list_dir',
    title: 'List directory',
    description: 'List a directory: subdirectories first (ending in /), then files with sizes and symlinks with targets. Hidden entries are included.',
    inputSchema: { type: 'object', properties: { path: str('Directory path. Defaults to the home directory; ~ is allowed.') } },
    annotations: { title: 'List directory', readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'grep',
    title: 'Search file contents',
    description: 'Search file contents with a regular expression (ripgrep), in a directory tree or a single file. '
      + 'Binary files, hidden files and anything listed in .gitignore are skipped unless hidden is true. '
      + 'Returns path:line:text lines; paths are relative to the searched directory.',
    inputSchema: {
      type: 'object',
      properties: {
        pattern: str('Regular expression to search for (Rust regex syntax, close to PCRE). With literal: true, plain text.'),
        path: str('File or directory to search. Defaults to the home directory; ~ is allowed. '
          + 'Prefer the specific project directory: the whole home directory can hold hundreds of thousands of files and takes much longer.'),
        glob: str('Only search files whose path matches this glob, e.g. *.py or src/**/*.{ts,tsx}.'),
        output: { type: 'string', enum: ['content', 'files', 'count'], description: 'content (default): matching lines with line numbers. files: only the paths of matching files. count: number of matching lines per file.' },
        context: int('Lines of context to show before and after each match (content output). Default 0, max 20.'),
        ignore_case: { type: 'boolean', description: 'Match case-insensitively. Default false.' },
        literal: { type: 'boolean', description: 'Treat pattern as plain text instead of a regular expression. Default false.' },
        hidden: { type: 'boolean', description: 'Also search hidden files and files ignored by .gitignore. Default false.' },
      },
      required: ['pattern'],
    },
    annotations: { title: 'Search file contents', readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'glob',
    title: 'Find files',
    description: 'Find files and directories whose path matches a glob pattern, newest first. Supports *, **, ?, [abc] and {a,b}. '
      + '* and ** skip names that start with a dot unless the pattern spells the dot out (e.g. **/.env). '
      + 'node_modules and .git are skipped unless the pattern names them.',
    inputSchema: {
      type: 'object',
      properties: {
        pattern: str('Glob relative to path, e.g. **/*.py, src/**/*.{ts,tsx} or *.md.'),
        path: str('Directory to search from. Defaults to the home directory; ~ is allowed.'),
      },
      required: ['pattern'],
    },
    annotations: { title: 'Find files', readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'open_project',
    title: 'Open project',
    description: 'Call this first when you start work on a codebase. Returns the project\'s instructions for coding agents '
      + '(CLAUDE.md, AGENTS.md, GEMINI.md from the project and its parent directories, with @imports inlined), git branch, '
      + 'uncommitted changes and recent commits, an overview of its files, build scripts, and project skills. Follow the instructions it returns.',
    inputSchema: {
      type: 'object',
      properties: { path: str('The project directory, or any directory inside it; ~ is allowed.') },
      required: ['path'],
    },
    annotations: { title: 'Open project', readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'skill',
    title: 'Use a skill',
    description: '', // built per request by toolList(): it carries the current skill catalog
    inputSchema: {
      type: 'object',
      properties: {
        name: str('Name of the skill to load. Leave it out to list the skills.'),
        project: str('A project directory, to also include the skills in its .claude/skills.'),
      },
    },
    annotations: { title: 'Use a skill', readOnlyHint: true, openWorldHint: false },
  },
];

const OUT_LIMIT = HEAD_KEEP + TAIL_KEEP;
const LIST_LIMIT = 1000;

// ---------------------------------------------------------------- skills ---
// Minimal YAML front matter: top-level "key: value" pairs, quoted values, > and | blocks,
// and plain values continued on indented lines. Nested maps are skipped.
function frontmatter(text) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text);
  if (!m) return { meta: {}, body: text };
  const meta = {};
  const lines = m[1].split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const kv = /^([A-Za-z0-9_-]+):[ \t]*(.*)$/.exec(lines[i]);
    if (!kv) continue;
    let v = kv[2].trim();
    if (!v) continue; // a nested map or an empty value
    const more = [];
    while (i + 1 < lines.length && (/^[ \t]/.test(lines[i + 1]) || (/^[>|]/.test(v) && !lines[i + 1].trim()))) more.push(lines[++i].trim());
    if (/^[>|][+-]?$/.test(v)) v = v[0] === '|' ? more.join('\n').trim() : more.join(' ');
    else {
      v = [v, ...more].join(' ');
      if (/^'.*'$/s.test(v)) v = v.slice(1, -1).replace(/''/g, "'");
      else if (/^".*"$/s.test(v)) v = v.slice(1, -1).replace(/\\(["\\])/g, '$1').replace(/\\n/g, '\n');
    }
    meta[kv[1]] = v.replace(/[ \t]+/g, ' ').trim();
  }
  return { meta, body: text.slice(m[0].length) };
}

// Skills in <dir>/<name>/SKILL.md; a project's .claude/skills come first and win on equal names.
async function listSkills(project) {
  const dirs = [...(project ? [path.join(project, '.claude', 'skills')] : []), ...SKILL_DIRS];
  const out = [];
  const seen = new Set();
  for (const base of dirs) {
    const names = (await fsp.readdir(base).catch(() => [])).filter((n) => !n.startsWith('.')).sort();
    for (const n of names) {
      const dir = path.join(base, n);
      const text = await fsp.readFile(path.join(dir, 'SKILL.md'), 'utf8').catch(() => null);
      if (text == null) continue;
      const { meta, body } = frontmatter(text);
      const name = meta.name || n;
      if (seen.has(name.toLowerCase())) continue;
      seen.add(name.toLowerCase());
      const firstLine = body.split('\n').find((l) => l.trim() && !l.startsWith('#')) || '';
      out.push({
        name, dir,
        description: (meta.description || firstLine).replace(/\s+/g, ' ').trim(),
        userOnly: meta['disable-model-invocation'] === 'true',
        project: Boolean(project) && base === dirs[0],
      });
    }
  }
  return out;
}

const cut = (s, n) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const catalog = (skills, width) => skills.map((s) => `- ${s.name}${s.project ? ' (project)' : ''}: ${cut(s.description || '(no description)', width)}`
  + (s.userOnly ? ' [only when the user asks for this skill by name]' : '')).join('\n');

async function toolList() {
  const skills = await listSkills();
  const description = 'Load a skill: tested instructions, and sometimes scripts and reference files, for a specific kind of task. '
    + 'When the task matches a skill below, call this with its name before you start, then follow what it says. '
    + 'Call it without a name for the current list; pass project to include a project\'s own skills.\n\n'
    + (skills.length ? `Skills:\n${catalog(skills, 300)}` : `No skills are installed yet (looked in ${SKILL_DIRS.join(', ')}).`);
  return TOOLS.map((t) => (t.name === 'skill' ? { ...t, description } : t));
}

// ---------------------------------------------------------------- projects -
const INSTRUCTION_FILES = ['CLAUDE.md', 'CLAUDE.local.md', '.claude/CLAUDE.md', 'AGENTS.md', 'GEMINI.md'];
const BUILD_FILES = ['package.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lock', 'bun.lockb', 'package-lock.json', 'deno.json',
  'pyproject.toml', 'requirements.txt', 'uv.lock', 'Cargo.toml', 'go.mod', 'Makefile', 'justfile', 'CMakeLists.txt',
  'pom.xml', 'build.gradle', 'build.gradle.kts', 'Dockerfile', 'docker-compose.yml', 'compose.yaml'];

const git = (args, cwd) => capture('git', args, cwd, 15);
const maskUrl = (s) => s.replace(/(\/\/)[^/@\s]+@/g, '$1***@'); // drop credentials from remote URLs

async function readText(f, max = 20_000) {
  const t = await fsp.readFile(f, 'utf8').catch(() => null);
  if (t == null || t.length <= max) return t;
  return `${t.slice(0, max)}\n… [${t.length - max} more characters: read_file ${f}]`;
}

// Inlines whole-line @path imports one level deep, as Claude Code does for CLAUDE.md.
async function inlineImports(text, dir, seen) {
  const out = [];
  for (const line of text.split('\n')) {
    const m = /^\s*@(\S+)\s*$/.exec(line);
    const f = m && !m[1].includes('://') ? path.resolve(dir, m[1].replace(/^~(?=\/)/, HOME)) : null;
    const real = f && (await fsp.realpath(f).catch(() => null));
    const t = real && !seen.has(real) ? await readText(real) : null;
    if (t == null) { out.push(line); continue; }
    seen.add(real);
    out.push(`<!-- imported from ${f} -->`, t.trimEnd(), `<!-- end of ${f} -->`);
  }
  return out.join('\n');
}

// Short overview of a file list: every file if few, else top-level files and file counts per directory.
function overview(files) {
  if (files.length <= 150) return files.sort().join('\n');
  const top = files.filter((f) => !f.includes('/')).sort();
  const dirs = new Map();
  for (const f of files) {
    const parts = f.split('/');
    if (parts.length < 2) continue;
    const key = parts.slice(0, Math.min(2, parts.length - 1)).join('/');
    dirs.set(key, (dirs.get(key) || 0) + 1);
  }
  const rows = [...dirs].sort((a, b) => a[0].localeCompare(b[0])).map(([d, n]) => `${d}/  (${n} file${n > 1 ? 's' : ''})`);
  return [...top.slice(0, 40), ...(top.length > 40 ? [`… ${top.length - 40} more top-level files`] : []),
    ...rows.slice(0, 120), ...(rows.length > 120 ? [`… ${rows.length - 120} more directories`] : [])].join('\n');
}

// Runs a program directly (no shell). Keeps up to OUT_LIMIT characters of stdout, cut at a line end.
function capture(cmd, args, cwd, secs = 60) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    const r = { code: null, out: '', err: '', truncated: false, timedOut: false };
    child.stdout.setEncoding('utf8').on('data', (d) => {
      if (r.truncated) return;
      r.out += d;
      if (r.out.length > OUT_LIMIT) {
        r.truncated = true;
        r.out = r.out.slice(0, r.out.lastIndexOf('\n', OUT_LIMIT) + 1 || OUT_LIMIT);
        child.kill('SIGKILL');
      }
    });
    child.stderr.setEncoding('utf8').on('data', (d) => { if (r.err.length < 4000) r.err += d; });
    const timer = setTimeout(() => { r.timedOut = true; child.kill('SIGKILL'); }, secs * 1000);
    child.on('error', (e) => { clearTimeout(timer); r.code = -1; r.err = e.message; resolve(r); });
    child.on('close', (code) => { clearTimeout(timer); r.code ??= code; resolve(r); });
  });
}

// ripgrep from the login-shell PATH (it often lives in ~/.cargo/bin), or '' to fall back to GNU grep.
let rgPath;
const findRg = () => (rgPath ??= new Promise((resolve) => {
  execFile('/bin/bash', ['-lc', 'command -v rg'], { timeout: 15_000 }, (e, out) => resolve(e ? '' : out.trim()));
}));

// Keeps the first HEAD_KEEP and last TAIL_KEEP characters of a stream.
function clip() {
  let head = '';
  let tail = '';
  let total = 0;
  return {
    push(s) {
      total += s.length;
      if (head.length < HEAD_KEEP) {
        const take = HEAD_KEEP - head.length;
        head += s.slice(0, take);
        s = s.slice(take);
      }
      tail += s;
      if (tail.length > 2 * TAIL_KEEP) tail = tail.slice(-TAIL_KEEP);
    },
    text() {
      const t = tail.slice(-TAIL_KEEP);
      const omitted = total - head.length - t.length;
      return head + (omitted > 0 ? `\n… [${omitted} characters omitted] …\n` : '') + t;
    },
  };
}

// Strip ANSI escapes and apply carriage-return overwrites (progress bars).
const clean = (s) => s
  .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[()][A-Z0-9]/g, '')
  .replace(/\r\n/g, '\n')
  .replace(/[^\n]*\r(?!\n)/g, '');

const human = (n) => (n < 1024 ? `${n} B` : n < 1 << 20 ? `${(n / 1024).toFixed(1)} KB` : n < 1 << 30 ? `${(n / (1 << 20)).toFixed(1)} MB` : `${(n / (1 << 30)).toFixed(1)} GB`);

const IMPL = {
  async run({ command, cwd, timeout }) {
    if (typeof command !== 'string' || !command.trim()) throw new Error('command is required');
    const secs = Math.min(Math.max(Number(timeout) || 120, 1), 1800);
    const dir = cwd ? expand(cwd) : HOME;
    if (!fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`working directory does not exist: ${dir}`);
    return new Promise((resolve) => {
      const child = spawn('/bin/bash', ['-lc', command], {
        cwd: dir,
        detached: true, // own process group, so a timeout kills the whole tree
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, TERM: 'dumb', NO_COLOR: '1', PAGER: 'cat', GIT_PAGER: 'cat', GIT_TERMINAL_PROMPT: '0', DEBIAN_FRONTEND: 'noninteractive' },
      });
      const out = clip();
      for (const s of [child.stdout, child.stderr]) {
        s.setEncoding('utf8');
        s.on('data', (d) => out.push(d));
      }
      const t0 = Date.now();
      let timedOut = false;
      let done = false;
      const timer = setTimeout(() => {
        timedOut = true;
        try { process.kill(-child.pid, 'SIGKILL'); } catch {}
      }, secs * 1000);
      const finish = (code, signal) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        const status = timedOut ? `killed after the ${secs}s timeout` : signal ? `killed by ${signal}` : `exit code ${code}`;
        const text = clean(out.text()).replace(/\n+$/, '');
        resolve({ text: `${text || '(no output)'}\n[${status}, ${((Date.now() - t0) / 1000).toFixed(1)}s]`, isError: timedOut });
      };
      child.on('error', (e) => { clearTimeout(timer); done = true; resolve({ text: `Failed to start: ${e.message}`, isError: true }); });
      child.on('close', finish);
      // A background job can keep the pipes open; don't wait for it past the shell's exit.
      child.on('exit', (code, signal) => setTimeout(() => finish(code, signal), 300));
    });
  },

  async read_file({ path: p, offset, limit }) {
    const f = expand(p);
    const st = await fsp.stat(f);
    if (st.isDirectory()) throw new Error(`${f} is a directory`);
    if (st.size > 50e6) throw new Error(`${f} is ${human(st.size)}; read parts of it with run (head, tail, sed -n)`);
    const buf = await fsp.readFile(f);
    if (buf.subarray(0, 8192).includes(0)) throw new Error(`${f} looks like a binary file (${human(st.size)})`);
    const lines = buf.toString('utf8').split('\n');
    const start = Math.max(Number(offset) || 1, 1) - 1;
    const end = limit ? Math.min(start + Math.max(Number(limit), 1), lines.length) : lines.length;
    let text = lines.slice(start, end).join('\n');
    let note = start > 0 || end < lines.length ? `[${f}: lines ${start + 1}-${end} of ${lines.length}]\n` : '';
    if (text.length > HEAD_KEEP + TAIL_KEEP) {
      text = text.slice(0, HEAD_KEEP + TAIL_KEEP);
      const shown = text.split('\n').length;
      note = `[${f}: lines ${start + 1}-${start + shown} of ${lines.length} (output limit); use offset/limit for the rest]\n`;
    }
    return note + text;
  },

  async write_file({ path: p, content }) {
    if (typeof content !== 'string') throw new Error('content must be a string');
    const f = expand(p);
    await fsp.mkdir(path.dirname(f), { recursive: true });
    await fsp.writeFile(f, content);
    return `Wrote ${human(Buffer.byteLength(content))} to ${f}`;
  },

  async edit_file({ path: p, old_string: a, new_string: b, replace_all: all }) {
    if (typeof a !== 'string' || !a) throw new Error('old_string must be a non-empty string');
    if (typeof b !== 'string') throw new Error('new_string must be a string');
    const f = expand(p);
    const text = await fsp.readFile(f, 'utf8');
    if (!text.includes(a) && text.includes('\r\n') && a.includes('\n')) { // CRLF file, LF edit
      a = a.replace(/\r?\n/g, '\r\n');
      b = b.replace(/\r?\n/g, '\r\n');
    }
    const n = text.split(a).length - 1;
    if (!n) throw new Error(`old_string was not found in ${f}`);
    if (n > 1 && !all) throw new Error(`old_string appears ${n} times in ${f}; include more surrounding text or set replace_all`);
    const i = text.indexOf(a);
    await fsp.writeFile(f, all ? text.split(a).join(b) : text.slice(0, i) + b + text.slice(i + a.length));
    const count = all ? n : 1;
    return `Edited ${f} (${count} replacement${count > 1 ? 's' : ''})`;
  },

  async list_dir({ path: p }) {
    const d = expand(p || '~');
    const entries = await fsp.readdir(d, { withFileTypes: true });
    const rows = await Promise.all(entries.map(async (e) => {
      const full = path.join(d, e.name);
      if (e.isSymbolicLink()) return [1, `${e.name} -> ${await fsp.readlink(full).catch(() => '?')}`];
      if (e.isDirectory()) return [0, `${e.name}/`];
      const st = await fsp.stat(full).catch(() => null);
      return [1, st ? `${e.name}  ${human(st.size)}` : e.name];
    }));
    rows.sort((x, y) => x[0] - y[0] || x[1].localeCompare(y[1]));
    const more = rows.length > LIST_LIMIT ? `\n… ${rows.length - LIST_LIMIT} more` : '';
    return `${d} (${rows.length} entries)\n${rows.slice(0, LIST_LIMIT).map((r) => r[1]).join('\n')}${more}`;
  },

  async grep({ pattern, path: p, glob, output, context, ignore_case: icase, literal, hidden }) {
    if (typeof pattern !== 'string' || !pattern) throw new Error('pattern is required');
    const target = expand(p || '~');
    const isDir = (await fsp.stat(target)).isDirectory();
    const mode = output === 'files' || output === 'count' ? output : 'content';
    const ctx = Math.min(Math.max(Math.trunc(Number(context)) || 0, 0), 20);
    const where = isDir ? '.' : path.basename(target); // run inside the directory: short relative paths
    const rg = await findRg();
    const args = rg
      ? ['--no-config', '--color=never', '--no-messages', '--with-filename', '--max-columns=500', '--max-columns-preview',
        ...(mode === 'content' ? ['--line-number', '--no-heading', ...(ctx ? ['--context', String(ctx)] : [])]
          : [mode === 'files' ? '--files-with-matches' : '--count']),
        ...(icase ? ['--ignore-case'] : []), ...(literal ? ['--fixed-strings'] : []),
        ...(hidden ? ['--hidden', '--no-ignore'] : []), ...(glob ? ['--glob', String(glob)] : []),
        '--regexp', pattern, '--', where]
      : ['-r', '-I', '-H', '-s', '--color=never', literal ? '-F' : '-E',
        ...(mode === 'content' ? ['-n', ...(ctx ? ['-C', String(ctx)] : [])] : [mode === 'files' ? '-l' : '-c']),
        ...(icase ? ['-i'] : []), ...(hidden ? [] : ['--exclude-dir=.?*', '--exclude=.?*', '--exclude-dir=node_modules']),
        ...(glob ? [`--include=${path.basename(String(glob))}`] : []),
        '-e', pattern, '--', where];
    const r = await capture(rg || 'grep', args, isDir ? target : path.dirname(target));
    let out = r.out.replace(/^\.\//gm, '');
    if (!rg && mode === 'count') out = out.split('\n').filter((l) => !/:0$/.test(l)).join('\n');
    out = out.replace(/\n+$/, '');
    if (!out) {
      if (r.timedOut) return { text: `The search found nothing in 60s and was stopped; narrow it with path or glob.`, isError: true };
      // 1 = no match; 2 with no message = only unreadable files (messages are suppressed)
      if (r.code === 0 || r.code === 1 || (r.code === 2 && !r.err.trim())) return `No matches for ${JSON.stringify(pattern)} in ${target}`;
      throw new Error(r.err.trim());
    }
    const notes = [
      r.truncated && `output cut at ${OUT_LIMIT} characters; narrow the search with path, glob or output: "files"`,
      r.timedOut && 'search stopped after 60s, so results are incomplete',
    ].filter(Boolean);
    return `${isDir ? `[${target}]\n` : ''}${out}${notes.length ? `\n[${notes.join('; ')}]` : ''}`;
  },

  async glob({ pattern, path: p }) {
    if (typeof pattern !== 'string' || !pattern) throw new Error('pattern is required');
    const base = expand(p || '~');
    if (!(await fsp.stat(base)).isDirectory()) throw new Error(`${base} is not a directory`);
    const skip = ['node_modules', '.git'].filter((d) => !pattern.includes(d));
    const it = fsp.glob(pattern, { cwd: base, exclude: (n) => skip.includes(path.basename(String(n))) })[Symbol.asyncIterator]();
    const hits = [];
    let stopped = '';
    let timer;
    const timeout = new Promise((resolve) => { timer = setTimeout(resolve, 30_000, 'timeout'); });
    try {
      for (;;) {
        const n = await Promise.race([it.next(), timeout]);
        if (n === 'timeout') { stopped = 'stopped after 30s'; break; }
        if (n.done) break;
        if (n.value.split(path.sep).some((s) => skip.includes(s))) continue; // exclude prunes descent, not top-level matches
        if (hits.push(n.value) >= 20_000) { stopped = 'stopped after 20000 matches'; break; }
      }
    } finally {
      clearTimeout(timer);
      it.return().catch(() => {});
    }
    if (!hits.length) return `No matches for ${pattern} in ${base}${stopped ? ` (${stopped})` : ''}`;
    const rows = await Promise.all(hits.map(async (m) => {
      const st = await fsp.stat(path.resolve(base, m)).catch(() => null);
      return { name: st?.isDirectory() ? `${m}/` : m, t: st?.mtimeMs ?? 0 };
    }));
    rows.sort((a, b) => b.t - a.t || a.name.localeCompare(b.name));
    const n = `${rows.length}${stopped ? '+' : ''}`;
    const more = rows.length > LIST_LIMIT ? `\n… ${rows.length - LIST_LIMIT} more; narrow the pattern` : '';
    return `[${base}: ${n} match${n === '1' ? '' : 'es'}, newest first${stopped ? `; ${stopped}` : ''}]\n`
      + `${rows.slice(0, LIST_LIMIT).map((r) => r.name).join('\n')}${more}`;
  },

  async open_project({ path: p }) {
    if (typeof p !== 'string' || !p.trim()) throw new Error('path is required');
    const dir = expand(p);
    if (!(await fsp.stat(dir)).isDirectory()) throw new Error(`${dir} is not a directory`);
    const top = await git(['rev-parse', '--show-toplevel'], dir);
    const isGit = top.code === 0 && top.out.trim() !== '';
    const root = isGit ? top.out.trim() : dir;
    const out = [`# Project ${root}${dir !== root ? ` (opened at ${path.relative(root, dir)})` : ''}`];

    // Instruction files from / down to the opened directory (this also picks up ~/.claude/CLAUDE.md).
    const chain = [];
    for (let d = dir; ; d = path.dirname(d)) { chain.unshift(d); if (d === path.dirname(d)) break; }
    const seen = new Set();
    const docs = [];
    for (const d of chain) {
      for (const name of INSTRUCTION_FILES) {
        const f = path.join(d, name);
        const real = await fsp.realpath(f).catch(() => null);
        if (!real || seen.has(real)) continue;
        seen.add(real);
        const t = await readText(real);
        if (t?.trim()) docs.push(`### ${f}\n${(await inlineImports(t, path.dirname(f), seen)).trim()}`);
      }
    }

    // Files: git's view (tracked + untracked, not ignored), else ripgrep's, else find.
    const rg = await findRg();
    const ls = isGit ? await git(['ls-files', '--cached', '--others', '--exclude-standard'], root)
      : rg ? await capture(rg, ['--files', '--no-config', '--no-messages', '.'], root, 20)
        : await capture('find', ['.', '-type', 'f', '-not', '-path', '*/.*', '-not', '-path', '*/node_modules/*'], root, 20);
    const files = [...new Set(ls.out.split('\n').filter(Boolean).map((f) => f.replace(/^\.\//, '')))];
    const nested = files.filter((f) => f.includes('/') && INSTRUCTION_FILES.some((n) => f.endsWith(`/${n}`)))
      .filter((f) => !seen.has(path.join(root, f)));

    out.push('', '## Instructions', docs.length ? docs.join('\n\n') : '(No CLAUDE.md, AGENTS.md or GEMINI.md found.)');
    if (nested.length) {
      out.push('', `More instruction files apply inside subdirectories; read the matching one before working there:\n${nested.slice(0, 30).join('\n')}`);
    }

    if (isGit) {
      const [st, log, rem] = await Promise.all([
        git(['status', '--short', '--branch'], root), git(['log', '--oneline', '-n', '8'], root), git(['remote', '-v'], root)]);
      const [branch = '', ...changes] = st.out.trimEnd().split('\n');
      const remotes = [...new Set(rem.out.split('\n').filter((l) => l.endsWith('(fetch)')).map((l) => maskUrl(l.replace(/\s+\(fetch\)$/, '').replace(/\s+/, ' '))))];
      out.push('', '## Git', `Branch: ${branch.replace(/^## /, '') || '(unknown)'}`);
      if (remotes.length) out.push(`Remotes: ${remotes.join('; ')}`);
      out.push(changes.length ? `Uncommitted changes (${changes.length}):\n${changes.slice(0, 40).join('\n')}${changes.length > 40 ? `\n… ${changes.length - 40} more` : ''}`
        : 'Working tree clean.');
      if (log.out.trim()) out.push(`Recent commits:\n${log.out.trim()}`);
    } else out.push('', '## Git', 'Not a git repository.');

    const builds = BUILD_FILES.filter((f) => files.includes(f) || fs.existsSync(path.join(root, f)));
    if (builds.length) {
      out.push('', '## Build files', builds.join(', '));
      let pkg = null;
      try { pkg = builds.includes('package.json') && JSON.parse(await fsp.readFile(path.join(root, 'package.json'), 'utf8')); } catch {}
      const scripts = Object.entries(pkg?.scripts || {});
      if (scripts.length) out.push(`package.json scripts:\n${scripts.slice(0, 25).map(([k, v]) => `  ${k}: ${cut(String(v), 150)}`).join('\n')}`);
    }

    out.push('', `## Files (${files.length}${ls.truncated ? '+' : ''}${isGit ? ', from git' : ''})`, files.length ? overview(files) : '(none)');

    const skills = (await listSkills(root)).filter((s) => s.project);
    if (skills.length) out.push('', '## Project skills', `Load with the skill tool (name, project: "${root}"):\n${catalog(skills, 300)}`);

    const text = out.join('\n');
    return text.length > OUT_LIMIT ? `${text.slice(0, OUT_LIMIT)}\n… [cut at ${OUT_LIMIT} characters]` : text;
  },

  async skill({ name, project }) {
    const proj = project ? expand(project) : null;
    const skills = await listSkills(proj);
    if (!name) {
      return skills.length ? `Skills (load one with skill(name)):\n${catalog(skills, 1000)}` : `No skills found in ${SKILL_DIRS.join(', ')}.`;
    }
    const want = String(name).trim().toLowerCase();
    const s = skills.find((x) => x.name.toLowerCase() === want) || skills.find((x) => path.basename(x.dir).toLowerCase() === want);
    if (!s) throw new Error(`No skill named "${name}". Available: ${skills.map((x) => x.name).join(', ') || 'none'}`);
    const { body } = frontmatter(await fsp.readFile(path.join(s.dir, 'SKILL.md'), 'utf8'));
    const entries = await fsp.readdir(s.dir, { recursive: true, withFileTypes: true }).catch(() => []);
    const files = entries.filter((e) => e.isFile())
      .map((e) => path.relative(s.dir, path.join(e.parentPath ?? e.path, e.name)))
      .filter((f) => f !== 'SKILL.md' && !f.split('/').some((x) => x.startsWith('.') || x === 'node_modules' || x === '__pycache__'))
      .sort();
    const list = files.length ? `\nFiles: ${files.slice(0, 60).join(', ')}${files.length > 60 ? `, … ${files.length - 60} more` : ''}` : '';
    const text = `# Skill: ${s.name}\nSkill directory: ${s.dir}\n`
      + `Relative paths in this skill are relative to that directory: read them with read_file, run its scripts with run.${list}\n\n${body.trim()}`;
    return text.length > OUT_LIMIT ? `${text.slice(0, OUT_LIMIT)}\n… [cut: read_file ${path.join(s.dir, 'SKILL.md')} with offset for the rest]` : text;
  },
};

// ---------------------------------------------------------------- server ---
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const p = url.pathname.replace(/\/+$/, '') || '/';
  const base = baseUrl(req);
  if (p !== '/authorize/poll') res.on('finish', () => log(req.method, p, res.statusCode));
  loadState();
  try {
    if (req.method === 'OPTIONS') { res.writeHead(204, CORS); return res.end(); }
    if (p === '/mcp') return await mcp(req, res, base);
    if (req.method === 'GET' && p.startsWith('/.well-known/oauth-protected-resource')) return send(res, 200, resourceMetadata(base));
    if (req.method === 'GET' && (p.startsWith('/.well-known/oauth-authorization-server') || p.startsWith('/.well-known/openid-configuration'))) {
      return send(res, 200, asMetadata(base));
    }
    if (req.method === 'POST' && p === '/register') return await register(req, res);
    if (req.method === 'GET' && p === '/authorize') return authorize(req, res, url);
    if (req.method === 'GET' && p === '/authorize/poll') return poll(res, url.searchParams.get('id'));
    if (req.method === 'GET' && p === '/authorize/deny') return deny(res, url.searchParams.get('id'));
    if (req.method === 'POST' && p === '/token') return await token(req, res);
    if (req.method === 'GET' && p === '/') return send(res, 200, 'wsl-mcp is running. MCP endpoint: /mcp\n');
    send(res, 404, { error: 'not_found' });
  } catch (e) {
    log(`${req.method} ${p} failed: ${e.message}`);
    if (!res.headersSent) {
      const parse = e instanceof SyntaxError;
      send(res, e.status || (parse ? 400 : 500), { error: parse ? 'invalid_request' : 'server_error', error_description: e.message });
    }
  }
});

function start() {
  for (const d of [PENDING_DIR, APPROVED_DIR]) fs.rmSync(d, { recursive: true, force: true });
  fs.mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });
  loadState();
  setInterval(() => {
    const t = now();
    for (const p of pending.values()) if (p.exp < t) dropPending(p);
    for (const [k, g] of codes) if (g.exp < t) codes.delete(k);
  }, 60_000).unref();
  server.listen(PORT, BIND, () => log(`wsl-mcp ${VERSION} listening on http://${BIND}:${PORT}/mcp`));
}

// ---------------------------------------------------------------- cli ------
function pendingRequests() {
  try {
    return fs.readdirSync(PENDING_DIR)
      .map((code) => ({ code, ...JSON.parse(fs.readFileSync(path.join(PENDING_DIR, code), 'utf8')) }))
      .filter((x) => x.exp > now());
  } catch { return []; }
}

function cli([cmd, arg]) {
  if (cmd === 'approve') {
    const code = String(arg || '').toUpperCase().replace(/[^A-Z0-9]/g, '').replace(/^(.{4})(.{4})$/, '$1-$2');
    const p = pendingRequests().find((x) => x.code === code);
    if (!p) {
      console.error(arg ? `No pending request with code ${arg}.` : 'Usage: wsl-mcp approve CODE');
      const l = pendingRequests();
      if (l.length) console.error(`Pending: ${l.map((x) => `${x.code} (${x.client})`).join(', ')}`);
      process.exit(1);
    }
    fs.mkdirSync(APPROVED_DIR, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(APPROVED_DIR, code), '');
    console.log(`Approved ${code} for ${p.client} (${p.redirect}).`);
  } else if (cmd === 'pending') {
    const l = pendingRequests();
    console.log(l.length ? l.map((x) => `${x.code}  ${x.client}  -> ${x.redirect}`).join('\n') : 'No pending requests.');
  } else if (cmd === 'clients') {
    loadState();
    const live = Object.values(state.tokens).filter((t) => t.exp > now());
    const rows = Object.values(state.clients).map((c) => {
      const n = live.filter((t) => t.client === c.id && t.type === 'refresh').length;
      const hosts = [...new Set(c.redirect_uris.map((u) => new URL(u).host))].join(', ');
      return `${c.name || c.id}  ${new Date(c.created * 1000).toISOString().slice(0, 16)}  ${n ? 'connected' : 'not connected'}  -> ${hosts}`;
    });
    console.log(rows.length ? rows.join('\n') : 'No clients.');
  } else if (cmd === 'revoke') {
    loadState();
    const n = Object.keys(state.clients).length;
    state.clients = {};
    state.tokens = {};
    saveState();
    console.log(`Revoked ${n} client(s) and all their tokens.`);
  } else {
    console.log('usage: wsl-mcp [approve CODE | pending | clients | revoke]   (no arguments: run the server)');
    process.exit(cmd ? 1 : 0);
  }
}

if (process.argv.length > 2) cli(process.argv.slice(2));
else start();
