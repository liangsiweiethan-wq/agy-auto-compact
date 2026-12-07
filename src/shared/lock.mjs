import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { createDefaultClock, writeFileAtomic } from './util.mjs';

export function defaultIsPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM' || err?.code === 'EACCES';
  }
}

function readLockRecord(lockPath) {
  try {
    const raw = readFileSync(lockPath, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    const pid = Number(parsed.pid);
    const token = String(parsed.token || '');
    if (!Number.isInteger(pid) || pid <= 0 || !token) return null;
    const mtimeMs = statSync(lockPath).mtimeMs;
    return {
      pid,
      token,
      startedAt: Number(parsed.startedAt || 0),
      heartbeatAt: Number(parsed.heartbeatAt || mtimeMs || 0),
    };
  } catch {
    return null;
  }
}

function withGuardDir(guardDir, guardStaleMs, nowFn, fn) {
  for (let attempt = 0; attempt < 4; attempt++) {
    let guardHeld = false;
    try {
      mkdirSync(guardDir, { mode: 0o700 });
      guardHeld = true;
    } catch (err) {
      if (err?.code !== 'EEXIST') {
        return { ok: false, reason: String(err?.code || err?.message || 'lock-io-error') };
      }
      try {
        const st = statSync(guardDir);
        if ((nowFn() - st.mtimeMs) > guardStaleMs) {
          rmSync(guardDir, { recursive: true, force: true });
        }
      } catch {}
      continue;
    }
    try {
      return { ok: true, value: fn() };
    } catch (err) {
      return { ok: false, reason: String(err?.code || err?.message || 'lock-io-error') };
    } finally {
      if (guardHeld) {
        try { rmSync(guardDir, { recursive: true, force: true }); } catch {}
      }
    }
  }
  return { ok: false, reason: 'lock-contention' };
}

export function acquireSingleInstanceLock(
  dataDir,
  {
    lockFileName = 'runtime.lock.json',
    staleMs = 20_000,
    guardStaleMs = 5_000,
    heartbeatIntervalMs = 5_000,
    maxTouchFailures = 3,
    autoHeartbeat = false,
    onLockLost = null,
    clock = createDefaultClock(),
    now = null,
    isPidAlive = defaultIsPidAlive,
    pid = process.pid,
  } = {},
) {
  const nowFn = typeof now === 'function' ? now : () => clock.now();
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const lockPath = join(dataDir, lockFileName);
  const guardDir = join(dataDir, `.${lockFileName}.acquire.lock`);
  const token = randomBytes(8).toString('hex');

  const guarded = withGuardDir(guardDir, guardStaleMs, nowFn, () => {
    const ts = nowFn();
    const existing = existsSync(lockPath) ? readLockRecord(lockPath) : null;
    if (existing) {
      const alive = isPidAlive(existing.pid);
      const ageMs = ts - (existing.heartbeatAt || existing.startedAt || 0);
      if (alive && ageMs <= staleMs) {
        return { acquired: false, ownerPid: existing.pid, reason: 'already-running' };
      }
    }

    writeFileAtomic(
      lockPath,
      JSON.stringify({ pid, token, startedAt: ts, heartbeatAt: ts }) + '\n',
      0o600,
    );

    let released = false;
    let lost = false;
    let heartbeatTimer = null;
    let consecutiveFailures = 0;

    const touch = () => {
      if (released || lost) return false;
      const res = withGuardDir(guardDir, guardStaleMs, nowFn, () => {
        const cur = readLockRecord(lockPath);
        if (!cur || cur.token !== token) {
          lost = true;
          return false;
        }
        const nextTs = nowFn();
        writeFileAtomic(
          lockPath,
          JSON.stringify({
            pid,
            token,
            startedAt: cur.startedAt || ts,
            heartbeatAt: nextTs,
          }) + '\n',
          0o600,
        );
        return true;
      });
      return res.ok ? Boolean(res.value) : false;
    };

    const stopHeartbeat = () => {
      if (heartbeatTimer !== null) {
        clock.clearInterval(heartbeatTimer);
        heartbeatTimer = null;
      }
    };

    const startHeartbeat = () => {
      if (released || lost || heartbeatTimer !== null) return;
      const interval = Math.max(250, Number(heartbeatIntervalMs) || 5_000);
      const handle = clock.setInterval(() => {
        if (released || lost) {
          stopHeartbeat();
          return;
        }
        if (touch()) {
          consecutiveFailures = 0;
          return;
        }
        if (lost) {
          stopHeartbeat();
          onLockLost?.('lock-lost');
          return;
        }
        consecutiveFailures += 1;
        if (consecutiveFailures >= maxTouchFailures) {
          stopHeartbeat();
          onLockLost?.('lock-touch-failed');
        }
      }, interval);
      if (handle && typeof handle.unref === 'function') {
        handle.unref();
      }
      heartbeatTimer = handle;
    };

    const release = () => {
      if (released) return;
      released = true;
      stopHeartbeat();
      withGuardDir(guardDir, guardStaleMs, nowFn, () => {
        const cur = readLockRecord(lockPath);
        if (cur?.token === token) {
          rmSync(lockPath, { force: true });
        }
      });
    };

    if (autoHeartbeat) {
      startHeartbeat();
    }

    return {
      acquired: true,
      lockPath,
      token,
      get lost() {
        return lost;
      },
      get heartbeatActive() {
        return heartbeatTimer !== null;
      },
      get consecutiveFailures() {
        return consecutiveFailures;
      },
      touch,
      startHeartbeat,
      stopHeartbeat,
      release,
    };
  });

  if (!guarded.ok) {
    const finalExisting = guarded.reason === 'lock-contention' ? readLockRecord(lockPath) : null;
    return {
      acquired: false,
      ownerPid: finalExisting?.pid || null,
      reason: guarded.reason,
    };
  }
  return guarded.value;
}
