import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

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
  if (parsed.protocol !== 'ws:') return false;
  if (parsed.username || parsed.password) return false;
  if (parsed.search || parsed.hash) return false;
  if (!LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) return false;
  const portNum = parsed.port ? Number(parsed.port) : 80;
  if (!Number.isInteger(expectedPort) || portNum !== expectedPort) return false;
  if (allowBrowserEndpoint) {
    return parsed.pathname.startsWith('/devtools/browser/') || parsed.pathname.startsWith('/devtools/page/');
  }
  return parsed.pathname.startsWith('/devtools/page/');
}

export function isHubTarget(target) {
  if (!target || target.type !== 'page' || typeof target.webSocketDebuggerUrl !== 'string') return false;
  let parsed;
  try {
    parsed = new URL(String(target.url || ''));
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  if (!LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) return false;
  // Require an Antigravity Hub conversation/workspace route or title hint, or non-empty origin
  return parsed.pathname === '/' || parsed.pathname.startsWith('/c/') || /^\/[a-z0-9_-]/i.test(parsed.pathname);
}

export async function verifyAntigravityBrowser(port, { fetchImpl = fetch, timeoutMs = 2000 } = {}) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return { ok: false, reason: 'invalid-port' };
  }
  try {
    const res = await fetchImpl(`http://127.0.0.1:${port}/json/version`, {
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return { ok: false, reason: `http-${res.status}` };
    const info = await res.json();
    if (!info || typeof info !== 'object') return { ok: false, reason: 'invalid-version-json' };
    const browser = String(info.Browser || '');
    const ua = String(info['User-Agent'] || '');
    const looksElectronOrChrome = /chrome|electron|antigravity/i.test(browser) || /antigravity|electron/i.test(ua);
    if (!looksElectronOrChrome) return { ok: false, reason: 'unexpected-browser' };
    if (info.webSocketDebuggerUrl && !validateCdpWsUrl(info.webSocketDebuggerUrl, port, { allowBrowserEndpoint: true })) {
      return { ok: false, reason: 'invalid-browser-ws-url' };
    }
    return { ok: true, browser };
  } catch (err) {
    return { ok: false, reason: String(err?.message || err) };
  }
}

export async function listHubTargets(port, { fetchImpl = fetch, timeoutMs = 2500 } = {}) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return { ok: false, targets: [], error: 'invalid-port' };
  }
  try {
    const res = await fetchImpl(`http://127.0.0.1:${port}/json`, {
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return { ok: false, targets: [], error: `http-${res.status}` };
    const list = await res.json();
    if (!Array.isArray(list)) return { ok: false, targets: [], error: 'invalid-targets-json' };
    const targets = list.filter(t => isHubTarget(t) && validateCdpWsUrl(t.webSocketDebuggerUrl, port));
    return { ok: true, targets, error: '' };
  } catch (err) {
    return { ok: false, targets: [], error: String(err?.message || err) };
  }
}

export async function connectCdp(wsUrl, { expectedPort, onClose, onEvent, connectTimeoutMs = 3000, WebSocketImpl = WebSocket } = {}) {
  if (Number.isInteger(expectedPort) && !validateCdpWsUrl(wsUrl, expectedPort)) {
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
      if (msg.error) {
        entry.reject(new Error(msg.error.message || 'CDP command failed'));
      } else {
        entry.resolve(msg.result);
      }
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
