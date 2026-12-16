/* Minimal ComfyUI HTTP client: upload inputs, queue an API-format workflow,
 * poll /history until it finishes (resumable by prompt id), download the output file. */

const { utf8, concatBytes, toBytes, extOf, sleep, uid } = require("./util.js");
const { CancelledError } = require("./net.js");

/** An error that is ComfyUI's final verdict on a job (retrying or resuming it won't help). */
function finalError(message) {
  const e = new Error(message);
  e.final = true;
  return e;
}

const VIDEO_EXT = ["mp4", "webm", "mov", "mkv", "gif", "webp"];
const IMAGE_EXT = ["png", "jpg", "jpeg", "webp"];
const AUDIO_EXT = ["wav", "flac", "mp3", "ogg", "opus", "m4a"];

class ComfyClient {
  constructor({ baseUrl, fetch, pollMs = 1500, log = () => {} }) {
    this.baseUrl = String(baseUrl || "http://127.0.0.1:8188").replace(/\/+$/, "");
    this.fetch = fetch;
    this.pollMs = pollMs;
    this.log = log;
    this.clientId = uid("aistoryboard");
  }

  /**
   * Fetch from ComfyUI. macOS builds of Premiere can refuse http://127.0.0.1 while allowing
   * http://localhost (and the reverse), so a connection failure is retried once on the other name.
   */
  async _fetch(path, init) {
    try {
      return await this.fetch(this.baseUrl + path, init);
    } catch (e) {
      if (e && (e.cancelled || e.name === "AbortError")) throw e;
      const alt = /\/\/127\.0\.0\.1([:/]|$)/.test(this.baseUrl) ? this.baseUrl.replace("//127.0.0.1", "//localhost")
        : /\/\/localhost([:/]|$)/.test(this.baseUrl) ? this.baseUrl.replace("//localhost", "//127.0.0.1") : null;
      if (!alt || this.triedAlt) throw e;
      this.triedAlt = true;
      const res = await this.fetch(alt + path, init);
      this.log(`ComfyUI is reachable at ${alt} (not ${this.baseUrl}); using that. Update Settings → ComfyUI to make it permanent.`);
      this.baseUrl = alt;
      return res;
    }
  }

  async _json(path, init) {
    const res = await this._fetch(path, init);
    const text = await res.text();
    if (!res.ok) throw new Error(`ComfyUI ${path} → HTTP ${res.status}: ${text.slice(0, 500)}`);
    return text ? JSON.parse(text) : {};
  }

  stats() {
    return this._json("/system_stats");
  }

  /**
   * Ask ComfyUI to unload its models and give the graphics card's memory back, so that another
   * program (a local text model) can load. Only when ComfyUI is working on nothing: a render that
   * runs or waits keeps its models. Returns whether it was asked.
   */
  async free() {
    const q = await this._json("/queue", { method: "GET", retry: false });
    if ((q.queue_running || []).length || (q.queue_pending || []).length) return false;
    await this._json("/free", { method: "POST", retry: false, headers: { "Content-Type": "application/json" }, body: JSON.stringify({ unload_models: true, free_memory: true }) });
    await sleep(Math.min(1000, this.pollMs)); // ComfyUI lets go a moment after it has answered
    return true;
  }

  /** Upload bytes into ComfyUI's input folder. Returns the name to put in a LoadImage/LoadAudio node. */
  async upload(bytes, filename, { subfolder = "aistoryboard" } = {}) {
    const boundary = "----aistoryboard" + Math.random().toString(16).slice(2);
    const part = (headers, body) => concatBytes([utf8(`--${boundary}\r\n${headers}\r\n\r\n`), body, utf8("\r\n")]);
    const body = concatBytes([
      part(`Content-Disposition: form-data; name="image"; filename="${filename}"\r\nContent-Type: application/octet-stream`, toBytes(bytes)),
      part('Content-Disposition: form-data; name="overwrite"', utf8("true")),
      part('Content-Disposition: form-data; name="type"', utf8("input")),
      part('Content-Disposition: form-data; name="subfolder"', utf8(subfolder)),
      utf8(`--${boundary}--\r\n`),
    ]);
    const json = await this._json("/upload/image", {
      method: "POST",
      headers: { "Content-Type": `multipart/form-data; boundary=${boundary}` },
      body,
    });
    return json.subfolder ? `${json.subfolder}/${json.name}` : json.name;
  }

