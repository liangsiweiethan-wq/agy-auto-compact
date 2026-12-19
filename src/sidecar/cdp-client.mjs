import { existsSync, readFileSync } from 'node:fs';
import http from 'node:http';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { isLoopbackUrl, LOOPBACK_HOSTS } from '../shared/util.mjs';

const MAX_CDP_JSON_BYTES = 4 * 1024 * 1024;
const loopbackAgent = new http.Agent({ keepAlive: true, maxSockets: 4 });

export function hasLoopbackProxyHazard(env = process.env) {
  if (String(env?.NODE_USE_ENV_PROXY || '') !== '1') return false;
  const proxyKeys = ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy'];
  const hasProxy = proxyKeys.some(k => typeof env[k] === 'string' && env[k].trim().length > 0);
  if (!hasProxy) return false;
  const noProxy = String(env.NO_PROXY || env.no_proxy || '')
    .split(',')
    .map(s => s.trim().toLowerCase())
    .filter(Boolean);
  return !(noProxy.includes('127.0.0.1') && (noProxy.includes('localhost') || noProxy.includes('*')));
}

export function loopbackHttpGetJson(port, pathname, timeoutMs = 2500) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let deadlineTimer = null;
    let req = null;
    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      if (deadlineTimer !== null) {
        clearTimeout(deadlineTimer);
        deadlineTimer = null;
      }
      if (err) reject(err);
      else resolve(val);
    };

    deadlineTimer = setTimeout(() => {
      const err = new Error(`CDP HTTP timeout (${pathname})`);
      if (req) {
        try { req.destroy(err); } catch {}
      }
      finish(err);
    }, Math.max(1, Number(timeoutMs) || 2500));

    req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: pathname,
        method: 'GET',
        agent: loopbackAgent,
        headers: { Accept: 'application/json' },
      },
      res => {
        const status = Number(res.statusCode || 0);
        if (status >= 300 && status < 400) {
          res.resume();
          finish(new Error(`Unexpected redirect (${status}) on loopback CDP endpoint`));
          return;
        }
        if (status < 200 || status >= 300) {
          res.resume();
          finish(new Error(`http-${status}`));
          return;
        }
        const chunks = [];
        let total = 0;
        res.on('data', chunk => {
          total += chunk.length;
          if (total > MAX_CDP_JSON_BYTES) {
            req.destroy(new Error('CDP JSON response exceeded size cap'));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          try {
            finish(null, JSON.parse(Buffer.concat(chunks).toString('utf8')));
          } catch (err) {
            finish(err);
          }
        });
        res.on('error', err => finish(err));
      },
    );

    req.on('error', err => finish(err));
    req.end();
  });
}

export function resolveDevToolsPortFile({ env = process.env, home = homedir(), platform = process.platform } = {}) {
  const explicit = env.ANTIGRAVITY_CDP_PORT_FILE || env.AGY_BROWSER_ACTIVE_PORT_FILE;
  if (typeof explicit === 'string' && explicit.trim()) return explicit.trim();
  const userDataDir = typeof env.ANTIGRAVITY_USER_DATA_DIR === 'string' && env.ANTIGRAVITY_USER_DATA_DIR.trim()
    ? env.ANTIGRAVITY_USER_DATA_DIR.trim()
    : platform === 'darwin'
      ? join(home, 'Library', 'Application Support', 'Antigravity')
      : platform === 'win32'
        ? join(env.APPDATA || join(home, 'AppData', 'Roaming'), 'Antigravity')
        : join(env.XDG_CONFIG_HOME || join(home, '.config'), 'Antigravity');
  return join(userDataDir, 'DevToolsActivePort');
}

export function readDevToolsPort(portFile = resolveDevToolsPortFile()) {
  if (!portFile || !existsSync(portFile)) return null;
  try {
    const firstLine = readFileSync(portFile, 'utf8').trim().split(/\r?\n/)[0] || '';
    const port = Number(firstLine.trim());
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
    return port;
  } catch {
    return null;
  }
}

