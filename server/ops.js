// Helpers for WhatsApp operations: structured logging, fail-fast timeouts and
// serialization. WhatsApp Web page evaluates can hang indefinitely (the promise
// inside the page never resolves), which previously surfaced only as a
// Puppeteer protocolTimeout minutes later with no app-side log lines at all.

// Mask a chat/number id for logs: keep only the last 4 digits and the domain
// suffix (@c.us, @lid, @g.us). Never log full numbers or message bodies.
export function maskId(id) {
  const s = String(id ?? '');
  const at = s.indexOf('@');
  const local = at >= 0 ? s.slice(0, at) : s;
  const domain = at >= 0 ? s.slice(at) : '';
  const digits = local.replace(/\D/g, '');
  const tail = digits.slice(-4);
  return `***${tail}${domain}`;
}

export function logOp(event, fields = {}) {
  try {
    console.error(`[MuseWhats][op] ${JSON.stringify({ ts: new Date().toISOString(), event, ...fields })}`);
  } catch {
    console.error(`[MuseWhats][op] ${event}`);
  }
}

export class OpTimeoutError extends Error {
  constructor(label, ms) {
    super(`${label} timed out after ${ms}ms`);
    this.name = 'OpTimeoutError';
    this.label = label;
    this.timeoutMs = ms;
  }
}

// Race a promise (or async fn) against a timeout so callers fail fast with a
// clear, labelled error. Note the underlying work may still be running after
// the timeout fires; callers that must not overlap work should serialize the
// underlying promise itself (see createMutex + runWaOp in index.js).
export function withTimeout(promiseOrFn, ms, label) {
  const promise = typeof promiseOrFn === 'function'
    ? Promise.resolve().then(promiseOrFn)
    : Promise.resolve(promiseOrFn);
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new OpTimeoutError(label, ms)), ms);
    timer.unref?.();
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

// Simple FIFO mutex: functions passed to run() execute one at a time, in
// order, even if an earlier caller has already timed out waiting for its
// result. This prevents overlapping WhatsApp Web evaluates from piling onto
// an already-hung page.
export function createMutex() {
  let tail = Promise.resolve();
  let queued = 0;
  return {
    get queued() { return queued; },
    run(fn) {
      queued += 1;
      const result = tail.then(async () => {
        queued -= 1;
        return fn();
      });
      // Keep the chain alive regardless of individual failures.
      tail = result.then(() => {}, () => {});
      return result;
    }
  };
}
