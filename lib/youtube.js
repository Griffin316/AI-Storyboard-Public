/* YouTube: signing in to a channel and uploading the rendered film with its title, description, tags
 * and thumbnail.
 *
 * Signing in uses Google's flow for devices: the panel shows a short code, the user types it at
 * google.com/device in any browser (the PC's or a phone's), and the panel receives a token. It needs
 * no web page of the plugin's own and works the same in the CEP and UXP panels. The Google Cloud
 * project (and so the client ID) is the user's own: nothing is shared between users of the plugin.
 *
 * The video goes up with Google's resumable protocol, in pieces read from disk, so a film of any size
 * never sits in memory and an interrupted upload continues where it stopped.
 *
 * Nothing here keeps a secret: the caller hands in the client secret and the refresh token (kept in
 * the plugin's secret storage) and gets a short-lived access token back. */

const { sleep } = require("./util.js");
const { isCancel } = require("./net.js");
const { ensurePublish, splitTags, LIMITS } = require("./publish.js");

const SCOPE = "https://www.googleapis.com/auth/youtube";
const AUTH = "https://oauth2.googleapis.com";
const API = "https://www.googleapis.com/youtube/v3";
const UPLOAD = "https://www.googleapis.com/upload/youtube/v3";

/* YouTube's video categories that fit a film (the IDs are YouTube's own). */
const CATEGORIES = { 1: "Film & Animation", 23: "Comedy", 24: "Entertainment", 10: "Music", 20: "Gaming", 22: "People & Blogs", 27: "Education", 28: "Science & Technology" };
const PRIVACY = { private: "Private (only you)", unlisted: "Unlisted (anyone with the link)", public: "Public" };

const form = (o) => Object.entries(o).filter(([, v]) => v != null && v !== "").map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join("&");

async function readJson(res) {
  try { return JSON.parse(await res.text()); } catch { return null; }
}

/** An error with the reason in words the user can act on. `code` is Google's own reason. */
function fail(code, message, status) {
  return Object.assign(new Error(message), { code, status });
}

const HINTS = [
  [/accessNotConfigured|SERVICE_DISABLED|has not been used in project|is disabled/i, "The YouTube Data API v3 is not switched on for your Google Cloud project. Enable it there (APIs & Services, Library, “YouTube Data API v3”), wait a minute, and try again."],
  [/uploadLimitExceeded/i, "YouTube says this channel has uploaded as many videos as it may for now. Try again tomorrow."],
  [/quotaExceeded|dailyLimitExceeded|rateLimitExceeded|userRateLimitExceeded/i, "Your Google Cloud project has used up its YouTube allowance for today. It starts afresh at midnight Pacific time."],
  [/youtubeSignupRequired/i, "This Google account has no YouTube channel yet. Open youtube.com with it once, create the channel, then try again."],
  [/invalid_grant/i, "The sign-in has ended or was withdrawn. Connect to YouTube again. (While your Google Cloud app is in “Testing”, Google ends every sign-in after 7 days; “Publish app” under Audience keeps it.)"],
  [/invalid_client|unauthorized_client/i, "Google does not accept the client ID and secret. Check both, and that the client's type is “TVs and Limited Input devices”."],
  [/access_denied/i, "Google refused the sign-in. If your Google Cloud app is in “Testing”, add your Google account under Audience, Test users."],
  [/invalid_scope/i, "Google does not allow this kind of client to manage YouTube. The client's type must be “TVs and Limited Input devices”."],
  [/authError|UNAUTHENTICATED|Invalid Credentials/i, "YouTube no longer accepts the sign-in. Connect to YouTube again."],
];

/** Turn a failed answer from Google into an Error that says what to do. */
async function googleError(res, doing) {
  const body = await readJson(res);
  const e = body && body.error;
  const reason = typeof e === "string" ? e : (e && e.errors && e.errors[0] && e.errors[0].reason) || (e && e.status) || "";
  const text = typeof e === "string" ? body.error_description || e : (e && e.message) || "";
  const hint = HINTS.find(([re]) => re.test(reason) || re.test(text));
  return fail(reason || `http${res.status}`, hint ? hint[1] : `YouTube could not ${doing} (HTTP ${res.status}${text ? `: ${String(text).replace(/<[^>]+>/g, "").slice(0, 300)}` : ""}).`, res.status);
}

/* ---------------- signing in ---------------- */

/** Ask Google for a code the user types at google.com/device. Returns { deviceCode, userCode, url, interval, expires }. */
async function deviceStart({ fetch, clientId }) {
  if (!String(clientId || "").trim()) throw fail("no_client", "Enter the client ID of your Google Cloud project first.");
  const res = await fetch(`${AUTH}/device/code`, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: form({ client_id: clientId.trim(), scope: SCOPE }) });
  if (!res.ok) throw await googleError(res, "start the sign-in");
  const j = await res.json();
  return { deviceCode: j.device_code, userCode: j.user_code, url: j.verification_url || j.verification_uri || "https://www.google.com/device", interval: Math.max(1, Number(j.interval) || 5), expires: Number(j.expires_in) || 1800 };
}

