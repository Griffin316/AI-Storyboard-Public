/* Thin access to the CEP runtime (window.__adobe_cep__ and window.cep), so the rest of the CEP code
 * never touches those globals directly and tests can substitute them. */

const EVENTS = {
  toolbarState: "com.wegenit.aistoryboard.toolbar.state", // panel → toolbar: { html }
  toolbarAction: "com.wegenit.aistoryboard.toolbar.action", // toolbar → panel: { action, data }
  toolbarReload: "com.wegenit.aistoryboard.toolbar.reload", // panel → toolbar: "load yourself again" (after an update)
  toolbarHello: "com.wegenit.aistoryboard.toolbar.hello", // toolbar → panel: "send me the state"
  flyoutClicked: "com.adobe.csxs.events.flyoutMenuClicked",
  panelsReload: "com.wegenit.aistoryboard.panels.reload", // first panel → the other story panels: "load yourself again" (after an update)
};
const EXTENSIONS = { panel: "com.wegenit.aistoryboard.panel", toolbar: "com.wegenit.aistoryboard.toolbar" };
/** The story panels: the first one, and AI Storyboard 2, 3 and 4 (each with a story of its own). */
const PANELS = [EXTENSIONS.panel, `${EXTENSIONS.panel}2`, `${EXTENSIONS.panel}3`, `${EXTENSIONS.panel}4`];

const native = () => (typeof window !== "undefined" && window.__adobe_cep__) || null;
const available = () => !!native();

/** Run ExtendScript in Premiere. Resolves with the result string ("EvalScript error." on failure). */
function evalScript(script) {
  return new Promise((resolve, reject) => {
    const n = native();
    if (!n) return reject(new Error("Not running inside a CEP panel"));
    n.evalScript(script, (result) => resolve(result));
  });
}

function hostEnvironment() {
  try {
    return JSON.parse(native().getHostEnvironment()) || {};
  } catch {
    return {};
  }
}

function parseData(data) {
  if (typeof data !== "string") return data || {};
  try { return JSON.parse(data); } catch { return { text: data }; }
}

/** Send an application-wide CEP event (reaches the plugin's other panel). */
function dispatchEvent(type, data) {
  const n = native();
  if (!n) return;
  let extensionId = "";
  try { extensionId = n.getExtensionId(); } catch { /* older runtimes */ }
  n.dispatchEvent({ type, scope: "APPLICATION", appId: hostEnvironment().appId || "PPRO", extensionId, data: JSON.stringify(data || {}) });
}

/** Listen for a CEP event; the handler gets the parsed data. */
function addEventListener(type, handler) {
  const n = native();
  if (!n) return;
  n.addEventListener(type, (ev) => handler(parseData(ev && ev.data)), null);
}

const xmlEscape = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" }[c]));

/** Panel menu (the ☰ on the panel tab). items: [{ id, label } | "-"] */
function setFlyoutMenu(items, onClick) {
  const n = native();
  if (!n) return false;
  const xml = "<Menu>" + items.map((it) => (it === "-" ? '<MenuItem Label="---" />' : `<MenuItem Id="${xmlEscape(it.id)}" Label="${xmlEscape(it.label)}" Enabled="true" Checked="false" />`)).join("") + "</Menu>";
  n.invokeSync("setPanelFlyoutMenu", xml);
  addEventListener(EVENTS.flyoutClicked, (d) => { if (d && d.menuId) onClick(d.menuId); });
  return true;
}

/** One of CEP's system paths ("hostApplication", "myDocuments", "userData"...) as a plain path; "" when unknown. */
function systemPath(name) {
  try {
    const raw = String(native().getSystemPath(name) || "");
    return decodeURIComponent(raw.replace(/^file:\/\/\/?(?=[A-Za-z]:)/, "").replace(/^file:\/\//, ""));
  } catch {
    return "";
  }
}

/** Open a web address in the system's browser. */
function openUrl(url) {
  const util = typeof window !== "undefined" && window.cep && window.cep.util;
  if (!util || typeof util.openURLInDefaultBrowser !== "function") return false;
  try { util.openURLInDefaultBrowser(String(url)); return true; } catch { return false; }
}

/** Which story panel this is: 1 for the first, 2 to 4 for AI Storyboard 2 to 4. */
function panelNumber() {
  let id = "";
  try { id = String(native().getExtensionId() || ""); } catch { id = ""; }
  const i = PANELS.indexOf(id);
  return i < 0 ? 1 : i + 1;
}

function openExtension(id) {
  try { native().requestOpenExtension(id, ""); } catch { /* ignore */ }
}

/**
 * Native open dialog. Returns the chosen path(s), or [] when cancelled.
 * opts: { folder: boolean, title, types: ["png", ...] }
 */
function showOpenDialog({ folder = false, title = "", types = [] } = {}) {
  const fsApi = typeof window !== "undefined" && window.cep && window.cep.fs;
  if (!fsApi) throw new Error("File dialogs are not available");
  const fn = fsApi.showOpenDialogEx || fsApi.showOpenDialog;
  const res = fn.call(fsApi, false, folder, title, "", types);
  if (!res || res.err) return [];
  return (res.data || []).map((p) => decodeURIComponent(String(p).replace(/^file:\/\/\/?(?=[A-Za-z]:)/, "").replace(/^file:\/\//, "")));
}

module.exports = { EVENTS, EXTENSIONS, PANELS, panelNumber, available, evalScript, hostEnvironment, dispatchEvent, addEventListener, setFlyoutMenu, openExtension, openUrl, systemPath, showOpenDialog, xmlEscape };
