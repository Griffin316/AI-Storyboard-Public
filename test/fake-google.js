/* Google, as far as the plugin talks to it: the sign-in with a code (device flow), the channel, the
 * resumable upload of a video and the thumbnail. Keeps to the documented protocol and checks that
 * the caller does too. */
const assert = require("node:assert/strict");
const YT = require("../lib/youtube.js");

const res = (status, body, headers = {}) => {
  const text = typeof body === "string" ? body : JSON.stringify(body == null ? {} : body);
  const h = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  return { ok: status >= 200 && status < 300, status, headers: { get: (n) => (n.toLowerCase() in h ? h[n.toLowerCase()] : null) }, text: async () => text, json: async () => JSON.parse(text) };
};
const params = (body) => Object.fromEntries(String(body || "").split("&").filter(Boolean).map((kv) => kv.split("=").map(decodeURIComponent)));

/** Google, as far as the plugin talks to it. */
function fakeGoogle(opts = {}) {
  const g = {
    calls: [], pendingPolls: opts.pendingPolls ?? 2, approved: true, slowDownOnce: !!opts.slowDown,
    refreshToken: "1//refresh-abc", accessCount: 0, sessions: new Map(), videos: [], thumbs: [],
    dropAfter: opts.dropAfter || [], // received byte counts after which the next PUT fails (network) once each
    serverErrorAt: opts.serverErrorAt || [], // offsets at which a PUT gets a 503 after the bytes were kept
    channel: opts.channel === undefined ? { id: "UC123", snippet: { title: "Example Films" } } : opts.channel,
    thumbStatus: opts.thumbStatus || 200,
  };
  g.fetch = async (url, init = {}) => {
    const method = init.method || "GET";
    const headers = Object.fromEntries(Object.entries(init.headers || {}).map(([k, v]) => [k.toLowerCase(), v]));
    g.calls.push({ url, method, headers });
    if (url === "https://oauth2.googleapis.com/device/code") {
      const p = params(init.body);
      if (p.client_id !== "client-1.apps.googleusercontent.com") return res(401, { error: "invalid_client", error_description: "The OAuth client was not found." });
      assert.equal(p.scope, "https://www.googleapis.com/auth/youtube");
      return res(200, { device_code: "dev-1", user_code: "ABCD-EFGH", verification_url: "https://www.google.com/device", interval: opts.interval ?? 5, expires_in: 1800 });
    }
    if (url === "https://oauth2.googleapis.com/token") {
      const p = params(init.body);
      if (p.client_secret !== "secret-1") return res(401, { error: "invalid_client", error_description: "Unauthorized" });
      if (p.grant_type === "urn:ietf:params:oauth:grant-type:device_code") {
        assert.equal(p.device_code, "dev-1");
        if (g.slowDownOnce) { g.slowDownOnce = false; return res(403, { error: "slow_down" }); }
        if (g.pendingPolls-- > 0) return res(428, { error: "authorization_pending", error_description: "Precondition Required" });
        if (!g.approved) return res(403, { error: "access_denied", error_description: "Forbidden" });
        return res(200, { access_token: `at-${++g.accessCount}`, refresh_token: g.refreshToken, expires_in: 3599, scope: YT.SCOPE, token_type: "Bearer" });
      }
      if (p.grant_type === "refresh_token") {
        if (p.refresh_token !== g.refreshToken) return res(400, { error: "invalid_grant", error_description: "Token has been expired or revoked." });
        return res(200, { access_token: `at-${++g.accessCount}`, expires_in: 3599 });
      }
      return res(400, { error: "unsupported_grant_type" });
    }
    const auth = /^Bearer at-\d+$/.test(headers.authorization || "");
    if (url.startsWith("https://www.googleapis.com/youtube/v3/channels")) {
      if (!auth) return res(401, { error: { code: 401, message: "Invalid Credentials", errors: [{ reason: "authError" }] } });
      return res(200, { items: g.channel ? [g.channel] : [] });
    }
    if (url.startsWith("https://www.googleapis.com/upload/youtube/v3/videos?") && method === "POST") {
      if (!auth) return res(401, { error: { code: 401, message: "Invalid Credentials", errors: [{ reason: "authError" }] } });
      if (opts.apiOff) return res(403, { error: { code: 403, message: "YouTube Data API v3 has not been used in project 123 before or it is disabled.", errors: [{ reason: "accessNotConfigured" }] } });
      assert.match(url, /uploadType=resumable/);
      assert.match(url, /part=snippet,status/);
      const id = `sess-${g.sessions.size + 1}`;
      g.sessions.set(id, { total: Number(headers["x-upload-content-length"]), type: headers["x-upload-content-type"], resource: JSON.parse(init.body), notify: /notifySubscribers=true/.test(url), bytes: [] });
      return res(200, "", { Location: `https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&upload_id=${id}` });
    }
    const sess = /upload_id=(sess-\d+)/.exec(url);
    if (sess && method === "PUT") {
      const s = g.sessions.get(sess[1]);
      const have = () => s.bytes.length;
      const range = headers["content-range"];
      const status = /^bytes \*\/(\d+)$/.exec(range);
      const done = () => { const v = { id: `vid-${g.videos.length + 1}`, snippet: s.resource.snippet, status: { ...s.resource.status, ...(opts.forcePrivacy ? { privacyStatus: opts.forcePrivacy } : {}) } }; g.videos.push({ ...v, bytes: Uint8Array.from(s.bytes), type: s.type, notify: s.notify }); s.video = v; return res(200, v); };
      if (status) {
        assert.equal(Number(status[1]), s.total);
        if (s.video) return res(200, s.video);
        return res(308, "", have() ? { Range: `bytes=0-${have() - 1}` } : {});
      }
      const m = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(range);
      assert.ok(m, `a piece names its place: ${range}`);
      const [from, to, total] = m.slice(1).map(Number);
      assert.equal(total, s.total);
      assert.equal(from, have(), "pieces arrive in order, each starting where the last one ended");
      const body = init.body;
      assert.equal(body.length, to - from + 1);
      if (to + 1 < total) assert.equal(body.length % 262144, 0, "every piece but the last is a multiple of 256 KB");
      // The connection drops in the middle of a piece: half of it arrived.
      if (g.dropAfter.length && from >= g.dropAfter[0]) {
        g.dropAfter.shift();
        const half = Math.floor(body.length / 2 / 262144) * 262144;
        for (let i = 0; i < half; i++) s.bytes.push(body[i]);
        throw Object.assign(new Error("socket hang up"), { code: "ECONNRESET" });
      }
      for (const b of body) s.bytes.push(b);
      if (g.serverErrorAt.length && from >= g.serverErrorAt[0]) { g.serverErrorAt.shift(); return res(503, { error: { code: 503, message: "Backend Error" } }); }
      if (have() === total) return done();
      return res(308, "", { Range: `bytes=0-${have() - 1}` });
    }
    if (url.startsWith("https://www.googleapis.com/upload/youtube/v3/thumbnails/set?")) {
      if (g.thumbStatus === 403) return res(403, { error: { code: 403, message: "The authenticated user doesn't have permissions to upload and set custom video thumbnails.", errors: [{ reason: "forbidden" }] } });
      g.thumbs.push({ videoId: /videoId=([^&]+)/.exec(url)[1], type: headers["content-type"], bytes: init.body });
      return res(200, { items: [{}] });
    }
    throw new Error(`fake Google: unexpected ${method} ${url}`);
  };
  return g;
}

module.exports = { fakeGoogle, res, params };