/** Wait until the user has typed the code and agreed. Returns { refreshToken, accessToken, expires }. */
async function deviceWait({ fetch, clientId, clientSecret, device, cancel, wait = sleep, now = Date.now }) {
  const until = now() + device.expires * 1000;
  let interval = device.interval;
  for (;;) {
    if (cancel) cancel.check();
    if (now() > until) throw fail("expired_token", "The code was not used in time. Connect again for a new one.");
    await wait(interval * 1000);
    if (cancel) cancel.check();
    const res = await fetch(`${AUTH}/token`, {
      method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: form({ client_id: clientId.trim(), client_secret: clientSecret, device_code: device.deviceCode, grant_type: "urn:ietf:params:oauth:grant-type:device_code" }),
    });
    if (res.ok) {
      const j = await res.json();
      if (!j.refresh_token) throw fail("no_refresh", "Google signed you in but gave no lasting token. Connect again.");
      return { refreshToken: j.refresh_token, accessToken: j.access_token, expires: now() + (Number(j.expires_in) || 3600) * 1000 };
    }
    const j = await readJson(res);
    const code = j && j.error;
    if (code === "authorization_pending") continue;
    if (code === "slow_down") { interval += 5; continue; }
    if (code === "expired_token") throw fail(code, "The code was not used in time. Connect again for a new one.");
    throw await googleError({ status: res.status, text: async () => JSON.stringify(j || {}) }, "finish the sign-in");
  }
}

/**
 * A source of access tokens for one session of work: token() gives a valid one, asking Google for a
 * new one when the last is older than 50 minutes (they last an hour, and an upload can take longer).
 */
function tokenSource({ fetch, clientId, clientSecret, refreshToken, now = Date.now, first }) {
  let cur = first && first.accessToken ? { token: first.accessToken, until: first.expires - 600000 } : null;
  return async function token(force) {
    if (cur && !force && now() < cur.until) return cur.token;
    if (!refreshToken) throw fail("signed_out", "Connect to YouTube first.");
    const res = await fetch(`${AUTH}/token`, {
      method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: form({ client_id: String(clientId || "").trim(), client_secret: clientSecret, refresh_token: refreshToken, grant_type: "refresh_token" }),
    });
    if (!res.ok) throw await googleError(res, "sign in");
    const j = await res.json();
    cur = { token: j.access_token, until: now() + (Number(j.expires_in) || 3600) * 1000 - 600000 };
    return cur.token;
  };
}

/** The channel the sign-in belongs to: { id, title, url }. */
async function myChannel({ fetch, token }) {
  const res = await fetch(`${API}/channels?part=snippet&mine=true`, { headers: { Authorization: `Bearer ${await token()}` } });
  if (!res.ok) throw await googleError(res, "read the channel");
  const j = await res.json();
  const c = (j.items || [])[0];
  if (!c) throw fail("youtubeSignupRequired", HINTS.find(([re]) => re.test("youtubeSignupRequired"))[1]);
  return { id: c.id, title: (c.snippet && c.snippet.title) || "your channel", url: `https://www.youtube.com/channel/${c.id}` };
}

/* ---------------- the video ---------------- */

// YouTube refuses a title or description that holds an angle bracket.
const plain = (s) => String(s || "").replace(/[<>]/g, "");

/** What YouTube is told about the video, from the Publish tab's fields and the upload settings. */
function videoResource(project, config) {
  const p = ensurePublish(project);
  const y = (config.publish && config.publish.youtube) || {};
  const title = plain(p.title || project.title || "Untitled").replace(/\s+/g, " ").trim().slice(0, LIMITS.title);
  const description = plain([p.description, p.hashtags].filter((s) => String(s || "").trim()).join("\n\n")).slice(0, LIMITS.description);
  const tags = [];
  let chars = 0;
  for (const t of splitTags(p.tags).map(plain)) {
    const n = t.length + (/\s/.test(t) ? 2 : 0) + (tags.length ? 1 : 0);
    if (chars + n > LIMITS.tags) break;
    chars += n;
    tags.push(t);
  }
  const privacy = PRIVACY[y.privacy] ? y.privacy : "private";
  return {
    snippet: { title, description, tags, categoryId: String(CATEGORIES[y.categoryId] ? y.categoryId : 1) },
    status: { privacyStatus: privacy, selfDeclaredMadeForKids: !!y.madeForKids, containsSyntheticMedia: y.synthetic !== false, embeddable: true },
  };
}

/** Where the next piece starts, from the "Range: bytes=0-N" of a "308 Resume Incomplete" answer. */
function nextOffset(res) {
  const m = /(\d+)\s*-\s*(\d+)/.exec(res.headers.get("range") || "");
  return m ? Number(m[2]) + 1 : 0;
}

/**
 * Upload a video file with its description. `source` = { size, type, read(start, length) → Uint8Array }.
 * Pieces are sent one after another; when one fails, YouTube is asked how much it has and the upload
 * goes on from there. Returns the video as YouTube describes it ({ id, snippet, status }).
 */
