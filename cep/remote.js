/* Phone remote: a small web server in the CEP panel, so a phone on the same network (or on Tailscale)
 * can talk to the assistant, follow what is being made, press the main buttons and watch the videos.
 *
 * - GET  /                 the phone page (it holds nothing until the phone is paired)
 * - POST /api/pair         { code, name } → { token }: the 6-digit code shown under Settings, Phone remote
 * - GET  /api/state        what the panel shows: jobs, the chat, what was made, the videos
 * - POST /api/ask          { text, pictures? }: a message to the assistant, with pictures uploaded before
 * - POST /api/upload       { mime, data }: a picture for the assistant (base64), kept in the story folder; or the
 *                          bytes of a picture or sound of the user's own (application/octet-stream, with
 *                          ?purpose=own&mime=…&name=…&duration=…), kept in uploads/ → { file, duration }
 * - POST /api/approve      { ok }: the answer to the assistant's question
 * - POST /api/action       { name }: one of the panel's buttons the remote is allowed to press
 * - GET  /media?f=…&t=…    a picture or video of the story folder, with byte ranges (phones seek in videos)
 * - GET  /panel, /panel.css the panel's own tabs on the phone (Script, Shots, Cast, Locations, Score, Publish)
 * - GET  /api/view?tab=…   one tab, drawn by the panel as it draws it on the PC
 * - POST /api/do           { action, data }: a button of that tab, pressed on the PC's panel
 * - POST /api/bind         { bind, value, checked, type }: a field of that tab, changed
 *
 * A phone is paired once: it trades the code for a long token, kept in the phone's browser. Only a hash of
 * each token is kept on the PC (with the API keys, never in the story folder). Five wrong codes in a row
 * and the code is replaced. Files outside the story folder are never served, except a rendered film the
 * user chose from elsewhere, which the panel names. */

const http = require("http");
const fs = require("fs");
const path = require("path");
const os = require("os");
const crypto = require("crypto");

const MEDIA = {
  ".mp4": "video/mp4", ".m4v": "video/mp4", ".mov": "video/quicktime", ".webm": "video/webm",
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp",
  ".wav": "audio/wav", ".mp3": "audio/mpeg",
};
const CODE_MS = 10 * 60 * 1000;
const MAX_TRIES = 5;

const sha = (s) => crypto.createHash("sha256").update(String(s)).digest("hex");

/** The panel's stylesheets (styles.css and the CEP polish on top), for its tabs on the phone. */
let cssCache = "";
function panelCss() {
  if (!cssCache) {
    const read = (f) => { try { return fs.readFileSync(path.join(__dirname, f), "utf8"); } catch { return ""; } };
    cssCache = `${read("../styles.css")}\n${read("theme.css")}`;
  }
  return cssCache;
}

/** The computer's addresses a phone can reach: [{ address, kind: "Tailscale" | "network" }]. */
function addresses(ifaces = os.networkInterfaces()) {
  const out = [];
  for (const [name, list] of Object.entries(ifaces || {})) {
    for (const a of list || []) {
      if (!a || a.internal || (a.family !== "IPv4" && a.family !== 4)) continue;
      if (/^169\.254\./.test(a.address)) continue; // no network behind it
      const [p, q] = a.address.split(".").map(Number);
      const tailscale = p === 100 && q >= 64 && q <= 127 || /tailscale/i.test(name);
      out.push({ address: a.address, kind: tailscale ? "Tailscale" : "network", name });
    }
  }
  // The home network first; Tailscale after.
  return out.sort((x, y) => (x.kind === y.kind ? 0 : x.kind === "network" ? -1 : 1));
}

/**
 * opts: {
 *   page: () => html, getState: () => object, onAsk(text), onApprove(ok), onAction(name, body) → { ok, message },
 *   root: () => absolute story folder ("" when none), extraFiles: () => [absolute files that may be served too],
 *   phones: [{ name, hash, at }] (the paired phones), onPhones(list) (keep them), log(msg)
 * }
 */
