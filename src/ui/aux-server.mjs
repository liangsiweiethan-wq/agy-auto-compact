import { createHash, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ASSETS_DIR = join(HERE, 'assets');
const MAX_BODY_BYTES = 128 * 1024;
const PRELOAD_FALLBACK = '/* sidecar preload unavailable outside desktop host */\n';

const STATIC_ASSETS = new Map([
  ['/', { file: 'index.html', type: 'text/html; charset=utf-8' }],
  ['/index.html', { file: 'index.html', type: 'text/html; charset=utf-8' }],
  ['/app.css', { file: 'app.css', type: 'text/css; charset=utf-8' }],
  ['/app.js', { file: 'app.js', type: 'application/javascript; charset=utf-8' }],
]);

function sha256(text) {
  return createHash('sha256').update(String(text || ''), 'utf8').digest();
}

function tokensMatch(expected, candidate) {
  if (!expected || !candidate) return false;
  return timingSafeEqual(sha256(expected), sha256(candidate));
}

function resolvePreloadPath(env = process.env) {
  const candidates = [];
  if (env?.ANTIGRAVITY_APP_DATA_DIR) {
    candidates.push(join(String(env.ANTIGRAVITY_APP_DATA_DIR), 'lib', 'node_modules', 'sidecar_sdk', 'preload.js'));
  }
  candidates.push(join(homedir(), '.gemini', 'antigravity', 'lib', 'node_modules', 'sidecar_sdk', 'preload.js'));
  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  return '';
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', chunk => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        const err = new Error('body-too-large');
        err.statusCode = 413;
        reject(err);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) { resolve({}); return; }
      try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          const err = new Error('invalid-json-object');
          err.statusCode = 400;
          reject(err);
          return;
        }
        resolve(parsed);
      } catch {
        const err = new Error('invalid-json');
        err.statusCode = 400;
        reject(err);
      }
    });
    req.on('error', err => reject(err));
  });
}

function sendText(res, status, contentType, body) {
  res.writeHead(status, {
    'Content-Type': contentType,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
  });
  res.end(body);
}

function stripAuxConfig(cfg) {
  if (!cfg || typeof cfg !== 'object') return cfg;
  const { reanchorNote: _rn, reanchorFile: _rf, ...rest } = cfg;
  return rest;
}

function sanitizeAuxState(snap) {
  if (!snap || typeof snap !== 'object') return snap ?? {};
  return {
    ...snap,
    ...(snap.config ? { config: stripAuxConfig(snap.config) } : {}),
    ...(Array.isArray(snap.outbox)
      ? { outbox: snap.outbox.map(it => { if (!it || typeof it !== 'object') return it; const { lexicalJSON: _lj, ...rest } = it; return rest; }) }
      : {}),
  };
}

function sendJson(res, status, payload) {
  sendText(res, status, 'application/json; charset=utf-8', JSON.stringify(payload ?? {}));
}

function resolvePort(port, env) {
  if (port === null || port === false) return null;
  if (port !== undefined) {
    const n = Number(port);
    if (!Number.isInteger(n) || n < 0 || n > 65535) throw new RangeError(`invalid-port:${port}`);
    return n;
  }
  const rawEnv = env?.ANTIGRAVITY_SIDECAR_WEB_PORT;
  if (rawEnv === undefined || rawEnv === null || String(rawEnv).trim() === '') return 0;
  const n = Number(rawEnv);
  return Number.isInteger(n) && n >= 0 && n <= 65535 ? n : 0;
}

export async function startAuxServer({
  port,
  token,
  getState = async () => ({}),
  onAction = async () => ({ ok: false, reason: 'unhandled' }),
  onUpdateConfig = async () => ({ ok: false, reason: 'unhandled' }),
  onDoctor = async () => ({ ok: true }),
  env = process.env,
} = {}) {
  const bindPort = resolvePort(port, env);
  if (bindPort === null) {
    return { port: 0, close: async () => {} };
  }
  const cleanToken = String(token ?? env?.ANTIGRAVITY_SIDECAR_UI_TOKEN ?? '').trim();

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      const method = String(req.method || 'GET').toUpperCase();
      const path = url.pathname;

      if (path === '/preload.js' && method === 'GET') {
        const p = resolvePreloadPath(env);
        const js = p ? readFileSync(p, 'utf8') : PRELOAD_FALLBACK;
        sendText(res, 200, 'application/javascript; charset=utf-8', js);
        return;
      }

      const asset = method === 'GET' ? STATIC_ASSETS.get(path) : null;
      if (asset) {
        const body = readFileSync(join(ASSETS_DIR, asset.file), 'utf8');
        sendText(res, 200, asset.type, body);
        return;
      }

      if (path.startsWith('/api/')) {
        const headerTok = Array.isArray(req.headers['x-sidecar-token'])
          ? req.headers['x-sidecar-token'][0]
          : req.headers['x-sidecar-token'];
        const candidate = String(headerTok || url.searchParams.get('token') || '').trim();
        if (!tokensMatch(cleanToken, candidate)) {
          sendJson(res, 401, { error: 'unauthorized' });
          return;
        }

        if (method === 'OPTIONS') {
          res.writeHead(204, {
            'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
            'Access-Control-Allow-Headers': 'Content-Type, X-Sidecar-Token',
            'Cache-Control': 'no-store',
          });
          res.end();
          return;
        }

        if (path === '/api/state' && method === 'GET') {
          const snap = await getState();
          sendJson(res, 200, sanitizeAuxState(snap));
          return;
        }
        if (path === '/api/doctor' && method === 'GET') {
          const report = await onDoctor();
          sendJson(res, 200, report ?? { ok: true });
          return;
        }
        if (path === '/api/config' && method === 'POST') {
          const body = await readJsonBody(req);
          const result = await onUpdateConfig(body);
          const safeRes = result && typeof result === 'object' && result.config
            ? { ...result, config: stripAuxConfig(result.config) }
            : (result ?? { ok: true });
          const status = safeRes && safeRes.ok === false && Number.isInteger(safeRes.status) ? safeRes.status : 200;
          sendJson(res, status, safeRes);
          return;
        }
        if (path === '/api/action' && method === 'POST') {
          const body = await readJsonBody(req);
          if (typeof body.action !== 'string' || !body.action.trim()) {
            sendJson(res, 400, { ok: false, error: 'missing-action' });
            return;
          }
          const result = await onAction(body);
          const status = result && result.ok === false && Number.isInteger(result.status) ? result.status : 200;
          sendJson(res, status, result ?? { ok: true });
          return;
        }
        sendJson(res, 404, { error: 'not-found' });
        return;
      }

      sendJson(res, 404, { error: 'not-found' });
    } catch (err) {
      const code = Number.isInteger(err?.statusCode) ? err.statusCode : 500;
      sendJson(res, code, { ok: false, error: err?.message || 'internal-error' });
    }
  });

  await new Promise((resolve, reject) => {
    const onErr = err => {
      server.off('listening', onListen);
      reject(err);
    };
    const onListen = () => {
      server.off('error', onErr);
      resolve();
    };
    server.once('error', onErr);
    server.once('listening', onListen);
    server.listen(bindPort, '127.0.0.1');
  });

  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : bindPort;
  let closed = false;

  return {
    port: actualPort,
    close: async () => {
      if (closed) return;
      closed = true;
      server.closeAllConnections?.();
      await new Promise(resolve => server.close(() => resolve()));
    },
  };
}