async function uploadVideo({ fetch, token, source, resource, notify = false, chunkBytes = 8 * 1024 * 1024, onProgress = () => {}, cancel, wait = sleep, log = () => {}, maxFailures = 8 }) {
  const total = source.size;
  if (!(total > 0)) throw fail("empty", "The video file is empty.");
  const type = source.type || "video/mp4";
  const chunk = Math.max(1, Math.round(chunkBytes / 262144)) * 262144; // pieces must be multiples of 256 KB
  const start = await fetch(`${UPLOAD}/videos?uploadType=resumable&part=snippet,status&notifySubscribers=${notify ? "true" : "false"}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${await token()}`, "Content-Type": "application/json; charset=UTF-8", "X-Upload-Content-Length": String(total), "X-Upload-Content-Type": type },
    body: JSON.stringify(resource),
  });
  if (!start.ok) throw await googleError(start, "start the upload");
  const url = start.headers.get("location");
  if (!url) throw fail("no_session", "YouTube accepted the video's description but gave no address to send the video to.");

  let offset = 0, failures = 0;
  onProgress(0, total);
  for (;;) {
    if (cancel) cancel.check();
    const length = Math.min(chunk, total - offset);
    const bytes = await source.read(offset, length);
    if (!bytes || bytes.length !== length) throw fail("short_read", `The video file could not be read (${bytes ? bytes.length : 0} of ${length} bytes at ${offset}). Is it still being written?`);
    let res = null, why = "";
    try {
      res = await fetch(url, { method: "PUT", retry: false, headers: { Authorization: `Bearer ${await token()}`, "Content-Type": type, "Content-Range": `bytes ${offset}-${offset + length - 1}/${total}` }, body: bytes });
    } catch (e) {
      if (isCancel(e) || (cancel && cancel.aborted)) throw e;
      why = e.message || String(e);
    }
    if (res && (res.status === 200 || res.status === 201)) { onProgress(total, total); return res.json(); }
    if (res && res.status === 308) { offset = nextOffset(res) || offset + length; failures = 0; onProgress(offset, total); continue; }
    if (res && res.status === 404) throw fail("session_gone", "YouTube closed the upload before it was complete. Upload again.", 404);
    if (res && res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429) throw await googleError(res, "take the video");

    // The connection or YouTube stumbled: wait, ask how much arrived, and go on from there.
    for (;;) {
      failures++;
      if (failures > maxFailures) throw fail("upload_failed", `The upload stopped at ${Math.round(offset / total * 100)}% and could not be continued (${why || `HTTP ${res ? res.status : "?"}`}). Check the connection and upload again.`);
      const delay = Math.min(60000, 2000 * 2 ** (failures - 1));
      log(`Upload interrupted at ${Math.round(offset / total * 100)}% (${why || `HTTP ${res ? res.status : "?"}`}); continuing in ${Math.round(delay / 1000)}s`);
      await wait(delay);
      if (cancel) cancel.check();
      let q = null;
      try {
        q = await fetch(url, { method: "PUT", retry: false, headers: { Authorization: `Bearer ${await token()}`, "Content-Length": "0", "Content-Range": `bytes */${total}` } });
      } catch (e) {
        if (isCancel(e) || (cancel && cancel.aborted)) throw e;
        why = e.message || String(e);
        continue;
      }
      if (q.status === 200 || q.status === 201) { onProgress(total, total); return q.json(); }
      if (q.status === 308) { offset = nextOffset(q); onProgress(offset, total); break; }
      if (q.status === 404) throw fail("session_gone", "YouTube closed the upload before it was complete. Upload again.", 404);
      if (q.status >= 400 && q.status < 500 && q.status !== 408 && q.status !== 429) throw await googleError(q, "continue the upload");
      res = q; why = "";
    }
  }
}

/** Set the video's thumbnail. A channel that may not have custom thumbnails yet gets a clear reason. */
async function setThumbnail({ fetch, token, videoId, bytes, mime = "image/jpeg" }) {
  const res = await fetch(`${UPLOAD}/thumbnails/set?videoId=${encodeURIComponent(videoId)}&uploadType=media`, { method: "POST", headers: { Authorization: `Bearer ${await token()}`, "Content-Type": mime }, body: bytes });
  if (res.ok) return true;
  if (res.status === 403) {
    const e = await googleError(res, "set the thumbnail");
    if (!HINTS.some(([, text]) => text === e.message)) e.message = "YouTube did not take the thumbnail: this channel may not set its own thumbnails yet. YouTube asks for a verified phone number first (youtube.com/verify); after that, set it on the video's page.";
    throw e;
  }
  throw await googleError(res, "set the thumbnail");
}

const watchUrl = (id) => `https://youtu.be/${id}`;
const studioUrl = (id) => `https://studio.youtube.com/video/${id}/edit`;

module.exports = {
  SCOPE, CATEGORIES, PRIVACY, deviceStart, deviceWait, tokenSource, myChannel, videoResource, uploadVideo, setThumbnail,
  googleError, nextOffset, watchUrl, studioUrl,
};
