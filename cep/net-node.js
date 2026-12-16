/* fetch() built on Node's http/https, for the CEP panel. Going through Node instead of the
 * panel's browser fetch avoids cross-origin limits (ComfyUI sends no CORS headers) and mixed
 * http/https rules. Supports what the plugin uses: method, headers, string/binary body, signal;
 * response.ok/status/headers.get()/text()/json()/arrayBuffer(). */

const http = require("http");
const https = require("https");
const { URL } = require("url");

const REDIRECTS = new Set([301, 302, 303, 307, 308]);

function toBuffer(body) {
  if (body == null) return null;
  if (typeof body === "string") return Buffer.from(body, "utf8");
  if (Buffer.isBuffer(body)) return body;
  if (body instanceof ArrayBuffer) return Buffer.from(body);
  if (ArrayBuffer.isView(body)) return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  throw new TypeError("Unsupported request body");
}

function makeResponse(res, buf, url) {
  const headers = res.headers || {};
  return {
    ok: res.statusCode >= 200 && res.statusCode < 300,
    status: res.statusCode,
    statusText: res.statusMessage || "",
    url,
    headers: { get: (name) => { const v = headers[String(name).toLowerCase()]; return v == null ? null : Array.isArray(v) ? v.join(", ") : String(v); } },
    text: async () => buf.toString("utf8"),
    json: async () => JSON.parse(buf.toString("utf8")),
    arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength),
  };
}

function requestOnce(url, init = {}, hops = 0) {
  return new Promise((resolve, reject) => {
    let target;
    try { target = new URL(String(url)); } catch { return reject(new TypeError(`Invalid URL: ${url}`)); }
    const lib = target.protocol === "https:" ? https : target.protocol === "http:" ? http : null;
    if (!lib) return reject(new TypeError(`Unsupported protocol: ${target.protocol}`));

    const method = String(init.method || "GET").toUpperCase();
    const body = toBuffer(init.body);
    const headers = { ...(init.headers || {}) };
    if (body && !Object.keys(headers).some((k) => k.toLowerCase() === "content-length")) headers["Content-Length"] = body.length;

    const signal = init.signal;
    const abortError = () => Object.assign(new Error("The request was cancelled"), { name: "AbortError" });
    if (signal && signal.aborted) return reject(abortError());

    const req = lib.request(target, { method, headers }, (res) => {
      if (REDIRECTS.has(res.statusCode) && res.headers.location && hops < 5) {
        res.resume();
        const next = new URL(res.headers.location, target).toString();
        const keep = res.statusCode === 307 || res.statusCode === 308;
        return resolve(nodeFetch(next, keep ? init : { ...init, method: "GET", body: undefined }, hops + 1));
      }
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve(makeResponse(res, Buffer.concat(chunks), target.toString())));
      res.on("error", reject);
    });
    req.on("error", (e) => reject(signal && signal.aborted ? abortError() : e));
    req.setTimeout(15 * 60 * 1000, () => req.destroy(new Error("The server took too long to respond")));
    if (signal && typeof signal.addEventListener === "function") signal.addEventListener("abort", () => req.destroy(abortError()));
    if (body) req.write(body);
    req.end();
  });
}

// "localhost", 127.0.0.1 and ::1 all mean this computer, but a program listens on only some of them,
// and older Node versions try just the first address "localhost" resolves to (often ::1, where
// Ollama and ComfyUI are not listening). A refused connection is tried again on the other spellings.
const LOOPBACK = ["localhost", "127.0.0.1", "[::1]"];
const REFUSED = new Set(["ECONNREFUSED", "EADDRNOTAVAIL", "EAFNOSUPPORT", "ENOTFOUND", "EAI_AGAIN", "ENETUNREACH", "EHOSTUNREACH"]);

async function nodeFetch(url, init = {}, hops = 0) {
  let target;
  try { target = new URL(String(url)); } catch { throw new TypeError(`Invalid URL: ${url}`); }
  if (!LOOPBACK.includes(target.hostname)) return requestOnce(url, init, hops);
  let first;
  for (const host of [target.hostname, ...LOOPBACK.filter((h) => h !== target.hostname)]) {
    const attempt = new URL(target.toString());
    attempt.hostname = host;
    try {
      return await requestOnce(attempt.toString(), init, hops);
    } catch (e) {
      if (!e || !REFUSED.has(e.code) || (init.signal && init.signal.aborted)) throw e;
      first = first || e;
    }
  }
  throw first;
}

