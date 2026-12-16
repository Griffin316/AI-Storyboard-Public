/* The panel's own tabs on the phone: Script, Shots, Cast, Locations, Score and Publish, drawn by the
 * panel exactly as on the PC, with the panel's stylesheet. Buttons and fields act on the PC's panel;
 * pictures and videos come from the story folder. A video or voice the panel would play in Premiere's
 * Source Monitor plays on the phone instead. The ⋯ menus (and a long press on a shot) open as a sheet
 * at the bottom. It is shown inside the phone page's "Story" tab, and can be opened on its own. */

const PANEL = String.raw`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8"/>
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover"/>
<title>AI Storyboard: story</title>
<link rel="stylesheet" href="/panel.css"/>
<style>
:root { --fs: 13px; --bg: #1d1e22; }
html, body { background: var(--bg); }
#app { height: auto; min-height: 100vh; }
.body { overflow: visible; padding: 10px 12px 90px; }
.subtabs { position: sticky; top: 0; z-index: 10; background: var(--bg); display: flex; flex-wrap: nowrap; overflow-x: auto; border-bottom: 1px solid var(--line); -webkit-overflow-scrolling: touch; }
.subtabs .tab { flex: none; padding: 10px 12px; font-size: 14px; }
button { min-height: 34px; }
.icon { min-width: 34px; }
input, textarea, select { font-size: 16px !important; } /* no zoom when typing on a phone */
.ctxmenu { display: none; }
.actsheet { position: fixed; left: 0; right: 0; bottom: 0; z-index: 30; background: var(--menu, #303030); border-top: 1px solid var(--line2); border-radius: 14px 14px 0 0; padding: 6px 0 calc(10px + env(safe-area-inset-bottom)); max-height: 70vh; overflow-y: auto; box-shadow: 0 -8px 30px rgba(0,0,0,.5); }
.actsheet .it { padding: 13px 18px; font-size: 15px; }
.actsheet .it:active { background: var(--hover); }
.actsheet .sep { height: 1px; background: var(--line); margin: 4px 0; }
.shade { position: fixed; inset: 0; z-index: 29; background: rgba(0,0,0,.4); }
.toast { position: fixed; left: 12px; right: 12px; bottom: 16px; z-index: 40; background: #333; color: #eee; padding: 10px 14px; border-radius: 10px; font-size: 14px; box-shadow: 0 4px 20px rgba(0,0,0,.5); }
.player { position: fixed; inset: 0; z-index: 50; background: #000; display: flex; flex-direction: column; }
.player video { flex: 1; width: 100%; min-height: 0; }
.player .bar { display: flex; gap: 8px; align-items: center; padding: 10px 12px calc(10px + env(safe-area-inset-bottom)); background: #111; color: #ddd; }
.hidden { display: none !important; }
.pc-hide { display: block !important; }
.media.pc-hide { display: flex !important; }
.pc-only { display: none !important; }
/* Pictures of characters and places: small enough on a phone to scroll past several. */
img.sheet { width: auto; max-width: 100%; max-height: 45vh; margin: 0 auto; }
.note-pc { margin: 30px 10px; text-align: center; color: var(--muted); }
</style>
</head>
<body>
<div id="app">
  <div class="tabs subtabs" id="subtabs"></div>
  <div class="body" id="view"><div class="note-pc">Loading…</div></div>
</div>
<div id="shade" class="shade hidden"></div>
<div id="sheet" class="actsheet hidden"></div>
<div id="toast" class="toast hidden"></div>
<div id="player" class="player hidden"><video id="video" controls playsinline autoplay preload="metadata"></video><div class="bar"><span id="ptitle" style="flex:1"></span><button id="pclose">Close</button></div></div>
<audio id="audio" class="hidden"></audio>
<input type="file" id="pick" class="hidden" style="display:none"/>
<script>
(function () {
  var TABS = [["script", "Script"], ["shots", "Shots"], ["cast", "Cast"], ["locations", "Locations"], ["score", "Score"], ["cuts", "Cuts"], ["publish", "Publish"]];
  var token = "";
  try { token = localStorage.getItem("aisb-remote-token") || ""; } catch (e) {}
  // Opened for another story panel (another port of the PC): the phone page hands over its key.
  var hk = /[#&]t=([^&]+)/.exec(location.hash || "");
  if (hk) { token = decodeURIComponent(hk[1]); try { localStorage.setItem("aisb-remote-token", token); } catch (e) {} try { history.replaceState(null, "", location.pathname); } catch (e) {} }
  var tab = "shots";
  try { tab = localStorage.getItem("aisb-remote-tab") || "shots"; } catch (e) {}
  var last = "", hold = 0, timer = null, toastTimer = null;
  var $ = function (id) { return document.getElementById(id); };
  var view = $("view");
  var media = function (f) { return "/media?f=" + encodeURIComponent(f) + "&t=" + encodeURIComponent(token); };

  function api(method, url, body) {
    return fetch(url, { method: method, headers: { "Content-Type": "application/json", "X-Remote-Token": token }, body: body ? JSON.stringify(body) : undefined, cache: "no-store" })
      .then(function (r) { return r.json().catch(function () { return {}; }).then(function (j) { if (!r.ok) throw new Error(r.status === 401 ? "This phone is not paired: open the Chat tab and pair it." : j.error || ("HTTP " + r.status)); return j; }); });
  }
  function toast(msg) {
    if (!msg) return;
    $("toast").textContent = msg; $("toast").classList.remove("hidden");
    clearTimeout(toastTimer); toastTimer = setTimeout(function () { $("toast").classList.add("hidden"); }, 3500);
  }
  function drawTabs() {
    $("subtabs").innerHTML = TABS.map(function (t) { return '<div class="tab' + (t[0] === tab ? " active" : "") + '" data-subtab="' + t[0] + '">' + t[1] + "</div>"; }).join("");
  }
  // A field being typed in, or a video playing on the page: the page is not drawn again under it.
  function editing() {
    var a = document.activeElement;
    if (a && view.contains(a) && /^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName)) return true;
    if (view.__trimDragging) return true;
    return Array.prototype.some.call(view.querySelectorAll("video"), function (v) { return !v.paused; });
  }
  var seekTo = {}; // the players' places, kept when the page is drawn again
  /*TRIMDRAG*/
  // The in and out dragged on a shot's bar: the player shows the frame; on release the PC is told.
  trimDrag(view, { fps: 24, commit: function (box, which, t) {
    if (box.dataset.key) seekTo[box.dataset.key] = t;
    run("cutTrimTo", { cut: box.dataset.cut, shot: box.dataset.shot, which: which, t: t.toFixed(3) }, null);
  } });
  function fixMedia() {
    view.querySelectorAll("img[data-thumb]").forEach(function (img) { img.src = media(img.dataset.thumb); img.loading = "lazy"; });
    view.querySelectorAll("video[data-video]").forEach(function (v) {
      v.src = media(v.dataset.video); v.setAttribute("playsinline", "");
      var k = v.dataset.key;
      if (k && seekTo[k] != null) v.addEventListener("loadedmetadata", function () { try { v.currentTime = seekTo[k]; } catch (e) {} }, { once: true });
    });
  }
  function load(force) {
    clearTimeout(timer);
    if (!token) { view.innerHTML = '<div class="note-pc">Pair this phone first (the Chat tab).</div>'; return; }
    var ask = (force || (!editing() && Date.now() > hold && !document.hidden)) ? api("GET", "/api/view?tab=" + tab) : Promise.resolve(null);
    ask.then(function (r) {
      if (r && r.html !== last) {
        view.querySelectorAll("video.trimplayer").forEach(function (v) { if (v.dataset.key) seekTo[v.dataset.key] = v.currentTime; });
        var y = window.scrollY;
        last = r.html;
        view.innerHTML = r.html;
        fixMedia();
        if (!force) window.scrollTo(0, y);
      }
    }).catch(function (e) { toast(e.message); })
      .then(function () { timer = setTimeout(load, document.hidden ? 10000 : 3000); });
  }
  function play(file, title) {
    if (/\.(wav|mp3)$/i.test(file)) { var a = $("audio"); a.src = media(file); a.play().catch(function () {}); toast("Playing " + (title || "the voice")); return; }
    $("video").src = media(file); $("ptitle").textContent = title || file.split("/").pop();
    $("player").classList.remove("hidden");
    var p = $("video").play(); if (p && p.catch) p.catch(function () {});
  }
  $("pclose").onclick = function () { var v = $("video"); v.pause(); v.removeAttribute("src"); v.load(); $("player").classList.add("hidden"); };
  function closeSheet() { $("sheet").classList.add("hidden"); $("shade").classList.add("hidden"); }
  $("shade").onclick = closeSheet;
  function sheet(items) {
    $("sheet").innerHTML = items.map(function (it, i) { return it === "-" ? '<div class="sep"></div>' : '<div class="it" data-i="' + i + '">' + String(it.label).replace(/[&<>]/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c]; }) + "</div>"; }).join("");
    $("sheet").classList.remove("hidden"); $("shade").classList.remove("hidden");
    $("sheet").onclick = function (ev) {
      var el = ev.target.closest(".it"); if (!el) return;
      var it = items[Number(el.dataset.i)]; closeSheet();
      run(it.action, it.data || {}, null);
    };
  }
  function run(action, data, el) {
    return api("POST", "/api/do", { action: action, data: data }).then(function (r) {
      if (r.play) return play(r.play, r.title);
      if (r.menu) return r.menu.length ? sheet(r.menu) : toast("Nothing to do here");
      if (r.message) toast(r.message);
      // A button that asks once more ("Delete?"): it shows the question, and the next press goes ahead.
      if (el && r.dataset) {
        var changed = false;
        Object.keys(r.dataset).forEach(function (k) { if (el.dataset[k] !== r.dataset[k]) { el.dataset[k] = r.dataset[k]; changed = true; } });
        if (r.text && r.text !== el.textContent) { el.textContent = r.text; changed = true; }
        if (changed) { hold = Date.now() + 6000; return; }
      }
      setTimeout(function () { load(true); }, 350);
    }).catch(function (e) { toast(e.message); });
  }
  $("subtabs").addEventListener("click", function (ev) {
    var t = ev.target.closest("[data-subtab]"); if (!t) return;
    tab = t.dataset.subtab; try { localStorage.setItem("aisb-remote-tab", tab); } catch (e) {}
    last = ""; drawTabs(); window.scrollTo(0, 0); load(true);
  });
  // A file of the user's own (a picture, a recording, a song): chosen on the phone, a sound made a WAV here
  // (the PC may not read the phone's formats), sent to the story folder, then the button is pressed with it.
  function wav(buf, mono) {
    var ch = Math.min(mono ? 1 : 2, buf.numberOfChannels), n = buf.length, rate = buf.sampleRate;
    var data = [], c, i;
    for (c = 0; c < buf.numberOfChannels; c++) data.push(buf.getChannelData(c));
    var out = new DataView(new ArrayBuffer(44 + n * ch * 2));
    var str = function (o, t) { for (var k = 0; k < t.length; k++) out.setUint8(o + k, t.charCodeAt(k)); };
    str(0, "RIFF"); out.setUint32(4, 36 + n * ch * 2, true); str(8, "WAVE"); str(12, "fmt ");
    out.setUint32(16, 16, true); out.setUint16(20, 1, true); out.setUint16(22, ch, true); out.setUint32(24, rate, true);
    out.setUint32(28, rate * ch * 2, true); out.setUint16(32, ch * 2, true); out.setUint16(34, 16, true); str(36, "data"); out.setUint32(40, n * ch * 2, true);
    var p = 44;
    for (i = 0; i < n; i++) {
      for (c = 0; c < ch; c++) {
        var x = mono && data.length > 1 ? (data[0][i] + data[1][i]) / 2 : data[c][i];
        x = x > 1 ? 1 : x < -1 ? -1 : x;
        out.setInt16(p, Math.round(x * 32767), true); p += 2;
      }
    }
    return out.buffer;
  }
  function own(kind, action, data, el) {
    var pick = $("pick");
    pick.value = "";
    pick.accept = kind === "image" ? "image/*" : "audio/*";
    pick.onchange = function () {
      var f = pick.files && pick.files[0]; if (!f) return;
      toast(kind === "image" ? "Sending the picture…" : "Reading the sound…");
      f.arrayBuffer().then(function (raw) {
        if (kind !== "audio" || /wav/i.test(f.type)) return { body: raw, mime: f.type || (kind === "image" ? "image/jpeg" : "audio/wav"), duration: 0 };
        var AC = window.AudioContext || window.webkitAudioContext;
        if (!AC) return { body: raw, mime: f.type || "audio/mpeg", duration: 0 };
        var ac = new AC();
        return new Promise(function (res, rej) { var r = ac.decodeAudioData(raw.slice(0), res, rej); if (r && r.then) r.then(res, rej); })
          .then(function (buf) { try { ac.close(); } catch (e) {} return { body: wav(buf, action === "ownLine"), mime: "audio/wav", duration: buf.duration }; },
            function () { try { ac.close(); } catch (e) {} return { body: raw, mime: f.type || "audio/mpeg", duration: 0 }; });
      }).then(function (u) {
        toast("Sending " + (u.body.byteLength > 1048576 ? Math.round(u.body.byteLength / 1048576) + " MB" : "it") + "…");
        var q = "/api/upload?purpose=own&mime=" + encodeURIComponent(u.mime) + "&name=" + encodeURIComponent(f.name || "") + "&duration=" + (u.duration || "");
        return fetch(q, { method: "POST", headers: { "Content-Type": "application/octet-stream", "X-Remote-Token": token }, body: u.body })
          .then(function (r) { return r.json().catch(function () { return {}; }).then(function (j) { if (!r.ok || !j.ok) throw new Error(j.error || ("HTTP " + r.status)); return j; }); });
      }).then(function (j) {
        var d = {}; Object.keys(data).forEach(function (k) { d[k] = data[k]; });
        d.file = j.file; d.name = f.name || ""; if (j.duration) d.duration = String(j.duration);
        delete d.own;
        return run(action, d, el);
      }).catch(function (e) { toast(e.message || String(e)); });
    };
    pick.click();
  }
  function copy(id) {
    var t = document.getElementById(id); if (!t) return;
    var ro = t.readOnly; t.readOnly = false; t.focus(); t.select();
    var ok = false; try { ok = document.execCommand("copy"); } catch (e) {}
    t.readOnly = ro; t.blur();
    toast(ok ? "Copied" : "Selected: copy it from the menu");
  }
  view.addEventListener("click", function (ev) {
    var el = ev.target.closest("[data-action]");
    if (!el || el.disabled) return;
    ev.preventDefault();
    var a = el.dataset.action;
    if (a === "copyJson") return copy(el.dataset.target);
    // The in/out editor: its player is here, on the phone.
    var box = el.closest(".trimedit"), pv = box && box.querySelector("video.trimplayer");
    if (a === "trimNudge") { if (pv) { pv.pause(); pv.currentTime = Math.max(0, pv.currentTime + Number(el.dataset.d) / 24); } return; }
    if (a === "trimPreview") {
      if (!pv) return;
      var from = Number(box.dataset.in) || 0, to = Number(box.dataset.out) || pv.duration;
      pv.currentTime = from;
      var stop = function () { if (pv.currentTime >= to - 0.02) { pv.pause(); pv.removeEventListener("timeupdate", stop); } };
      pv.addEventListener("timeupdate", stop);
      var pp = pv.play(); if (pp && pp.catch) pp.catch(function () {});
      return;
    }
    if ((a === "cutSetIn" || a === "cutSetOut") && pv) {
      pv.pause();
      if (box.dataset.key) seekTo[box.dataset.key] = pv.currentTime;
      var td = {}; Object.keys(el.dataset).forEach(function (k) { td[k] = el.dataset[k]; });
      td.t = pv.currentTime.toFixed(3);
      return run(a, td, el);
    }
    if (el.dataset.own) {
      var od = {}; Object.keys(el.dataset).forEach(function (k) { od[k] = el.dataset[k]; });
      return own(el.dataset.own, a, od, el);
    }
    if (a === "tab") {
      var to = el.dataset.tab;
      if (TABS.some(function (t) { return t[0] === to; })) { tab = to; last = ""; drawTabs(); window.scrollTo(0, 0); load(true); }
      else toast(to === "log" ? "The phone's Activity tab shows what is running." : "That page is on the PC.");
      return;
    }
    var data = {}; Object.keys(el.dataset).forEach(function (k) { data[k] = el.dataset[k]; });
    run(a, data, el);
  });
  // A long press on a shot or a line opens its menu, as a right-click does on the PC.
  view.addEventListener("contextmenu", function (ev) {
    var el = ev.target.closest("[data-menu]"); if (!el) return;
    ev.preventDefault();
    run("menu", { menu: el.dataset.menu }, null);
  });
  view.addEventListener("change", function (ev) {
    var el = ev.target; if (!el.dataset || !el.dataset.bind) return;
    api("POST", "/api/bind", { bind: el.dataset.bind, value: el.value, checked: !!el.checked, type: el.type || "" })
      .then(function (r) { if (r && r.message) toast(r.message); hold = 0; setTimeout(function () { load(true); }, 300); })
      .catch(function (e) { toast(e.message); });
  });
  document.addEventListener("visibilitychange", function () { if (!document.hidden) load(); });
  drawTabs();
  load(true);
})();
</script>
</body>
</html>`;

const { trimDrag } = require("../lib/trimdrag.js");

module.exports = { PANEL: PANEL.replace("/*TRIMDRAG*/", trimDrag.toString()) };
