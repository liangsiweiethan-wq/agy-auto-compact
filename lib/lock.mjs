import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, writeSync } from 'node:fs';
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
    const mtimeMs = statSync(lockPath).mtimeMs;
    return {
      pid: Number(parsed.pid),
      token: String(parsed.token || ''),
      startedAt: Number(parsed.startedAt || 0),
      heartbeatAt: Number(parsed.heartbeatAt || mtimeMs || 0),
    };
  } catch {
    return null;
  }
}

export function acquireSingleInstanceLock(
  dataDir,
  {
    lockFileName = 'runtime.lock.json',
    staleMs = 20_000,
    now = () => Date.now(),
    isPidAlive = defaultIsPidAlive,
    pid = process.pid,
  } = {},
) {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const lockPath = join(dataDir, lockFileName);
  const token = randomBytes(8).toString('hex');

  for (let attempt = 0; attempt < 3; attempt++) {
    const ts = now();
    const payload = JSON.stringify({ pid, token, startedAt: ts, heartbeatAt: ts }) + '\n';
    try {
      const fd = openSync(lockPath, 'wx', 0o600);
      try {
        writeSync(fd, payload, 0, 'utf8');
      } finally {
        closeSync(fd);
      }
      let released = false;
      return {
        acquired: true,
        lockPath,
        token,
        touch() {
          if (released) return false;
          try {
            const cur = readLockRecord(lockPath);
            if (!cur || cur.token !== token) return false;
            const nextTs = now();
            const tmpPath = join(dataDir, `.${lockFileName}.tmp.${pid}.${randomBytes(3).toString('hex')}`);
            writeFileSync(tmpPath, JSON.stringify({ pid, token, startedAt: cur.startedAt || ts, heartbeatAt: nextTs }) + '\n', { mode: 0o600 });
            renameSync(tmpPath, lockPath);
            return true;
          } catch {
            return false;
          }
        },
        release() {
          if (released) return;
          released = true;
          try {
            const cur = readLockRecord(lockPath);
            if (cur?.token === token) {
              rmSync(lockPath, { force: true });
            }
          } catch {}
        },
      };
    } catch (err) {
      if (err?.code !== 'EEXIST') {
        return { acquired: false, ownerPid: null, reason: String(err?.code || err?.message || 'lock-error') };
      }

      const existing = readLockRecord(lockPath);
      const alive = existing ? isPidAlive(existing.pid) : false;
      const ageMs = existing ? (now() - (existing.heartbeatAt || existing.startedAt || 0)) : staleMs + 1;
      const isStale = !existing || !alive || ageMs > staleMs;

      if (!isStale) {
        return { acquired: false, ownerPid: existing.pid, reason: 'already-running' };
      }

      // Recover stale lock without ever sending SIGTERM to an unverified PID.
      const trash = join(dataDir, `.${lockFileName}.stale.${randomBytes(4).toString('hex')}`);
      try {
        if (existsSync(lockPath)) renameSync(lockPath, trash);
      } catch {}
      try {
        rmSync(trash, { force: true });
      } catch {}
    }
  }

  const finalExisting = readLockRecord(lockPath);
  return { acquired: false, ownerPid: finalExisting?.pid || null, reason: 'lock-contention' };
}