  async queue(workflow) {
    const json = await this._json("/prompt", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: workflow, client_id: this.clientId }),
    });
    if (json.node_errors && Object.keys(json.node_errors).length) {
      throw new Error("ComfyUI rejected the workflow: " + JSON.stringify(json.node_errors).slice(0, 800));
    }
    if (!json.prompt_id) throw new Error("ComfyUI did not return a prompt_id: " + JSON.stringify(json).slice(0, 300));
    return json.prompt_id;
  }

  /** "running" | "pending" (with `ahead`) | "gone" (finished, failed, or never queued). */
  async queueState(promptId) {
    const q = await this._json("/queue");
    const ids = (list) => (list || []).map((e) => e[1]);
    if (ids(q.queue_running).includes(promptId)) return { state: "running" };
    const pending = ids(q.queue_pending);
    const i = pending.indexOf(promptId);
    if (i >= 0) return { state: "pending", ahead: i + ids(q.queue_running).length };
    return { state: "gone" };
  }

  /** Remove a job: drop it from the pending queue, or interrupt it if it's the one running. */
  async cancel(promptId) {
    try {
      const { state } = await this.queueState(promptId);
      const post = (path, body) => this._fetch(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      if (state === "pending") await post("/queue", { delete: [promptId] });
      else if (state === "running") await post("/interrupt", {});
    } catch (e) {
      this.log(`Could not cancel ComfyUI job: ${e.message}`);
    }
  }

  /**
   * Wait for a queued prompt. Resolves with its history entry.
   * opts: { timeoutMs, cancel (from makeCancel), onProgress(text) }
   */
  async wait(promptId, { timeoutMs = 30 * 60 * 1000, cancel, onProgress = () => {} } = {}) {
    const start = Date.now();
    let missing = 0;
    for (;;) {
      if (cancel?.aborted) {
        await this.cancel(promptId);
        throw new CancelledError();
      }
      const hist = await this._json(`/history/${encodeURIComponent(promptId)}`);
      const entry = hist[promptId];
      if (entry) {
        const status = entry.status || {};
        if (status.status_str === "error") {
          const interrupted = (status.messages || []).some((m) => m[0] === "execution_interrupted");
          const msg = (status.messages || [])
            .filter((m) => m[0] === "execution_error")
            .map((m) => `${m[1]?.node_type || "node"}: ${m[1]?.exception_message || ""}`)
            .join("; ");
          throw finalError(interrupted ? "ComfyUI job was interrupted" : "ComfyUI execution failed" + (msg ? `: ${msg}` : ""));
        }
        if (status.completed !== false) return entry;
      } else {
        // Not finished: report queue position, and notice jobs that vanished (ComfyUI restarted).
        let q = null;
        try { q = await this.queueState(promptId); } catch { /* /queue is optional */ }
        const secs = Math.round((Date.now() - start) / 1000);
        if (q?.state === "running") { missing = 0; onProgress(`rendering… ${secs}s`); }
        else if (q?.state === "pending") { missing = 0; onProgress(`queued, ${q.ahead} ahead`); }
        else if (q?.state === "gone" && ++missing >= 3) throw finalError("ComfyUI no longer has this job (was it restarted?)");
      }
      if (Date.now() - start > timeoutMs) throw new Error(`ComfyUI timed out after ${Math.round(timeoutMs / 1000)}s`);
      await sleep(this.pollMs);
    }
  }

  /** Pick the most relevant output file from a history entry. kind: "video" | "image" | "audio". */
  static pickOutput(entry, kind) {
    const files = [];
    for (const out of Object.values(entry.outputs || {})) {
      for (const [key, list] of Object.entries(out || {})) {
        if (!Array.isArray(list)) continue;
        for (const f of list) {
          if (f && typeof f === "object" && f.filename) files.push({ ...f, key });
        }
      }
    }
    const wanted = { video: VIDEO_EXT, image: IMAGE_EXT, audio: AUDIO_EXT }[kind] || [];
    const score = (f) => (wanted.includes(extOf(f.filename)) ? 2 : 0) + (f.type === "output" ? 1 : 0);
    files.sort((a, b) => score(b) - score(a));
    const best = files[0];
    if (!best || !wanted.includes(extOf(best.filename))) {
      throw finalError(`ComfyUI finished but produced no ${kind} output (got: ${files.map((f) => f.filename).join(", ") || "nothing"})`);
    }
    return best;
  }

  async download(file) {
    const params = { filename: file.filename, subfolder: file.subfolder || "", type: file.type || "output" };
    const q = Object.entries(params).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join("&");
    const res = await this._fetch(`/view?${q}`);
    if (!res.ok) throw new Error(`ComfyUI /view → HTTP ${res.status}`);
    return new Uint8Array(await res.arrayBuffer());
  }

  /** Wait for an already-queued prompt and download its output. Returns { bytes, ext, filename }. */
  async collect(promptId, kind, opts = {}) {
    const entry = await this.wait(promptId, opts);
    const file = ComfyClient.pickOutput(entry, kind);
    const bytes = await this.download(file);
    return { bytes, ext: extOf(file.filename), filename: file.filename };
  }

  /** Queue + wait + download. opts.onQueued(promptId) fires as soon as the job is in the queue. */
  async run(workflow, kind, opts = {}) {
    const id = await this.queue(workflow);
    this.log(`ComfyUI queued ${id}`);
    if (opts.onQueued) await opts.onQueued(id);
    return this.collect(id, kind, opts);
  }
}

module.exports = { ComfyClient };