/**
 * Download a large file to disk without holding it in memory. The bytes go to "<dest>.part", which
 * takes the file's name once it is complete; a .part left by an interrupted download is continued
 * from where it stopped (HTTP Range) instead of started over.
 * opts: { signal, onProgress(done, total), headers, idleMs }. Returns { bytes, resumed }.
 * An HTTP error carries its status in `.status`.
 */
function downloadFile(url, dest, opts = {}) {
  const fs = require("fs");
  const path = require("path");
  const part = `${dest}.part`;
  const abortError = () => Object.assign(new Error("The download was cancelled"), { name: "AbortError" });
  const { signal, onProgress } = opts;
  const idleMs = opts.idleMs || 90000;

  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) return reject(abortError());
    try { fs.mkdirSync(path.dirname(dest), { recursive: true }); } catch (e) { return reject(e); }
    let live = null; // the request in flight, so that a cancel reaches it
    let settled = false;
    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      if (signal && typeof signal.removeEventListener === "function") signal.removeEventListener("abort", onAbort);
      if (err) reject(err); else resolve(value);
    };
    function onAbort() { if (live) live.destroy(abortError()); else finish(abortError()); }
    if (signal && typeof signal.addEventListener === "function") signal.addEventListener("abort", onAbort);

    const attempt = (target, hops, fresh) => {
      let have = 0;
      if (!fresh) { try { have = fs.statSync(part).size; } catch { have = 0; } }
      let u;
      try { u = new URL(String(target)); } catch { return finish(new TypeError(`Invalid URL: ${target}`)); }
      const lib = u.protocol === "https:" ? https : u.protocol === "http:" ? http : null;
      if (!lib) return finish(new TypeError(`Unsupported protocol: ${u.protocol}`));
      const headers = { ...(opts.headers || {}), ...(have ? { Range: `bytes=${have}-` } : {}) };
      const req = lib.request(u, { method: "GET", headers }, (res) => {
        const status = res.statusCode;
        if (REDIRECTS.has(status) && res.headers.location && hops < 8) {
          res.resume();
          return attempt(new URL(res.headers.location, u).toString(), hops + 1, fresh);
        }
        // The server will not continue from there (the .part is of another file, or already whole): start over.
        if (status === 416 && have) { res.resume(); return attempt(target, hops, true); }
        if (status !== 200 && status !== 206) {
          res.resume();
          return finish(Object.assign(new Error(`HTTP ${status} from ${u.hostname}`), { status }));
        }
        const resumed = status === 206 && have > 0;
        const start = resumed ? have : 0;
        const length = Number(res.headers["content-length"]) || 0;
        const total = length ? start + length : 0;
        let done = start;
        let broken = false; // the transfer ended early: what was written stays a .part
        const out = fs.createWriteStream(part, { flags: resumed ? "a" : "w" });
        out.on("error", (e) => { req.destroy(e); finish(e); });
        res.on("data", (chunk) => { done += chunk.length; if (onProgress) { try { onProgress(done, total); } catch { /* a display problem never stops a download */ } } });
        res.on("error", (e) => { broken = true; out.end(() => finish(signal && signal.aborted ? abortError() : e)); });
        res.on("aborted", () => { broken = true; out.end(() => finish(signal && signal.aborted ? abortError() : new Error("The connection was lost"))); });
        res.pipe(out);
        out.on("finish", () => {
          if (settled || broken) return;
          if (total && done < total) return finish(new Error(`The connection was lost after ${done} of ${total} bytes`));
          try { fs.renameSync(part, dest); } catch (e) { return finish(e); }
          finish(null, { bytes: done, resumed });
        });
      });
      live = req;
      req.setTimeout(idleMs, () => req.destroy(new Error("The server stopped sending")));
      req.on("error", (e) => finish(signal && signal.aborted ? abortError() : e));
      req.end();
    };
    attempt(url, 0, false);
  });
}

module.exports = { nodeFetch, downloadFile };