export function validateCdpWsUrl(wsUrl, expectedPort, { allowBrowserEndpoint = false } = {}) {
  if (typeof wsUrl !== 'string' || !wsUrl.trim()) return false;
  let parsed;
  try {
    parsed = new URL(wsUrl.trim());
  } catch {
    return false;
  }
  if (parsed.protocol !== 'ws:' || parsed.username || parsed.password || parsed.search || parsed.hash) {
    return false;
  }
  if (!LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) return false;
  const portNum = parsed.port ? Number(parsed.port) : 80;
  if (!Number.isInteger(expectedPort) || portNum !== expectedPort) return false;
  if (allowBrowserEndpoint) {
    return parsed.pathname.startsWith('/devtools/browser/') || parsed.pathname.startsWith('/devtools/page/');
  }
  return parsed.pathname.startsWith('/devtools/page/');
}

export function isHubTarget(target, { lsHttpsPort = null, lsHttpPort = null, lsPorts = null } = {}) {
  if (!target || target.type !== 'page' || typeof target.webSocketDebuggerUrl !== 'string') return false;
  const rawUrl = String(target.url || '');
  if (!isLoopbackUrl(rawUrl, { protocols: ['http:', 'https:'] })) return false;
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  const isValidPort = p => Number.isInteger(p) && p > 0 && p <= 65535;
  const hasPortConstraint =
    (lsHttpsPort !== null && lsHttpsPort !== undefined) ||
    (lsHttpPort !== null && lsHttpPort !== undefined) ||
    (Array.isArray(lsPorts) && lsPorts.length > 0);
  if (hasPortConstraint) {
    const targetPort = parsed.port ? Number(parsed.port) : (parsed.protocol === 'https:' ? 443 : 80);
    const genericPorts = Array.isArray(lsPorts) ? lsPorts.filter(isValidPort) : [];
    const matched =
      (parsed.protocol === 'https:' && isValidPort(lsHttpsPort) && targetPort === lsHttpsPort) ||
      (parsed.protocol === 'http:' && isValidPort(lsHttpPort) && targetPort === lsHttpPort) ||
      genericPorts.includes(targetPort);
    if (!matched) return false;
  }
  const p = parsed.pathname;
  return p === '/' || p.startsWith('/c/') || p === '/workspace' || p.startsWith('/workspace/') || p === '/workbench' || p.startsWith('/workbench/');
}

export async function verifyAntigravityBrowser(port, { fetchImpl = null, timeoutMs = 2000 } = {}) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return { ok: false, reason: 'invalid-port' };
  }
  try {
    let info;
    if (fetchImpl) {
      const res = await fetchImpl(`http://127.0.0.1:${port}/json/version`, {
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) return { ok: false, reason: `http-${res.status}` };
      info = await res.json();
    } else {
      info = await loopbackHttpGetJson(port, '/json/version', timeoutMs);
    }
    if (!info || typeof info !== 'object') return { ok: false, reason: 'invalid-version-json' };
    const browser = String(info.Browser || '');
    const ua = String(info['User-Agent'] || '');
    if (!(/chrome|electron|antigravity/i.test(browser) || /antigravity|electron/i.test(ua))) {
      return { ok: false, reason: 'unexpected-browser' };
    }
    if (info.webSocketDebuggerUrl && !validateCdpWsUrl(info.webSocketDebuggerUrl, port, { allowBrowserEndpoint: true })) {
      return { ok: false, reason: 'invalid-browser-ws-url' };
    }
    return { ok: true, browser };
  } catch (err) {
    return { ok: false, reason: String(err?.message || err) };
  }
}

