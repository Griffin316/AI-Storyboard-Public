/* Network helpers: cancellation and retry with backoff. */

const { sleep } = require("./util.js");

class CancelledError extends Error {
  constructor(message = "Cancelled") { super(message); this.name = "CancelledError"; this.cancelled = true; }
}

const isCancel = (e) => !!e && (e.cancelled === true || e.name === "AbortError");

/**
 * A cancel handle that works with or without AbortController (UXP support varies):
 * { signal, cancel(), aborted, onCancel(fn) }. `signal` is passed to fetch when available.
 */
function makeCancel() {
  const ac = typeof AbortController !== "undefined" ? new AbortController() : null;
  const hooks = [];
  const handle = {
    aborted: false,
    signal: ac ? ac.signal : undefined,
    onCancel(fn) { if (handle.aborted) fn(); else hooks.push(fn); },
    cancel() {
      if (handle.aborted) return;
      handle.aborted = true;
      try { ac?.abort(); } catch { /* ignore */ }
      for (const fn of hooks.splice(0)) { try { fn(); } catch { /* ignore */ } }
    },
    check() { if (handle.aborted) throw new CancelledError(); },
  };
  return handle;
}

const RETRY_STATUS = new Set([408, 425, 429, 500, 502, 503, 504, 529]);

function retryAfterMs(res) {
  const h = res.headers && typeof res.headers.get === "function" ? res.headers.get("retry-after") : null;
  if (!h) return null;
  const secs = Number(h);
  if (Number.isFinite(secs)) return secs * 1000;
  const date = Date.parse(h);
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : null;
}

/**
 * Wrap fetch: retries rate limits, overload/5xx and network failures with exponential backoff
 * (honouring Retry-After), and stops immediately when `cancel` fires.
 * `retryPost: false` limits retries to GET requests (for non-idempotent local queues).
 * A single request can opt out with `retry: false` in its init.
 */
function retryingFetch(fetchFn, { retries = 4, baseMs = 1500, maxMs = 30000, cancel, log = () => {}, retryPost = true, wait = sleep } = {}) {
  return async (url, { retry, ...init } = {}) => {
    const method = String(init.method || "GET").toUpperCase();
    const canRetry = retry !== false && (retryPost || method === "GET"); // `retry: false` on a request = one attempt only
    for (let attempt = 0; ; attempt++) {
      cancel?.check();
      let res, err;
      try {
        res = await fetchFn(url, { ...init, signal: init.signal || cancel?.signal });
      } catch (e) {
        if (cancel?.aborted || isCancel(e)) throw new CancelledError();
        err = e;
      }
      const retryable = err ? true : RETRY_STATUS.has(res.status);
      if (!retryable || !canRetry || attempt >= retries) {
        if (err) throw err;
        return res;
      }
      const delay = Math.min(maxMs, retryAfterMs(res || {}) ?? baseMs * 2 ** attempt * (0.75 + Math.random() * 0.5));
      log(`${err ? `Network error (${err.message})` : `HTTP ${res.status}`} from ${String(url).split("/")[2] || url}; retry ${attempt + 1}/${retries} in ${(delay / 1000).toFixed(1)}s`);
      await wait(delay);
    }
  };
}

module.exports = { CancelledError, isCancel, makeCancel, retryingFetch, retryAfterMs };
