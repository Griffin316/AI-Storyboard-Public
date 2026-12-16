/* Starts the panel inside CEP. The page has Node.js enabled (see CSXS/manifest.xml), so main.js and
 * its modules are loaded with Node's require from the extension folder; with --mixed-context they
 * share the page's document and window. */
(function () {
  var app = document.getElementById("app");
  function fail(message) {
    app.innerHTML = "";
    var box = document.createElement("div");
    box.style.cssText = "padding:16px;color:#e05a5a;font:12px sans-serif;white-space:pre-wrap";
    box.textContent = "AI Storyboard could not start.\n\n" + message;
    app.appendChild(box);
  }
  // Follow Premiere's own theme: its panel colour becomes the background, and a light theme switches the palette.
  function applySkin() {
    try {
      var skin = JSON.parse(window.__adobe_cep__.getHostEnvironment()).appSkinInfo;
      var c = skin && skin.panelBackgroundColor && skin.panelBackgroundColor.color;
      if (!c || typeof c.red !== "number") return;
      var r = Math.round(c.red), g = Math.round(c.green), b = Math.round(c.blue);
      document.documentElement.style.setProperty("--bg", "rgb(" + r + "," + g + "," + b + ")");
      document.documentElement.className = 0.299 * r + 0.587 * g + 0.114 * b > 140 ? "light" : "";
    } catch (e) { /* keep the built-in dark palette */ }
  }
  applySkin();
  try { window.__adobe_cep__.addEventListener("com.adobe.csxs.events.ThemeColorChanged", applySkin, null); } catch (e) { /* not in CEP */ }
  // If the panel dies while starting, show why instead of a blank panel.
  window.addEventListener("error", function (ev) {
    if (!app.firstChild) fail(String((ev && ev.error && ev.error.stack) || (ev && ev.message) || "Unknown error"));
  });
  window.addEventListener("unhandledrejection", function (ev) {
    var r = ev && ev.reason;
    if (!app.firstChild) fail(String((r && r.stack) || (r && r.message) || r || "Unknown error"));
  });
  // Still nothing after half a minute: say so, rather than stay blank.
  var watchdog = setTimeout(function () {
    if (!app.firstChild) fail("The panel did not draw itself within 30 seconds. Close this panel and open it again (Window, Extensions). If it stays blank, restart Premiere.");
  }, 30000);
  if (watchdog && typeof watchdog.unref === "function") watchdog.unref(); // never keeps a Node process alive (tests)
  try {
    var nodeRequire = (window.cep_node && window.cep_node.require) || (typeof require === "function" ? require : null);
    if (!nodeRequire) return fail("Node.js is not enabled for this panel. Reinstall the plugin so its manifest (with --enable-nodejs) is used.");
    var path = nodeRequire("path");
    // file:///C:/Users/me/.../cep/index.html  →  C:\Users\me\...\cep
    var page = decodeURIComponent(window.location.pathname);
    if (/^\/[A-Za-z]:\//.test(page)) page = page.slice(1);
    var here = typeof __dirname === "string" && __dirname ? __dirname : path.dirname(path.normalize(page));
    var main = path.join(here, "..", "main.js");
    if (!nodeRequire("fs").existsSync(main)) main = path.join(path.dirname(path.normalize(page)), "..", "main.js");
    // Story panels (AI Storyboard 2 to 4) may run in the same Node as the first one: the plugin's modules it
    // already loaded would be handed back as they are, and this panel would never start. Each panel loads its own.
    var root = path.resolve(path.dirname(main)).toLowerCase();
    var cache = nodeRequire.cache || (typeof require === "function" && require.cache) || null;
    var mainKey = path.resolve(main).toLowerCase();
    var loaded = cache && Object.keys(cache).some(function (k) { return path.resolve(k).toLowerCase() === mainKey; });
    if (loaded) Object.keys(cache).forEach(function (k) { if (path.resolve(k).toLowerCase().indexOf(root) === 0) delete cache[k]; });
    nodeRequire(main);
  } catch (e) {
    fail(String(e && e.stack ? e.stack : e));
  }
})();
