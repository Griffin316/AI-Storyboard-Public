/* Node packs of ComfyUI that are not part of ComfyUI itself: is a node there, and installing the pack
 * that brings it.
 *
 * Installing goes through ComfyUI-Manager, the same way its own window does it: the pack is queued by
 * its name in ComfyUI's registry, the Manager downloads it and its Python packages, and ComfyUI is
 * restarted so that the nodes load. Both generations of the Manager are spoken to (the one that is a
 * custom node itself, "/manager/...", and the one that comes with ComfyUI, "/v2/manager/..."). Where
 * there is no Manager, or it does not allow installing, the error says how to do it by hand.
 *
 * Nothing is installed without the user pressing the button for it. */

const { sleep } = require("./util.js");

const isCancel = (e) => !!e && (e.cancelled === true || e.name === "AbortError");

/** Does this ComfyUI have the node? (False for a node it does not know; an unreachable ComfyUI throws.) */
async function hasNode(comfy, name) {
  let res;
  try {
    res = await comfy._fetch(`/object_info/${encodeURIComponent(name)}`, { method: "GET" });
  } catch (e) {
    if (isCancel(e)) throw e;
    throw new Error(`ComfyUI is not reachable (${e.message})`);
  }
  if (!res.ok) return false;
  try { const j = JSON.parse(await res.text()); return !!(j && j[name]); } catch { return false; }
}

/** The Manager this ComfyUI has, if any: { gen: 4 | 3, base }. */
async function managerOf(comfy) {
  for (const m of [{ gen: 4, base: "/v2/manager" }, { gen: 3, base: "/manager" }]) {
    try {
      const res = await comfy._fetch(`${m.base}/version`, { method: "GET", retry: false });
      if (res.ok) return m;
    } catch (e) {
      if (isCancel(e)) throw e;
    }
  }
  return null;
}

const byHand = (pack) => `in ComfyUI's Manager window search for “${pack.name}”, install it, and restart ComfyUI${pack.repo ? ` (without a Manager: clone ${pack.repo} into ComfyUI/custom_nodes, run “python -m pip install -r requirements.txt” in it with ComfyUI's Python, and restart)` : ""}`;

/**
 * Install a node pack and restart ComfyUI. pack = { id (registry name), name, repo }, node = a node the
 * pack brings (it is there afterwards, or the installation did not work).
 * Returns { already: true } when the node is there, else { installed: true }.
 */
async function installPack({ comfy, pack, node, cancel, onProgress = () => {}, log = () => {}, wait = sleep, now = Date.now, timeoutMs = 15 * 60000, bootMs = 5 * 60000 }) {
  if (await hasNode(comfy, node)) return { already: true };
  const q = await comfy._json("/queue", { method: "GET" });
  if ((q.queue_running || []).length || (q.queue_pending || []).length) throw new Error("ComfyUI is working on something, and installing restarts it. Wait until it is idle (or press Abort), then install.");
  const m = await managerOf(comfy);
  if (!m) throw new Error(`This ComfyUI has no Manager to install with. To install by hand: ${byHand(pack)}.`);

  const post = (path, body) => comfy._fetch(path, { method: "POST", retry: false, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body || {}) });
  const refused = async (res, doing) => {
    const text = String(await res.text()).replace(/\s+/g, " ").slice(0, 300);
    if (res.status === 403 || /security/i.test(text)) return new Error(`ComfyUI-Manager's security setting does not let another program install node packs. Do it there instead: ${byHand(pack)}.`);
    return new Error(`ComfyUI-Manager could not ${doing} (HTTP ${res.status}${text ? `: ${text}` : ""}). To install by hand: ${byHand(pack)}.`);
  };

  onProgress("asking ComfyUI-Manager…");
  const what = { id: pack.id, version: "latest", selected_version: "latest", mode: "cache", channel: "default" };
  const queued = m.gen === 4
    ? await post(`${m.base}/queue/task`, { ui_id: pack.id, client_id: comfy.clientId, kind: "install", params: what })
    : await post(`${m.base}/queue/install`, { ...what, ui_id: pack.id });
  if (!queued.ok) throw await refused(queued, "queue the installation");
  const started = await post(`${m.base}/queue/start`);
  if (!started.ok) throw await refused(started, "start the installation");
  log(`ComfyUI-Manager is installing ${pack.name}. ComfyUI restarts when it is done.`);

  // The Manager works through its queue; a look every two seconds until it is empty.
  const t0 = now();
  for (;;) {
    if (cancel) cancel.check();
    await wait(2000);
    if (now() - t0 > timeoutMs) throw new Error(`ComfyUI-Manager is still installing ${pack.name} after ${Math.round(timeoutMs / 60000)} minutes. Look at ComfyUI's console; when it is done, restart ComfyUI.`);
    let st = null;
    try { st = await comfy._json(`${m.base}/queue/status`, { method: "GET", retry: false }); } catch (e) { if (isCancel(e)) throw e; continue; }
    if (!st.is_processing && !(st.in_progress_count > 0) && !(st.pending_count > 0)) break;
    onProgress(`installing ${pack.name}… ${Math.round((now() - t0) / 1000)}s`);
  }

  // The nodes load when ComfyUI starts. It replaces itself and never answers this request.
  onProgress("restarting ComfyUI…");
  post(`${m.base}/reboot`).then(() => {}, () => {});
  const b0 = now();
  let wentDown = false;
  for (;;) {
    if (cancel) cancel.check();
    await wait(2000);
    let up = false;
    try { await comfy._json("/system_stats", { method: "GET", retry: false }); up = true; } catch (e) { if (isCancel(e)) throw e; wentDown = true; }
    // Back after having been away, or it never went away within a minute (a restart that was refused).
    if (up && (wentDown || now() - b0 > 60000)) break;
    if (now() - b0 > bootMs) throw new Error(`${pack.name} is installed, but ComfyUI did not come back by itself. Start ComfyUI again.`);
    onProgress(`restarting ComfyUI… ${Math.round((now() - b0) / 1000)}s`);
  }
  if (await hasNode(comfy, node)) return { installed: true };
  throw new Error(wentDown
    ? `${pack.name} was installed, but its nodes did not load. ComfyUI's console says why.${pack.needs ? ` They need ${pack.needs}.` : ""}`
    : `${pack.name} was installed, but ComfyUI did not restart. Restart it yourself; the nodes load then.`);
}

module.exports = { hasNode, managerOf, installPack, byHand };
