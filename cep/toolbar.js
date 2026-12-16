/* The "AI Storyboard Toolbar" panel in CEP: a thin strip to dock by the timeline.
 * It is a separate page from the main panel, so it only mirrors it: the main panel sends the
 * toolbar's HTML, and clicks here are sent back as actions. Plain browser script, no Node. */
(function () {
  var STATE = "com.wegenit.aistoryboard.toolbar.state";
  var ACTION = "com.wegenit.aistoryboard.toolbar.action";
  var HELLO = "com.wegenit.aistoryboard.toolbar.hello";
  var RELOAD = "com.wegenit.aistoryboard.toolbar.reload";
  var PANEL = "com.wegenit.aistoryboard.panel";
  var cep = window.__adobe_cep__;
  var root = document.getElementById("strip");
  var connected = false;

  function appId() {
    try { return JSON.parse(cep.getHostEnvironment()).appId || "PPRO"; } catch (e) { return "PPRO"; }
  }
  function send(type, data) {
    var id = "";
    try { id = cep.getExtensionId(); } catch (e) {}
    cep.dispatchEvent({ type: type, scope: "APPLICATION", appId: appId(), extensionId: id, data: JSON.stringify(data || {}) });
  }
  function parse(data) {
    if (typeof data !== "string") return data || {};
    try { return JSON.parse(data); } catch (e) { return {}; }
  }
  function showWaiting() {
    root.innerHTML = '<div class="strip"><div class="toolbar-main"><span class="small muted">Open the AI Storyboard panel to use the toolbar.</span>' +
      '<span class="grow"></span><button class="tool primary" data-open="1">Open panel</button></div></div>';
  }

  if (!cep) {
    root.textContent = "This page only works inside Premiere Pro.";
    return;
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
  document.addEventListener("contextmenu", function (ev) { ev.preventDefault(); });
  cep.addEventListener(STATE, function (ev) {
    var d = parse(ev && ev.data);
    if (typeof d.html !== "string") return;
    connected = true;
    root.innerHTML = d.html;
  }, null);
  root.addEventListener("click", function (ev) {
    var el = ev.target.closest ? ev.target.closest("[data-action],[data-open]") : null;
    if (!el || el.disabled) return;
    if (el.getAttribute("data-open")) {
      try { cep.requestOpenExtension(PANEL, ""); } catch (e) {}
      setTimeout(function () { send(HELLO, {}); }, 1500);
      return;
    }
    var data = {}, k;
    for (k in el.dataset) data[k] = el.dataset[k];
    send(ACTION, { action: el.getAttribute("data-action"), data: data });
  });

  // The plugin was updated: load this panel's new files too.
  cep.addEventListener(RELOAD, function () { setTimeout(function () { window.location.reload(); }, 200); }, null);

  showWaiting();
  send(HELLO, {});
  // The main panel may still be starting: ask again a few times.
  var tries = 0;
  var timer = setInterval(function () {
    if (connected || ++tries > 20) return clearInterval(timer);
    send(HELLO, {});
  }, 1500);
})();
