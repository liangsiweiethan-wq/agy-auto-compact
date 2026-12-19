import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import http from 'node:http';
import { join } from 'node:path';
import { resolveAppDataDir } from '../shared/config.mjs';
import { defaultIsPidAlive } from '../shared/lock.mjs';
import { isLoopbackUrl, safeErrorMessage } from '../shared/util.mjs';
import { isDeterministicPreAcceptError } from './transport-verify.mjs';

const MAX_RPC_BYTES = 32 * 1024 * 1024;
const SINGLE_FLIGHT_READ_METHODS = new Set([
  'GetAllCascadeTrajectories',
  'GetCascadeTrajectoryGeneratorMetadata',
  'GetCascadeTrajectorySteps',
]);

function readDaemonHubFiles(daemonDir, isPidAlive) {
  if (!daemonDir || !existsSync(daemonDir)) return [];
  const candidates = [];
  let entries = [];
  try {
    entries = readdirSync(daemonDir, { withFileTypes: true });
  } catch {
    return [];
  }
  for (const entry of entries) {
    if (!entry.isFile() || !/^hub_.*\.json$/i.test(entry.name)) continue;
    const file = join(daemonDir, entry.name);
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8'));
      const pid = Number(parsed?.pid);
      const httpPort = Number(parsed?.httpPort);
      const httpsPort = Number(parsed?.httpsPort);
      const csrfToken = typeof parsed?.csrfToken === 'string' ? parsed.csrfToken.trim() : '';
      if (!Number.isInteger(httpPort) || httpPort < 1 || httpPort > 65535 || !csrfToken) continue;
      if (!isPidAlive(pid)) continue;
      let mtimeMs = 0;
      try { mtimeMs = statSync(file).mtimeMs; } catch {}
      candidates.push({
        source: 'daemon-file',
        address: `127.0.0.1:${httpPort}`,
        httpPort,
        httpsPort: Number.isInteger(httpsPort) && httpsPort > 0 && httpsPort <= 65535 ? httpsPort : null,
        pid,
        lsVersion: String(parsed?.lsVersion || ''),
        csrfToken,
        mtimeMs,
      });
    } catch {}
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return candidates;
}

export function discoverLanguageServer({
  env = process.env,
  appDataDir = resolveAppDataDir({ env }),
  isPidAlive = defaultIsPidAlive,
} = {}) {
  const daemonDir = join(appDataDir, 'daemon');
  const liveHubs = readDaemonHubFiles(daemonDir, isPidAlive);
  const rawAddr = typeof env?.ANTIGRAVITY_LS_ADDRESS === 'string' ? env.ANTIGRAVITY_LS_ADDRESS.trim() : '';
  const rawToken = typeof env?.ANTIGRAVITY_CSRF_TOKEN === 'string' ? env.ANTIGRAVITY_CSRF_TOKEN.trim() : '';

  if (rawAddr && rawToken && isLoopbackUrl(`http://${rawAddr}`, { protocols: ['http:'] })) {
    let port = null;
    try {
      port = Number(new URL(`http://${rawAddr}`).port || 80);
    } catch {}
    const matched = liveHubs.find(h => h.httpPort === port) || liveHubs[0] || null;
    return {
      source: 'env',
      address: rawAddr,
      httpPort: port,
      httpsPort: matched?.httpsPort ?? null,
      pid: matched?.pid ?? null,
      lsVersion: matched?.lsVersion || '',
      csrfToken: rawToken,
    };
  }
  return liveHubs[0] || null;
}

function parseAddress(address) {
  const parsed = new URL(`http://${address}`);
  if (!isLoopbackUrl(parsed.href, { protocols: ['http:'] })) {
    throw new Error(`Refused non-loopback LanguageServer address: ${address}`);
  }
  return {
    hostname: parsed.hostname.replace(/^\[|\]$/g, ''),
    port: Number(parsed.port || 80),
  };
}

function httpPostJson(agent, address, path, headers, bodyText, timeoutMs) {
  const { hostname, port } = parseAddress(address);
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
      const err = Object.assign(new Error(`LS RPC timeout (${path})`), { code: 'ETIMEDOUT' });
      if (req) {
        try { req.destroy(err); } catch {}
      }
      finish(err);
    }, Math.max(1, Number(timeoutMs) || 5_000));

    req = http.request(
      {
        host: hostname,
        port,
        path,
        method: 'POST',
        agent,
        headers: {
          ...headers,
          'Content-Length': Buffer.byteLength(bodyText, 'utf8'),
        },
      },
      res => {
        const status = Number(res.statusCode || 0);
        if (status >= 300 && status < 400) {
          res.resume();
          finish(Object.assign(new Error(`Unexpected redirect (${status})`), { status }));
          return;
        }
        const chunks = [];
        let total = 0;
        res.on('data', chunk => {
          total += chunk.length;
          if (total > MAX_RPC_BYTES) {
            req.destroy(new Error('LS RPC response exceeded size cap'));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          if (status < 200 || status >= 300) {
            finish(Object.assign(new Error(`LS RPC ${status}: ${text.slice(0, 160)}`), { status }));
            return;
          }
          if (!text.trim()) {
            finish(null, {});
            return;
          }
          try {
            finish(null, JSON.parse(text));
          } catch (err) {
            finish(err);
          }
        });
        res.on('error', err => finish(err));
      },
    );

    req.on('error', err => finish(err));
    req.end(bodyText);
  });
}