function createRemote(opts) {
  const log = opts.log || (() => {});
  let phones = Array.isArray(opts.phones) ? opts.phones.filter((p) => p && p.hash) : [];
  let code = { value: "", until: 0, tries: 0 };
  let server = null;
  let port = 0;
  // A key written beside the settings (opts.controlFile): the next panel uses it to have this server let go of the port.
  let handover = "";
  const stopNow = () => new Promise((resolve) => {
    if (!server) return resolve();
    const s = server; server = null;
    const reg = process.__aisbRemotes || {};
    for (const k of Object.keys(reg)) if (reg[k] === s) delete reg[k];
    if (s.closeAllConnections) s.closeAllConnections();
    s.close(() => resolve());
  });
  /** Ask a server left behind (an old panel's) to let go of the port, with the key it wrote. */
  const askOldToGo = async (wanted) => {
    if (!opts.controlFile) return false;
    let info = null;
    try { info = JSON.parse(fs.readFileSync(opts.controlFile, "utf8")); } catch { return false; }
    if (!info || !info.key || Number(info.port) !== Number(wanted)) return false;
    return new Promise((resolve) => {
      const req = http.request({ host: "127.0.0.1", port: wanted, path: "/api/handover", method: "POST", headers: { "X-Handover-Key": info.key, "Content-Length": 0 }, timeout: 3000 }, (res) => { res.resume(); resolve(res.statusCode === 200); });
      req.on("error", () => resolve(false));
      req.on("timeout", () => { req.destroy(); resolve(false); });
      req.end();
    });
  };

  function newCode() {
    code = { value: String(crypto.randomInt(0, 1000000)).padStart(6, "0"), until: Date.now() + CODE_MS, tries: 0 };
    return code.value;
  }

  const tokenOf = (req, url) => String(req.headers["x-remote-token"] || url.searchParams.get("t") || "");
  function phoneOf(token) {
    if (!token || token.length < 32) return null;
    const h = Buffer.from(sha(token), "hex");
    return phones.find((p) => { const b = Buffer.from(p.hash, "hex"); return b.length === h.length && crypto.timingSafeEqual(b, h); }) || null;
  }

  const send = (res, status, body, type = "application/json; charset=utf-8", extra = {}) => {
    const data = typeof body === "string" || Buffer.isBuffer(body) ? body : JSON.stringify(body);
    res.writeHead(status, { "Content-Type": type, "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer", ...extra });
    res.end(data);
  };
  const readBody = (req, limit = 65536) => new Promise((resolve, reject) => {
    // A body that is too large is read to its end (so the answer reaches the phone) and refused.
    let size = 0; const parts = [];
    req.on("data", (d) => { size += d.length; if (size <= limit) parts.push(d); });
    req.on("end", () => {
      if (size > limit) return reject(new Error(limit > 65536 ? "The picture is too large" : "The message is too large"));
      try { resolve(parts.length ? JSON.parse(Buffer.concat(parts).toString("utf8")) : {}); } catch { reject(new Error("not JSON")); }
    });
    req.on("error", reject);
  });

  const readRaw = (req, limit) => new Promise((resolve, reject) => {
    let size = 0; const parts = [];
    req.on("data", (d) => { size += d.length; if (size <= limit) parts.push(d); });
    req.on("end", () => (size > limit ? reject(new Error(`The file is over ${Math.round(limit / 1048576)} MB`)) : resolve(Buffer.concat(parts))));
    req.on("error", reject);
  });

  /** The file a /media request may have, or null. */
  function mediaPath(f) {
    const name = String(f || "");
    if (!name || name.includes("\0")) return null;
    if (!MEDIA[path.extname(name).toLowerCase()]) return null;
    // A rendered film from elsewhere: only when the panel names it.
    if (path.isAbsolute(name)) {
      const extra = (opts.extraFiles ? opts.extraFiles() : []).map((x) => path.resolve(x));
      return extra.includes(path.resolve(name)) ? path.resolve(name) : null;
    }
    const root = opts.root ? opts.root() : "";
    if (!root) return null;
    const rel = name.replace(/\\/g, "/");
    if (/(^|\/)\.\.(\/|$)/.test(rel)) return null;
    const base = path.resolve(root);
    const abs = path.resolve(base, rel);
    return abs.startsWith(base + path.sep) ? abs : null;
  }

  function serveMedia(req, res, abs) {
    let st;
    try { st = fs.statSync(abs); } catch { return send(res, 404, { error: "not found" }); }
    if (!st.isFile()) return send(res, 404, { error: "not found" });
    const type = MEDIA[path.extname(abs).toLowerCase()];
    const head = { "Content-Type": type, "Accept-Ranges": "bytes", "Cache-Control": "private, max-age=3600", "X-Content-Type-Options": "nosniff" };
    const m = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range || ""));
    if (m && (m[1] || m[2])) {
      let start = m[1] ? Number(m[1]) : Math.max(0, st.size - Number(m[2]));
      let end = m[1] && m[2] ? Math.min(Number(m[2]), st.size - 1) : st.size - 1;
      if (start >= st.size || start > end) { res.writeHead(416, { "Content-Range": `bytes */${st.size}` }); return res.end(); }
      res.writeHead(206, { ...head, "Content-Range": `bytes ${start}-${end}/${st.size}`, "Content-Length": end - start + 1 });
      if (req.method === "HEAD") return res.end();
      return fs.createReadStream(abs, { start, end }).pipe(res);
    }
    res.writeHead(200, { ...head, "Content-Length": st.size });
    if (req.method === "HEAD") return res.end();
    fs.createReadStream(abs).pipe(res);
  }

  async function handle(req, res) {
    const url = new URL(req.url || "/", "http://remote");
    const p = url.pathname;
    // The phone page of the first story panel talks to the others (the same computer, other ports): allowed
    // for pages of this computer's own address only. Every call still needs a paired phone's key.
    const origin = String(req.headers.origin || "");
    if (origin) {
      let same = false;
      try { same = new URL(origin).hostname === String(req.headers.host || "").replace(/:\d+$/, "").replace(/^\[|\]$/g, ""); } catch { same = false; }
      if (same) { res.setHeader("Access-Control-Allow-Origin", origin); res.setHeader("Vary", "Origin"); }
      if (req.method === "OPTIONS") {
        if (!same) { res.writeHead(403); return res.end(); }
        res.writeHead(204, { "Access-Control-Allow-Methods": "GET, POST", "Access-Control-Allow-Headers": "Content-Type, X-Remote-Token", "Access-Control-Max-Age": "600" });
        return res.end();
      }
    }
    try {
      if (req.method === "GET" && (p === "/" || p === "/index.html")) return send(res, 200, opts.page(), "text/html; charset=utf-8");
      if (req.method === "GET" && p === "/panel" && opts.panelPage) return send(res, 200, opts.panelPage(), "text/html; charset=utf-8");
      if (req.method === "GET" && p === "/panel.css") return send(res, 200, panelCss(), "text/css; charset=utf-8");
      if (req.method === "GET" && p === "/manifest.webmanifest") {
        return send(res, 200, { name: "AI Storyboard", short_name: "Storyboard", start_url: "/", display: "standalone", background_color: "#16171c", theme_color: "#16171c" }, "application/manifest+json");
      }
      // The panel that replaces this one (reloaded after an update) asks this server to let go of the port.
      if (req.method === "POST" && p === "/api/handover") {
        const key = String(req.headers["x-handover-key"] || "");
        if (!handover || key.length < 32 || key.length !== handover.length || !crypto.timingSafeEqual(Buffer.from(key), Buffer.from(handover))) return send(res, 403, { error: "not allowed" });
        send(res, 200, { ok: true });
        setTimeout(() => { stopNow(); }, 50);
        return;
      }
      if (req.method === "POST" && p === "/api/pair") {
        const body = await readBody(req);
        if (!code.value || Date.now() > code.until) return send(res, 403, { error: "There is no pairing code just now. On the PC: Settings, Phone remote, New code." });
        if (String(body.code || "").replace(/\D/g, "") !== code.value) {
          code.tries++;
          if (code.tries >= MAX_TRIES) { code = { value: "", until: 0, tries: 0 }; log("Phone remote: five wrong codes in a row. Make a new code under Settings, Phone remote."); return send(res, 403, { error: "Too many wrong codes. Make a new one on the PC (Settings, Phone remote)." }); }
          return send(res, 403, { error: "That is not the code. Look again under Settings, Phone remote on the PC." });
        }
        const token = crypto.randomBytes(32).toString("hex");
        const name = String(body.name || "Phone").replace(/[^\w .,'()-]/g, "").slice(0, 40) || "Phone";
        phones = [...phones, { name, hash: sha(token), at: Date.now() }];
        if (opts.onPhones) opts.onPhones(phones);
        code = { value: "", until: 0, tries: 0 }; // one code, one phone
        log(`Phone remote: “${name}” is paired.`);
        return send(res, 200, { token });
      }
      if (p.startsWith("/api/") || p === "/media") {
        let phone = phoneOf(tokenOf(req, url));
        // A phone paired in another story panel since this one started: the shared list is read again.
        if (!phone && opts.reloadPhones && tokenOf(req, url)) {
          try { const again = await opts.reloadPhones(); if (Array.isArray(again)) phones = again.filter((x) => x && x.hash); } catch { /* as it was */ }
          phone = phoneOf(tokenOf(req, url));
        }
        if (!phone) return send(res, 401, { error: "pair" });
        if ((req.method === "GET" || req.method === "HEAD") && p === "/media") {
          const abs = mediaPath(url.searchParams.get("f"));
          return abs ? serveMedia(req, res, abs) : send(res, 403, { error: "That file is not served" });
        }
        if (req.method === "GET" && p === "/api/state") return send(res, 200, opts.getState());
        if (req.method === "GET" && p === "/api/view" && opts.onView) return send(res, 200, await opts.onView(String(url.searchParams.get("tab") || "shots"), phone));
        if (req.method === "POST" && p === "/api/upload" && opts.onUpload) {
          // A file of the user's own, as its bytes: a picture for a shot, a recording, a song.
          if (/octet-stream/i.test(String(req.headers["content-type"] || ""))) {
            const buf = await readRaw(req, 300 * 1024 * 1024);
            const q = url.searchParams;
            const own = { purpose: "own", mime: String(q.get("mime") || ""), name: String(q.get("name") || "").slice(0, 120), duration: Number(q.get("duration")) || null, bytes: new Uint8Array(buf.buffer, buf.byteOffset, buf.length) };
            return send(res, 200, (await opts.onUpload(own, phone)) || { ok: false });
          }
          // A picture for the assistant: { mime, data (base64) }, up to about 15 MB.
          const body = await readBody(req, 20 * 1024 * 1024);
          return send(res, 200, (await opts.onUpload(body, phone)) || { ok: false });
        }
        if (req.method === "POST") {
          const body = await readBody(req);
          if (p === "/api/ask") {
            const text = String(body.text || "").trim();
            if (!text && !(Array.isArray(body.pictures) && body.pictures.length)) return send(res, 400, { error: "Nothing to send" });
            return send(res, 200, (await opts.onAsk(text, phone, body)) || { ok: true });
          }
          if (p === "/api/approve") return send(res, 200, (await opts.onApprove(!!body.ok, phone)) || { ok: true });
          if (p === "/api/action") return send(res, 200, (await opts.onAction(String(body.name || ""), body, phone)) || { ok: true });
          if (p === "/api/do" && opts.onDo) return send(res, 200, (await opts.onDo(String(body.action || ""), body.data && typeof body.data === "object" ? body.data : {}, phone)) || { ok: true });
          if (p === "/api/bind" && opts.onBind) return send(res, 200, (await opts.onBind(body, phone)) || { ok: true });
        }
      }
      return send(res, 404, { error: "not found" });
    } catch (e) {
      return send(res, 400, { error: e.message || String(e) });
    }
  }

  return {
    /** Listen on `port` (0 = any free one) on every network the computer has. Resolves to the port. */
    async start(wanted = 8765, host = "0.0.0.0") {
      // A panel reloaded (an update) leaves its server behind in the same Node: close that one first. Only the
      // one on this port: story panels may share one Node, each with its own server on its own port.
      const reg = (process.__aisbRemotes = process.__aisbRemotes || {});
      const key = String(wanted);
      const old = reg[key];
      if (old && old !== server) {
        await new Promise((done) => { try { if (old.closeAllConnections) old.closeAllConnections(); old.close(() => done()); } catch { done(); } setTimeout(done, 1500); });
        if (reg[key] === old) delete reg[key];
      }
      const listen = () => new Promise((resolve, reject) => {
        const s = http.createServer((req, res) => { handle(req, res); });
        s.once("error", reject);
        s.listen(wanted, host, () => {
          server = s; port = s.address().port;
          if (wanted) reg[key] = s;
          resolve(port);
        });
      });
      // The port can take a moment to be free after the old server closed. A server an old panel left running
      // (its page reloaded without closing it) is asked to let go, with the key it wrote.
      let asked = false;
      for (let i = 0; ; i++) {
        try {
          const got = await listen();
          handover = crypto.randomBytes(24).toString("hex");
          if (opts.controlFile) { try { fs.writeFileSync(opts.controlFile, JSON.stringify({ port: got, key: handover }), { mode: 0o600 }); } catch { /* the next panel waits for the port instead */ } }
          return got;
        } catch (e) {
          if (e.code !== "EADDRINUSE") throw e;
          if (!asked && wanted) { asked = true; if (await askOldToGo(wanted)) { await new Promise((r) => setTimeout(r, 300)); continue; } }
          if (i >= 8) throw new Error(`Port ${wanted} is in use by another program: choose another port`);
          await new Promise((r) => setTimeout(r, 400));
        }
      }
    },
    stop() { return stopNow(); },
    running: () => !!server,
    port: () => port,
    urls: () => addresses().map((a) => ({ ...a, url: `http://${a.address}:${port}` })),
    newCode,
    code: () => (code.value && Date.now() < code.until ? { value: code.value, until: code.until } : null),
    phones: () => phones.map((x) => ({ name: x.name, at: x.at, hash: x.hash })),
    forget(hash) {
      phones = hash ? phones.filter((x) => x.hash !== hash) : [];
      if (opts.onPhones) opts.onPhones(phones);
    },
  };
}

module.exports = { createRemote, addresses, MEDIA };
