/* UXP host integration: panel flyout menu, Window > UXP Plugins commands, the toolbar panel,
 * native popup menus, file URLs and feature detection. Everything degrades quietly when a
 * capability is missing (older Premiere, or the test environment). */

function uxp() {
  try { return require("uxp"); } catch { return null; }
}

function info() {
  const u = uxp();
  const h = (u && u.host) || {};
  const uxpVersion = (u && u.versions && u.versions.uxp) || "?";
  return { name: h.name || "Premiere Pro", version: h.version || "?", uxp: uxpVersion, runtime: `UXP ${uxpVersion}` };
}

function features() {
  const u = uxp();
  let nativeMenu = false, video = false;
  try { nativeMenu = typeof document.createElement("menu").popupAt === "function"; } catch { /* no DOM */ }
  try { video = typeof document.createElement("video").play === "function"; } catch { /* no DOM */ }
  return {
    entrypoints: !!(u && u.entrypoints && u.entrypoints.setup),
    secureStorage: !!(u && u.storage && u.storage.secureStorage),
    abortController: typeof AbortController !== "undefined",
    nativeMenu, video,
  };
}

/**
 * Register the plugin's entry points. Must run once, synchronously, as early as possible
 * (UXP rejects late calls). commands: [{ id, label } | "-"]; ids must match manifest.json.
 * Returns true when registered.
 */
function setup({ panelId, toolbarPanelId, commands, onCommand, onToolbarPanel }) {
  const u = uxp();
  if (!u || !u.entrypoints || typeof u.entrypoints.setup !== "function") return false;
  const real = commands.filter((c) => c !== "-");
  try {
    u.entrypoints.setup({
      panels: {
        [panelId]: {
          show() {},
          menuItems: commands.map((c) => (c === "-" ? "-" : { id: c.id, label: c.label, enabled: true, checked: false })),
          invokeMenu(id) { onCommand(id); },
        },
        [toolbarPanelId]: {
          create(rootNode) { onToolbarPanel(rootNode); },
          show(rootNode) { onToolbarPanel(rootNode); },
        },
      },
      commands: Object.fromEntries(real.map((c) => [c.id, () => onCommand(c.id)])),
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * Show a native popup menu at panel coordinates. items: [{ label } | "-"].
 * Returns false when the host has no native menus (the caller draws its own).
 * Native menus matter in UXP because HTML can't be drawn over text fields.
 */
function popupMenu(items, x, y, onPick) {
  let menu;
  try {
    menu = document.createElement("menu");
    if (typeof menu.popupAt !== "function") return false;
    for (const old of document.querySelectorAll("menu[data-ai-menu]")) old.remove();
    menu.setAttribute("data-ai-menu", "1");
    for (const it of items) {
      if (it === "-") continue;
      const mi = document.createElement("menuitem");
      mi.setAttribute("label", it.label);
      mi.textContent = it.label;
      mi.addEventListener("click", () => onPick(it));
      menu.appendChild(mi);
    }
    document.body.appendChild(menu);
    menu.popupAt(Math.round(x), Math.round(y));
    return true;
  } catch {
    try { menu && menu.remove(); } catch { /* ignore */ }
    return false;
  }
}

/** file: URL for an OS path, in the form UXP documents ("file:/Users/…", "file:/C:/…"). */
function fileUrl(nativePath) {
  const p = String(nativePath || "").replace(/\\/g, "/");
  return "file:" + (p.startsWith("/") ? "" : "/") + p;
}

/** Open a web address in the system's browser. Returns false where the host does not allow it. */
function openUrl(url) {
  const u = uxp();
  try {
    if (!u || !u.shell || typeof u.shell.openExternal !== "function") return false;
    u.shell.openExternal(String(url));
    return true;
  } catch {
    return false;
  }
}

module.exports = { info, features, setup, popupMenu, fileUrl, openUrl };