export function createLsClient({
  env = process.env,
  appDataDir = resolveAppDataDir({ env }),
  isPidAlive = defaultIsPidAlive,
  defaultTimeoutMs = 5_000,
  discover = () => discoverLanguageServer({ env, appDataDir, isPidAlive }),
  transport = null,
} = {}) {
  const agent = transport ? null : new http.Agent({ keepAlive: true, maxSockets: 6 });
  let cachedInfo = discover();
  const inFlight = new Map();

  const ensureInfo = (forceRediscover = false) => {
    if (forceRediscover || !cachedInfo) {
      cachedInfo = discover();
    }
    return cachedInfo;
  };

  const rawCall = async (method, body = {}, { timeoutMs = defaultTimeoutMs, allowRetry = false } = {}) => {
    let info = ensureInfo(false);
    if (!info) {
      throw Object.assign(new Error('Language server unavailable'), { code: 'LS_UNAVAILABLE' });
    }
    const path = `/exa.language_server_pb.LanguageServerService/${method}`;
    const bodyText = JSON.stringify(body ?? {});
    const invoke = (targetInfo) => {
      const headers = {
        'Content-Type': 'application/json',
        'x-codeium-csrf-token': targetInfo.csrfToken,
      };
      return transport
        ? transport({ address: targetInfo.address, path, method, headers, body: body ?? {}, timeoutMs })
        : httpPostJson(agent, targetInfo.address, path, headers, bodyText, timeoutMs);
    };

    try {
      return await invoke(info);
    } catch (err) {
      if (allowRetry && SINGLE_FLIGHT_READ_METHODS.has(method) && (err?.code === 'ECONNREFUSED' || err?.code === 'ECONNRESET')) {
        const refreshed = ensureInfo(true);
        if (refreshed && (refreshed.address !== info.address || refreshed.csrfToken !== info.csrfToken)) {
          return invoke(refreshed);
        }
      }
      throw err;
    }
  };

  const call = (method, body = {}, opts = {}) => {
    if (!SINGLE_FLIGHT_READ_METHODS.has(method)) {
      return rawCall(method, body, { ...opts, allowRetry: false });
    }
    const cascadeId = typeof body?.cascadeId === 'string' ? body.cascadeId : '*';
    const serialized = JSON.stringify(body ?? {});
    const key = `${method}:${cascadeId}:${serialized}`;
    const existing = inFlight.get(key);
    if (existing) return existing;
    const promise = rawCall(method, body, { ...opts, allowRetry: true }).finally(() => {
      if (inFlight.get(key) === promise) inFlight.delete(key);
    });
    inFlight.set(key, promise);
    return promise;
  };

  return {
    getInfo() {
      const info = ensureInfo(false);
      return info
        ? {
            source: info.source,
            address: info.address,
            httpPort: info.httpPort,
            httpsPort: info.httpsPort,
            pid: info.pid,
            lsVersion: info.lsVersion,
          }
        : null;
    },
    rediscover() {
      cachedInfo = discover();
      return this.getInfo();
    },
    call,
    getAllCascadeTrajectories({ excludeSubtrajectories = true } = {}, opts = {}) {
      return call('GetAllCascadeTrajectories', { excludeSubtrajectories }, opts);
    },
    getCascadeTrajectoryGeneratorMetadata(
      { cascadeId, generatorMetadataOffset = 0, includeMessages = false },
      opts = {},
    ) {
      return call(
        'GetCascadeTrajectoryGeneratorMetadata',
        { cascadeId, generatorMetadataOffset, includeMessages },
        opts,
      );
    },
    getCascadeTrajectorySteps({ cascadeId, stepOffset = 0, trajectoryVerbosity, disableRehydration }, opts = {}) {
      const req = { cascadeId, stepOffset };
      if (trajectoryVerbosity !== undefined) req.trajectoryVerbosity = trajectoryVerbosity;
      if (disableRehydration !== undefined) req.disableRehydration = disableRehydration;
      return call('GetCascadeTrajectorySteps', req, opts);
    },
    sendUserCascadeMessage(payload, opts = {}) {
      return rawCall('SendUserCascadeMessage', payload, opts);
    },
    close() {
      inFlight.clear();
      try { agent?.destroy?.(); } catch {}
    },
  };
}

export async function extractCascadeConfigForMessage(lsClient, cascadeId, stepIndex, opts = {}) {
  if (!lsClient || !cascadeId || !Number.isInteger(stepIndex) || stepIndex < 0) {
    return { ok: false, cascadeConfig: null, reason: 'invalid-args', isPreAccept: false };
  }
  try {
    const res = await lsClient.getCascadeTrajectorySteps(
      { cascadeId, stepOffset: stepIndex },
      opts,
    );
    const steps = Array.isArray(res?.steps) ? res.steps : [];
    const target = steps[0];
    if (!target || typeof target !== 'object') {
      return { ok: false, cascadeConfig: null, reason: 'step-not-found', isPreAccept: false };
    }
    const userConfig = target.userInput?.userConfig || target.step?.value?.userConfig || null;
    if (!userConfig || typeof userConfig !== 'object') {
      return { ok: true, cascadeConfig: null, reason: 'no-user-config' };
    }
    return { ok: true, cascadeConfig: structuredClone(userConfig) };
  } catch (err) {
    return {
      ok: false,
      cascadeConfig: null,
      reason: err?.code ? String(err.code) : (Number.isInteger(err?.status) ? `http-${err.status}` : safeErrorMessage(err, 80)),
      isPreAccept: isDeterministicPreAcceptError(err),
    };
  }
}