export async function listHubTargets(port, { fetchImpl = null, timeoutMs = 2500, lsHttpsPort = null, lsHttpPort = null, lsPorts = null } = {}) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return { ok: false, targets: [], error: 'invalid-port' };
  }
  try {
    let list;
    if (fetchImpl) {
      const res = await fetchImpl(`http://127.0.0.1:${port}/json`, {
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) return { ok: false, targets: [], error: `http-${res.status}` };
      list = await res.json();
    } else {
      list = await loopbackHttpGetJson(port, '/json', timeoutMs);
    }
    if (!Array.isArray(list)) return { ok: false, targets: [], error: 'invalid-targets-json' };
    const targets = list.filter(t => isHubTarget(t, { lsHttpsPort, lsHttpPort, lsPorts }) && validateCdpWsUrl(t.webSocketDebuggerUrl, port));
    return { ok: true, targets, error: '' };
  } catch (err) {
    return { ok: false, targets: [], error: String(err?.message || err) };
  }
}

export async function connectCdp(wsUrl, { expectedPort, onClose, onEvent, connectTimeoutMs = 3000, WebSocketImpl = WebSocket } = {}) {
  if (!Number.isInteger(expectedPort) || expectedPort < 1 || expectedPort > 65535 || !validateCdpWsUrl(wsUrl, expectedPort)) {
    throw new Error(`Refused untrusted CDP WebSocket URL: ${wsUrl}`);
  }
  const ws = new WebSocketImpl(wsUrl);
  let seq = 1;
  let closed = false;
  const pending = new Map();

  const rejectAll = err => {
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(err);
    }
    pending.clear();
  };

  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      try { ws.close(); } catch {}
      reject(new Error(`CDP connect timeout: ${wsUrl}`));
    }, connectTimeoutMs);

    const onOpen = () => {
      clearTimeout(timer);
      ws.removeEventListener('error', onErr);
      resolve();
    };
    const onErr = ev => {
      clearTimeout(timer);
      ws.removeEventListener('open', onOpen);
      reject(new Error(ev?.message || 'CDP WebSocket connection error'));
    };
    ws.addEventListener('open', onOpen, { once: true });
    ws.addEventListener('error', onErr, { once: true });
  });

  ws.addEventListener('message', ev => {
    let msg;
    try {
      msg = JSON.parse(typeof ev.data === 'string' ? ev.data : String(ev.data || ''));
    } catch {
      return;
    }
    if (!msg || typeof msg !== 'object') return;
    if (typeof msg.id === 'number') {
      const entry = pending.get(msg.id);
      if (!entry) return;
      pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.error) entry.reject(new Error(msg.error.message || 'CDP command failed'));
      else entry.resolve(msg.result);
      return;
    }
    if (typeof msg.method === 'string' && typeof onEvent === 'function') {
      try { onEvent(msg.method, msg.params || {}); } catch {}
    }
  });

  ws.addEventListener('close', () => {
    if (closed) return;
    closed = true;
    rejectAll(new Error('CDP socket closed'));
    try { onClose?.(); } catch {}
  });

  ws.addEventListener('error', () => {
    if (closed) return;
    closed = true;
    rejectAll(new Error('CDP socket error'));
    try { ws.close(); } catch {}
    try { onClose?.(); } catch {}
  });

  return {
    get closed() {
      return closed || ws.readyState >= WebSocketImpl.CLOSING;
    },
    send(method, params = {}, timeoutMs = 5000) {
      if (closed || ws.readyState !== WebSocketImpl.OPEN) {
        return Promise.reject(new Error('CDP socket is not open'));
      }
      const id = seq++;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`CDP command timeout (${method})`));
        }, timeoutMs);
        pending.set(id, { resolve, reject, timer });
        try {
          ws.send(JSON.stringify({ id, method, params }));
        } catch (err) {
          clearTimeout(timer);
          pending.delete(id);
          reject(err);
        }
      });
    },
    close() {
      if (closed) return;
      closed = true;
      rejectAll(new Error('CDP socket closed by client'));
      try { ws.close(); } catch {}
    },
  };
}
