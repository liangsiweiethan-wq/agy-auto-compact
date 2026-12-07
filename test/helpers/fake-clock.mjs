export function createFakeClock(initialNow = 1_700_000_000_000) {
  let currentNow = initialNow;
  let nextId = 1;
  const timers = new Map();

  function now() {
    return currentNow;
  }

  function schedule(fn, delayMs = 0, intervalMs = null) {
    const id = nextId++;
    const wait = Math.max(0, Number.isFinite(Number(delayMs)) ? Number(delayMs) : 0);
    timers.set(id, {
      id,
      fn,
      at: currentNow + wait,
      intervalMs,
      cleared: false,
    });
    return id;
  }

  function setTimeout(fn, delayMs = 0) {
    return schedule(fn, delayMs, null);
  }

  function clearTimeout(id) {
    const entry = timers.get(id);
    if (entry) {
      entry.cleared = true;
      timers.delete(id);
    }
  }

  function setInterval(fn, intervalMs = 0) {
    const wait = Math.max(1, Number.isFinite(Number(intervalMs)) ? Number(intervalMs) : 1);
    return schedule(fn, wait, wait);
  }

  function clearInterval(id) {
    clearTimeout(id);
  }

  function nextDueTimer(targetNow) {
    let best = null;
    for (const entry of timers.values()) {
      if (entry.cleared || entry.at > targetNow) continue;
      if (!best || entry.at < best.at || (entry.at === best.at && entry.id < best.id)) {
        best = entry;
      }
    }
    return best;
  }

  function fireEntry(entry) {
    if (entry.intervalMs != null && !entry.cleared) {
      entry.at = currentNow + entry.intervalMs;
    } else {
      timers.delete(entry.id);
    }
    entry.fn();
  }

  function advanceBy(ms) {
    const delta = Math.max(0, Number(ms) || 0);
    const targetNow = currentNow + delta;
    while (true) {
      const next = nextDueTimer(targetNow);
      if (!next) break;
      currentNow = Math.max(currentNow, next.at);
      fireEntry(next);
    }
    currentNow = targetNow;
    return currentNow;
  }

  async function flushMicrotasks(turns = 6) {
    for (let i = 0; i < turns; i += 1) {
      await Promise.resolve();
    }
  }

  async function advanceAsync(ms, microtaskTurns = 4) {
    const delta = Math.max(0, Number(ms) || 0);
    const targetNow = currentNow + delta;
    await flushMicrotasks(microtaskTurns);
    while (true) {
      const next = nextDueTimer(targetNow);
      if (!next) break;
      currentNow = Math.max(currentNow, next.at);
      fireEntry(next);
      await flushMicrotasks(microtaskTurns);
    }
    currentNow = targetNow;
    await flushMicrotasks(microtaskTurns);
    return currentNow;
  }

  function pendingCount() {
    return timers.size;
  }

  return {
    now,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    advanceBy,
    advanceAsync,
    flushMicrotasks,
    pendingCount,
  };
}
