import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';

export function defaultIsPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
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

function writeLockRecordAtomic(dataDir, lockPath, record) {
  const tmpPath = join(dataDir, `.${record.lockFileName}.tmp.${record.pid}.${randomBytes(4).toString('hex')}`);
  writeFileSync(
    tmpPath,
    JSON.stringify({
      pid: record.pid,
      token: record.token,
      startedAt: record.startedAt,
      heartbeatAt: record.heartbeatAt,
    }) + '\n',
    { mode: 0o600 },
  );
  try {
    renameSync(tmpPath, lockPath);
  } catch (err) {
    try { rmSync(tmpPath, { force: true }); } catch {}
    throw err;
  }
}

function withGuardDir(guardDir, guardStaleMs, fn) {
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
        if ((Date.now() - st.mtimeMs) > guardStaleMs) {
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
    now = () => Date.now(),
    isPidAlive = defaultIsPidAlive,
    pid = process.pid,
  } = {},
) {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const lockPath = join(dataDir, lockFileName);
  const guardDir = join(dataDir, `.${lockFileName}.acquire.lock`);
  const token = randomBytes(8).toString('hex');

  const guarded = withGuardDir(guardDir, guardStaleMs, () => {
    const ts = now();
    const existing = existsSync(lockPath) ? readLockRecord(lockPath) : null;
    if (existing) {
      const alive = isPidAlive(existing.pid);
      const ageMs = ts - (existing.heartbeatAt || existing.startedAt || 0);
      const isStale = !alive || ageMs > staleMs;
      if (!isStale) {
        return { acquired: false, ownerPid: existing.pid, reason: 'already-running' };
      }
    }

    writeLockRecordAtomic(dataDir, lockPath, {
      lockFileName,
      pid,
      token,
      startedAt: ts,
      heartbeatAt: ts,
    });

    let released = false;
    let lost = false;
    return {
      acquired: true,
      lockPath,
      token,
      get lost() {
        return lost;
      },
      touch() {
        if (released || lost) return false;
        const res = withGuardDir(guardDir, guardStaleMs, () => {
          const cur = readLockRecord(lockPath);
          if (!cur || cur.token !== token) {
            lost = true;
            return false;
          }
          const nextTs = now();
          writeLockRecordAtomic(dataDir, lockPath, {
            lockFileName,
            pid,
            token,
            startedAt: cur.startedAt || ts,
            heartbeatAt: nextTs,
          });
          return true;
        });
        return res.ok ? Boolean(res.value) : false;
      },
      release() {
        if (released) return;
        released = true;
        withGuardDir(guardDir, guardStaleMs, () => {
          const cur = readLockRecord(lockPath);
          if (cur?.token === token) {
            rmSync(lockPath, { force: true });
          }
        });
      },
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
