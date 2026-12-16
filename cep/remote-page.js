/* The page the phone remote serves: one file, no outside scripts. It pairs with the 6-digit code from
 * Settings, then asks the panel what it is doing every two seconds. Three tabs: Chat (the assistant),
 * Activity (what runs, what was made, the main buttons) and Videos (rendered films, Shorts and each
 * shot's clip, with a player that can play the clips one after the other). */

const PAGE = String.raw`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8"/>
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover"/>
<meta name="theme-color" content="#16171c"/>
<meta name="apple-mobile-web-app-capable" content="yes"/>
<link rel="manifest" href="/manifest.webmanifest"/>
<title>AI Storyboard</title>
<style>
:root { --bg:#16171c; --card:#20222a; --inset:#2a2d37; --line:#343846; --text:#e8e9ee; --muted:#9a9fb0; --accent:#8e9cff; --accent-soft:rgba(142,156,255,.16); --ok:#52c891; --warn:#efb155; --err:#ff7b7b; }
* { box-sizing: border-box; }
html, body { margin:0; background:var(--bg); color:var(--text); font:15px/1.45 -apple-system, system-ui, "Segoe UI", Roboto, sans-serif; }
body { padding-bottom: env(safe-area-inset-bottom); }
header { position:sticky; top:0; z-index:5; background:var(--bg); border-bottom:1px solid var(--line); padding:10px 14px 0; }
header .top { display:flex; align-items:center; gap:8px; }
header h1 { font-size:16px; margin:0; flex:1; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
.dot { width:9px; height:9px; border-radius:50%; background:var(--muted); flex:none; }
.dot.on { background:var(--ok); } .dot.busy { background:var(--accent); animation:pulse 1.2s infinite; } .dot.off { background:var(--err); }
@keyframes pulse { 50% { opacity:.35; } }
nav { display:flex; gap:4px; margin-top:8px; }
nav button { flex:1; background:none; border:0; border-bottom:2px solid transparent; color:var(--muted); padding:9px 0; font-size:14px; font-weight:600; }
nav button.on { color:var(--text); border-color:var(--accent); }
nav .count { display:inline-block; min-width:18px; padding:0 5px; margin-left:4px; border-radius:9px; background:var(--accent); color:#111; font-size:11px; }
main { padding:12px 14px 120px; }
.hidden { display:none !important; }
.sheetbox { position:fixed; inset:0; background:rgba(0,0,0,.55); z-index:50; display:flex; align-items:flex-end; }
.sheetbox.hidden { display:none; }
.sheetin { background:var(--panel, #1d1e22); width:100%; max-height:80vh; overflow:auto; padding:16px 16px calc(16px + env(safe-area-inset-bottom)); border-radius:14px 14px 0 0; }
.sheetin input { background:var(--inset); color:var(--text); border:1px solid var(--line); border-radius:10px; padding:10px; font-size:16px; }
.storypick { background:var(--inset); color:var(--text); border:1px solid var(--line); border-radius:8px; padding:4px 6px; font-size:14px; max-width:46vw; margin-left:6px; }
button.btn { background:var(--inset); color:var(--text); border:1px solid var(--line); border-radius:10px; padding:10px 14px; font-size:15px; font-weight:600; }
.renderpick { display:inline-flex; gap:6px; align-items:center; }
.renderpick select { background:var(--inset); color:var(--text); border:1px solid var(--line); border-radius:10px; padding:10px 8px; font-size:15px; max-width:52vw; }
button.btn.primary { background:var(--accent); border-color:var(--accent); color:#111; }
button.btn.danger { background:transparent; border-color:var(--err); color:var(--err); }
button:disabled { opacity:.5; }
.row { display:flex; gap:8px; flex-wrap:wrap; align-items:center; }
.card { background:var(--card); border:1px solid var(--line); border-radius:12px; padding:12px; margin-bottom:10px; }
h2 { font-size:12px; letter-spacing:.06em; text-transform:uppercase; color:var(--muted); margin:16px 0 8px; }
.muted { color:var(--muted); } .small { font-size:13px; } .err { color:var(--err); }
.msg { margin:0 0 8px; padding:9px 12px; border-radius:14px; white-space:pre-wrap; word-break:break-word; }
.msg.md { white-space:normal; }
.msg.md p { margin:0 0 8px; } .msg.md p:last-child { margin-bottom:0; }
.msg.md ul, .msg.md ol { margin:0 0 8px; padding-left:22px; }
.msg.md code { font:13px ui-monospace, Menlo, monospace; background:var(--inset); padding:0 4px; border-radius:4px; }
.msg.user { background:var(--accent-soft); margin-left:40px; border-bottom-right-radius:4px; }
.msg.bot { background:var(--card); border:1px solid var(--line); margin-right:28px; border-bottom-left-radius:4px; }
.msg.tool { font:12px/1.4 ui-monospace, Menlo, monospace; color:var(--muted); padding:2px 6px; margin-bottom:6px; }
.ask { background:var(--card); border:1px solid var(--warn); border-radius:12px; padding:12px; margin:8px 0; }
.composer { position:fixed; left:0; right:0; bottom:0; z-index:6; background:var(--bg); border-top:1px solid var(--line); padding:8px 10px calc(8px + env(safe-area-inset-bottom)); display:flex; gap:8px; align-items:flex-end; }
.composer { flex-direction:column; align-items:stretch; }
.composer .row-in { display:flex; gap:8px; align-items:flex-end; }
.composer .pic { padding:10px 12px; font-size:18px; }
.pending { display:flex; gap:6px; overflow-x:auto; padding-bottom:4px; }
.pending .pp { position:relative; flex:none; }
.pending img, .chatpics img { height:64px; border-radius:8px; border:1px solid var(--line); display:block; }
.pending .pp button { position:absolute; top:2px; right:2px; background:rgba(0,0,0,.6); color:#fff; border:0; border-radius:50%; width:22px; height:22px; font-size:13px; line-height:22px; padding:0; }
.pending .up { height:64px; width:64px; border-radius:8px; border:1px dashed var(--line); display:flex; align-items:center; justify-content:center; color:var(--muted); font-size:12px; }
.chatpics { display:flex; gap:6px; flex-wrap:wrap; margin-bottom:6px; }
.composer textarea { flex:1; resize:none; min-height:44px; max-height:140px; background:var(--inset); color:var(--text); border:1px solid var(--line); border-radius:12px; padding:10px 12px; font:inherit; }
.job { display:flex; gap:10px; align-items:center; padding:8px 0; border-bottom:1px solid var(--line); }
.job:last-child { border-bottom:0; }
.job .grow, .grow { flex:1; min-width:0; }
.prog { color:var(--accent); font-size:13px; }
.thumbs { display:flex; gap:6px; overflow-x:auto; margin-top:6px; }
.thumbs img, .thumbs .vid { height:64px; border-radius:6px; flex:none; background:var(--inset); }
.thumbs .vid { width:96px; display:flex; align-items:center; justify-content:center; color:var(--accent); font-size:22px; border:1px solid var(--line); }
.item { display:flex; gap:10px; align-items:center; padding:10px 0; border-bottom:1px solid var(--line); }
.item:last-child { border-bottom:0; }
.item .play { width:40px; height:40px; border-radius:50%; background:var(--accent); color:#111; border:0; font-size:16px; flex:none; }
.player { position:fixed; inset:0; z-index:20; background:#000; display:flex; flex-direction:column; }
.player video { flex:1; width:100%; min-height:0; background:#000; }
.player .bar { display:flex; gap:8px; align-items:center; padding:10px 12px calc(10px + env(safe-area-inset-bottom)); background:#111; }
.pair { max-width:360px; margin:40px auto; text-align:center; }
.pair input { width:100%; font-size:28px; letter-spacing:.3em; text-align:center; padding:12px; border-radius:12px; border:1px solid var(--line); background:var(--inset); color:var(--text); margin:14px 0; }
.pair input.name { font-size:16px; letter-spacing:0; }
.state { font-size:12px; padding:2px 8px; border-radius:9px; background:var(--inset); color:var(--muted); }
.state.failed { color:var(--err); } .state.done { color:var(--ok); }
.empty { color:var(--muted); text-align:center; padding:30px 10px; }
iframe.story { position:fixed; left:0; right:0; bottom:0; width:100%; border:0; background:#1d1e22; z-index:4; height:auto; }
</style>
</head>
<body>
<div id="pair" class="pair hidden">
  <h1>AI Storyboard</h1>
  <p class="muted">On the PC, open the panel's <b>Settings</b>, <b>Phone remote</b>, and type the 6-digit code shown there.</p>
  <input id="code" inputmode="numeric" autocomplete="one-time-code" maxlength="7" placeholder="000000"/>
  <input id="pname" class="name" maxlength="40" placeholder="Name of this phone"/>
  <button class="btn primary" id="pairbtn" style="width:100%">Pair this phone</button>
  <p id="pairmsg" class="err small"></p>
</div>
<div id="newstory" class="sheetbox hidden">
  <div class="sheetin">
    <h2>Another story</h2>
    <p class="muted small">It opens in a story panel of its own on the PC (AI Storyboard 2 to 4); this phone switches to it.</p>
    <div id="newstory-list"></div>
    <h3 style="margin-top:12px">A new music video</h3>
    <p class="muted small">Your song: its vocals are isolated, it is cut into shots and the pictures are written, in a story panel of its own.</p>
    <button class="btn" id="newstory-song" style="width:100%">Choose the song…</button>
    <input type="file" id="newstory-file" accept="audio/*" style="display:none"/>
    <h3 style="margin-top:12px">A new story</h3>
    <input id="newstory-name" maxlength="60" placeholder="Its name, e.g. Night Shift" style="width:100%;box-sizing:border-box"/>
    <textarea id="newstory-about" rows="3" maxlength="2000" placeholder="What is it about? (optional: the assistant asks you in the chat)" style="width:100%;box-sizing:border-box;margin-top:6px;background:var(--inset);color:var(--text);border:1px solid var(--line);border-radius:10px;padding:10px;font-size:16px"></textarea>
    <p class="muted small">It opens on the chat: the assistant sets the story up with you (the idea, who is in it, how long, the look), writes the script and makes the shots.</p>
    <div class="row" style="margin-top:8px"><button class="btn primary" id="newstory-make">Make it</button><button class="btn" id="newstory-close">Cancel</button></div>
  </div>
</div>
<div id="app" class="hidden">
  <header>
    <div class="top"><span id="dot" class="dot"></span><h1 id="title">AI Storyboard</h1><select id="storypick" class="storypick hidden" title="The story to work on: each AI Storyboard panel open on the PC"></select><span id="ver" class="muted small"></span></div>
    <nav>
      <button data-tab="chat" class="on">Chat</button>
      <button data-tab="story">Story</button>
      <button data-tab="activity">Activity<span id="jobcount" class="count hidden"></span></button>
      <button data-tab="videos">Videos</button>
    </nav>
  </header>
  <main>
    <section id="tab-story" class="hidden"><iframe id="story" title="The story" class="story"></iframe></section>
    <section id="tab-chat">
      <div id="chat"></div>
      <div id="asking"></div>
    </section>
    <section id="tab-activity" class="hidden">
      <div class="card" id="pc"></div>
      <div class="row" id="buttons"></div>
      <h2>Running now</h2><div class="card" id="jobs"></div>
      <h2>Made recently</h2><div id="recent"></div>
      <h2>Log</h2><div class="card small" id="log"></div>
    </section>
    <section id="tab-videos" class="hidden">
      <h2>The film, rendered</h2><div class="card" id="films"></div>
      <h2>Shorts</h2><div class="card" id="shorts"></div>
      <h2>Each shot's clip <button class="btn" id="playall" style="float:right;padding:4px 10px;font-size:13px">Play all</button></h2><div class="card" id="clips"></div>
    </section>
  </main>
  <div class="composer" id="composer">
    <div id="pending" class="pending hidden"></div>
    <div class="row-in">
      <button class="btn pic" id="pick" title="Add a picture">&#128247;</button>
      <input type="file" id="picfile" accept="image/*" multiple class="hidden"/>
      <textarea id="text" rows="1" placeholder="Tell the assistant…"></textarea>
      <button class="btn primary" id="send">Send</button>
    </div>
  </div>
</div>
<div id="player" class="player hidden">
  <video id="video" controls playsinline autoplay preload="metadata"></video>
  <div class="bar"><span id="ptitle" class="grow small"></span><button class="btn hidden" id="pnext">Next</button><button class="btn" id="pclose">Close</button></div>
</div>
<script>
(function () {
  /*MDLITE*/
  var KEY = "aisb-remote-token";
  var token = "";
  try { token = localStorage.getItem(KEY) || ""; } catch (e) {}
  var state = null, tab = "chat", lastChat = "", lastAct = "", lastVid = "", queue = [], qi = 0, timer = null, seenVersion = "", away = false;
  var $ = function (id) { return document.getElementById(id); };
  var esc = function (s) { return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]; }); };
  // Which story: each story panel on the PC has its own server (this page's, or one on another port of the PC).
  var storyPort = 0;
  try { storyPort = Number(localStorage.getItem("aisb-story-port")) || 0; } catch (e) {}
  var BASE = "";
  function setStory(port) {
    storyPort = Number(port) || 0;
    var here = Number(location.port) || (location.protocol === "https:" ? 443 : 80);
    BASE = storyPort && storyPort !== here ? location.protocol + "//" + location.hostname + ":" + storyPort : "";
    try { localStorage.setItem("aisb-story-port", String(storyPort || "")); } catch (e) {}
    lastChat = lastAct = lastVid = ""; seenVersion = "";
    var f = $("story"); if (f && f.getAttribute("src")) f.src = BASE + "/panel#t=" + encodeURIComponent(token);
  }
  var media = function (f) { return BASE + "/media?f=" + encodeURIComponent(f) + "&t=" + encodeURIComponent(token); };
  var time = function (s) { s = Math.round(Number(s) || 0); return s ? Math.floor(s / 60) + ":" + String(s % 60).padStart(2, "0") : ""; };

  function api(method, url, body) {
    var other = !!BASE;
    return fetch(BASE + url, { method: method, headers: { "Content-Type": "application/json", "X-Remote-Token": token }, body: body ? JSON.stringify(body) : undefined, cache: "no-store" })
      .then(function (r) { return r.json().catch(function () { return {}; }).then(function (j) {
        // Not known by another story's panel: back to this page's own story (the phone stays paired).
        if (r.status === 401 && other) { setStory(0); throw new Error("That story's panel does not know this phone yet: back to the first story."); }
        if (r.status === 401) { unpair(); throw new Error("pair"); }
        if (!r.ok) throw new Error(j.error || ("HTTP " + r.status)); return j; }); });
  }
  /** The stories open on the PC (one per AI Storyboard panel with its phone remote on), and "+ New story…". */
  var wantPanel = 0;
  try { wantPanel = Number(sessionStorage.getItem("aisb-want-panel")) || 0; } catch (e) {}
  function drawStories(s) {
    var list = (s.stories || []).slice().sort(function (a, b) { return a.panel - b.panel; });
    // A story opened on the PC from this phone's Story tab (an idea made a story of its own): follow it there.
    if (s.switchTo && s.switchTo.id) {
      var seenSw = ""; try { seenSw = sessionStorage.getItem("aisb-switch-seen") || ""; } catch (e) {}
      if (seenSw !== s.switchTo.id) { try { sessionStorage.setItem("aisb-switch-seen", s.switchTo.id); } catch (e) {} wantPanel = s.switchTo.panel; }
    }
    var pick = $("storypick");
    // A panel opened from here: switch to it as soon as its remote answers.
    if (wantPanel) {
      var hit = list.filter(function (x) { return x.panel === wantPanel; })[0];
      if (hit && hit.panel !== s.panel) {
        wantPanel = 0; try { sessionStorage.removeItem("aisb-want-panel"); } catch (e) {}
        setStory(hit.port);
        // A new story is set up in the chat: go there.
        var toChat = ""; try { toChat = sessionStorage.getItem("aisb-want-chat") || ""; sessionStorage.removeItem("aisb-want-chat"); } catch (e) {}
        if (toChat) { var cb = document.querySelector('nav button[data-tab="chat"]'); if (cb) cb.click(); }
        setTimeout(poll, 50); return;
      }
      if (hit) { wantPanel = 0; try { sessionStorage.removeItem("aisb-want-panel"); } catch (e) {} }
    }
    var cur = list.filter(function (x) { return x.panel === s.panel; })[0];
    var html = list.map(function (x) { return '<option value="' + x.port + '"' + (cur && x.port === cur.port ? " selected" : "") + ">" + esc((x.panel > 1 ? x.panel + ". " : "") + (x.title || "Untitled")) + "</option>"; }).join("")
      + (s.known ? '<option value="new">+ New story…</option>' : "");
    if (pick.innerHTML !== html && document.activeElement !== pick) pick.innerHTML = html;
    pick.classList.toggle("hidden", !list.length && !s.known);
  }
  $("storypick").onchange = function () {
    if (this.value === "new") { this.value = String(storyPort || (state && (state.stories || []).filter(function (x) { return x.panel === state.panel; }).map(function (x) { return x.port; })[0]) || ""); openNewStory(); return; }
    setStory(this.value); poll();
  };
  /** The sheet for another story: one the PC has had (not open now), or a new one by name. */
  function openNewStory() {
    var s = state || {}, open = (s.stories || []).map(function (x) { return String(x.folder || "").toLowerCase(); });
    var list = (s.known || []).filter(function (k) { return open.indexOf(String(k.folder).toLowerCase()) < 0; });
    $("newstory-list").innerHTML = list.length ? list.map(function (k, i) { return '<button class="btn" style="width:100%;text-align:left;margin:3px 0" data-i="' + i + '">' + esc(k.title) + "</button>"; }).join("") : '<div class="muted small">No other story on this PC yet.</div>';
    $("newstory-list").onclick = function (ev) { var b = ev.target.closest("button[data-i]"); if (b) startStory({ folder: list[Number(b.dataset.i)].folder }); };
    $("newstory-name").value = "";
    $("newstory").classList.remove("hidden");
  }
  function startStory(body) {
    var req = { name: "newStoryPanel" };
    if (body.folder) req.folder = body.folder;
    if (body.name) req.storyName = body.name; // "name" is the action's
    if (body.about) req.about = body.about;
    if (body.name) { try { sessionStorage.setItem("aisb-want-chat", "1"); } catch (e) {} }
    api("POST", "/api/action", req).then(function (r) {
      $("newstory").classList.add("hidden");
      if (r && r.panel) { wantPanel = r.panel; try { sessionStorage.setItem("aisb-want-panel", String(r.panel)); } catch (e) {} }
      if (r && r.message) alert(r.message);
      poll();
    }).catch(function (e) { alert(e.message); });
  }
  // The song goes to the story open now (as a WAV, made here, so the PC can read it), then into the new one.
  function wavOf(buf) {
    var ch = Math.min(2, buf.numberOfChannels), n = buf.length, rate = buf.sampleRate, data = [], c, i;
    for (c = 0; c < ch; c++) data.push(buf.getChannelData(c));
    var out = new DataView(new ArrayBuffer(44 + n * ch * 2));
    var str = function (o, t) { for (var k = 0; k < t.length; k++) out.setUint8(o + k, t.charCodeAt(k)); };
    str(0, "RIFF"); out.setUint32(4, 36 + n * ch * 2, true); str(8, "WAVE"); str(12, "fmt ");
    out.setUint32(16, 16, true); out.setUint16(20, 1, true); out.setUint16(22, ch, true); out.setUint32(24, rate, true);
    out.setUint32(28, rate * ch * 2, true); out.setUint16(32, ch * 2, true); out.setUint16(34, 16, true); str(36, "data"); out.setUint32(40, n * ch * 2, true);
    var p = 44;
    for (i = 0; i < n; i++) for (c = 0; c < ch; c++) { var x = data[c][i]; x = x > 1 ? 1 : x < -1 ? -1 : x; out.setInt16(p, Math.round(x * 32767), true); p += 2; }
    return out.buffer;
  }
  $("newstory-song").onclick = function () { $("newstory-file").value = ""; $("newstory-file").click(); };
  $("newstory-file").onchange = function () {
    var f = this.files && this.files[0]; if (!f) return;
    $("newstory-song").textContent = "Reading the song…";
    f.arrayBuffer().then(function (raw) {
      if (/wav/i.test(f.type)) return { body: raw, mime: "audio/wav" };
      var AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return { body: raw, mime: f.type || "audio/mpeg" };
      var ac = new AC();
      return new Promise(function (res, rej) { var r = ac.decodeAudioData(raw.slice(0), res, rej); if (r && r.then) r.then(res, rej); })
        .then(function (buf) { try { ac.close(); } catch (e) {} return { body: wavOf(buf), mime: "audio/wav", duration: buf.duration }; },
          function () { try { ac.close(); } catch (e) {} return { body: raw, mime: f.type || "audio/mpeg" }; });
    }).then(function (u) {
      $("newstory-song").textContent = "Sending the song (" + Math.max(1, Math.round(u.body.byteLength / 1048576)) + " MB)…";
      return fetch(BASE + "/api/upload?purpose=own&mime=" + encodeURIComponent(u.mime) + "&name=" + encodeURIComponent(f.name || "song") + "&duration=" + (u.duration || ""), { method: "POST", headers: { "Content-Type": "application/octet-stream", "X-Remote-Token": token }, body: u.body })
        .then(function (r) { return r.json().catch(function () { return {}; }).then(function (j) { if (!r.ok || !j.ok) throw new Error(j.error || ("HTTP " + r.status)); return j; }); });
    }).then(function (j) {
      return api("POST", "/api/action", { name: "newStoryPanel", song: j.file, songName: f.name || "" });
    }).then(function (r) {
      $("newstory").classList.add("hidden");
      if (r && r.panel) { wantPanel = r.panel; try { sessionStorage.setItem("aisb-want-panel", String(r.panel)); } catch (e) {} }
      if (r && r.message) alert(r.message);
      poll();
    }).catch(function (e) { alert(e.message || String(e)); })
      .then(function () { $("newstory-song").textContent = "Choose the song…"; });
  };
  $("newstory-make").onclick = function () { var n = $("newstory-name").value.trim(); if (n) startStory({ name: n, about: $("newstory-about").value.trim() }); };
  $("newstory-close").onclick = function () { $("newstory").classList.add("hidden"); };
  function unpair() { token = ""; try { localStorage.removeItem(KEY); } catch (e) {} show(); }
  function show() { $("pair").classList.toggle("hidden", !!token); $("app").classList.toggle("hidden", !token); if (token) poll(); }

  $("pairbtn").onclick = function () {
    $("pairmsg").textContent = "";
    fetch("/api/pair", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ code: $("code").value, name: $("pname").value || "Phone" }) })
      .then(function (r) { return r.json().then(function (j) { if (!r.ok) throw new Error(j.error || "Not paired"); return j; }); })
      .then(function (j) { token = j.token; try { localStorage.setItem(KEY, token); } catch (e) {} show(); })
      .catch(function (e) { $("pairmsg").textContent = e.message; });
  };

  document.querySelectorAll("nav button").forEach(function (b) {
    b.onclick = function () {
      tab = b.dataset.tab;
      document.querySelectorAll("nav button").forEach(function (x) { x.classList.toggle("on", x === b); });
      ["chat", "story", "activity", "videos"].forEach(function (t) { $("tab-" + t).classList.toggle("hidden", t !== tab); });
      // The story: the panel's own tabs, in a frame under the header (loaded the first time it is opened).
      if (tab === "story") { fitStory(); var f = $("story"); if (!f.getAttribute("src")) f.src = BASE + "/panel#t=" + encodeURIComponent(token); }
      lastAct = lastVid = "";
      $("composer").classList.toggle("hidden", tab !== "chat");
      draw();
      if (tab === "chat") window.scrollTo(0, document.body.scrollHeight);
    };
  });

  function fitStory() {
    var f = $("story"), top = document.querySelector("header").offsetHeight;
    f.style.top = top + "px"; f.style.height = (window.innerHeight - top) + "px";
  }
  window.addEventListener("resize", function () { if (tab === "story") fitStory(); });

  /* pictures for the assistant: made smaller on the phone, uploaded, then sent with the next message */
  var pending = [], uploading = 0;
  function drawPending() {
    var el = $("pending");
    el.classList.toggle("hidden", !pending.length && !uploading);
    el.innerHTML = pending.map(function (f, i) { return '<span class="pp"><img src="' + media(f) + '" alt=""/><button onclick="dropPic(' + i + ')">&times;</button></span>'; }).join("")
      + (uploading ? '<span class="up">sending…</span>' : "");
  }
  window.dropPic = function (i) { pending.splice(i, 1); drawPending(); };
  function shrink(file) {
    return new Promise(function (resolve, reject) {
      var img = new Image(), url = URL.createObjectURL(file);
      img.onload = function () {
        var k = Math.min(1, 1568 / Math.max(img.width, img.height));
        var c = document.createElement("canvas");
        c.width = Math.round(img.width * k); c.height = Math.round(img.height * k);
        c.getContext("2d").drawImage(img, 0, 0, c.width, c.height);
        URL.revokeObjectURL(url);
        resolve(c.toDataURL("image/jpeg", 0.86));
      };
      img.onerror = function () { URL.revokeObjectURL(url); reject(new Error("That picture could not be read")); };
      img.src = url;
    });
  }
  $("pick").onclick = function () { $("picfile").click(); };
  $("picfile").onchange = function () {
    var files = Array.prototype.slice.call(this.files || []);
    this.value = "";
    files.forEach(function (f) {
      uploading++; drawPending();
      shrink(f).then(function (data) { return api("POST", "/api/upload", { mime: "image/jpeg", data: data }); })
        .then(function (r) { if (r && r.file) pending.push(r.file); else if (r && r.error) alert(r.error); })
        .catch(function (e) { if (e.message !== "pair") alert(e.message); })
        .then(function () { uploading--; drawPending(); });
    });
  };
  function send() {
    var text = $("text").value.trim();
    if (!text && !pending.length) return;
    if (uploading) return alert("A picture is still being sent: wait a moment.");
    $("send").disabled = true;
    api("POST", "/api/ask", { text: text, pictures: pending.slice() }).then(function (r) {
      if (r && r.error) return alert(r.error);
      $("text").value = ""; pending = []; drawPending(); poll();
    })
      .catch(function (e) { if (e.message !== "pair") alert(e.message); })
      .then(function () { $("send").disabled = false; });
  }
  $("send").onclick = send;
  $("text").addEventListener("keydown", function (ev) { if (ev.key === "Enter" && !ev.shiftKey) { ev.preventDefault(); send(); } });
  $("text").addEventListener("input", function () { this.style.height = "auto"; this.style.height = Math.min(140, this.scrollHeight) + "px"; });

  window.act = function (name, extra) {
    var body = { name: name };
    if (extra) Object.keys(extra).forEach(function (k) { body[k] = extra[k]; });
    api("POST", "/api/action", body).then(function (r) { if (r && r.message) alert(r.message); poll(); }).catch(function (e) { if (e.message !== "pair") alert(e.message); });
  };
  // What "Render" renders: the film (the sequence open in Premiere), or one of the cuts (built with its own score, then rendered).
  var renderPick = "";
  try { renderPick = localStorage.getItem("aisb-render-pick") || ""; } catch (e) {}
  function renderPicker(cuts) {
    if (renderPick && !cuts.some(function (c) { return c.id === renderPick; })) renderPick = "";
    if (!cuts.length) return '<button class="btn" onclick="act(\'renderFilm\')">Render the film</button>';
    return '<span class="renderpick"><select id="rpick" onchange="pickRender(this.value)"><option value="">The film</option>'
      + cuts.map(function (c) { return '<option value="' + esc(c.id) + '"' + (c.id === renderPick ? " selected" : "") + ">" + esc(c.name) + "</option>"; }).join("")
      + '</select><button class="btn" onclick="renderChosen()">Render</button></span>';
  }
  window.pickRender = function (v) { renderPick = v || ""; try { localStorage.setItem("aisb-render-pick", renderPick); } catch (e) {} };
  window.renderChosen = function () {
    var sel = $("rpick"), id = sel ? sel.value : "", name = sel && sel.selectedIndex >= 0 ? sel.options[sel.selectedIndex].text : "the film";
    if (!id) return act("renderFilm");
    if (confirm("Build “" + name + "” with its own score and render it on the PC?")) act("renderFilm", { cut: id });
  };
  window.approve = function (ok) { api("POST", "/api/approve", { ok: ok }).then(poll).catch(function () {}); };

  /* the player: one video, or the shots' clips one after the other */
  function play(list, i) {
    queue = list; qi = i || 0;
    var it = queue[qi];
    $("video").src = media(it.file);
    $("ptitle").textContent = it.title + (queue.length > 1 ? "  (" + (qi + 1) + "/" + queue.length + ")" : "");
    $("pnext").classList.toggle("hidden", qi >= queue.length - 1);
    $("player").classList.remove("hidden");
    var p = $("video").play(); if (p && p.catch) p.catch(function () {});
  }
  $("video").addEventListener("ended", function () { if (qi < queue.length - 1) play(queue, qi + 1); });
  $("pnext").onclick = function () { if (qi < queue.length - 1) play(queue, qi + 1); };
  $("pclose").onclick = function () { $("video").pause(); $("video").removeAttribute("src"); $("video").load(); $("player").classList.add("hidden"); };
  window.playIn = function (group, i) { play(state.videos[group], i); };
  $("playall").onclick = function () { if (state && state.videos.clips.length) play(state.videos.clips, 0); };

  function list(group, empty) {
    var items = (state.videos[group] || []);
    if (!items.length) return '<div class="muted small">' + empty + '</div>';
    return items.map(function (v, i) {
      return '<div class="item"><button class="play" onclick="playIn(\'' + group + '\',' + i + ')">&#9654;</button><div class="grow"><div>' + esc(v.title) + '</div><div class="muted small">' + esc([time(v.seconds), v.note || ""].filter(Boolean).join(" · ")) + "</div></div></div>";
    }).join("");
  }

  function draw() {
    if (!state) return;
    var s = state, A = s.assistant;
    $("title").textContent = s.title || "AI Storyboard";
    $("ver").textContent = s.version ? "v" + s.version : "";
    $("dot").className = "dot " + (s.jobs.length || A.running ? "busy" : "on");
    $("jobcount").textContent = s.jobs.length; $("jobcount").classList.toggle("hidden", !s.jobs.length);
    // Chat: redrawn only when it changes, so the page does not jump while you read.
    var chat = JSON.stringify([A.transcript, A.running, A.pending]);
    if (chat !== lastChat) {
      lastChat = chat;
      var html = A.transcript.map(function (m) {
        var pics = (m.pictures || []).length ? '<div class="chatpics">' + m.pictures.map(function (f) { return '<img loading="lazy" src="' + media(f) + '" alt=""/>'; }).join("") + "</div>" : "";
        if (m.kind === "user") return '<div class="msg user">' + pics + esc(m.text) + "</div>";
        if (m.kind === "assistant") return '<div class="msg bot md">' + mdLite(m.text) + "</div>";
        if (m.kind === "tool") return '<div class="msg tool">&#9881; ' + esc(m.name) + pics + "</div>";
        if (m.kind === "error") return '<div class="msg tool err">' + esc(m.text) + "</div>";
        return '<div class="msg tool">' + esc(m.text) + "</div>";
      }).join("");
      $("chat").innerHTML = html || '<div class="empty">Tell the assistant what to do: edits, pictures, videos, the timeline, in plain words.</div>';
      $("asking").innerHTML = (A.pending ? '<div class="ask"><div>' + esc(A.pending.message) + '</div><div class="row" style="margin-top:10px"><button class="btn primary" onclick="approve(true)">Approve</button><button class="btn" onclick="approve(false)">Decline</button></div></div>' : "")
        + (A.running && !A.pending ? '<div class="msg tool">Working…</div>' : "");
      if (tab === "chat") window.scrollTo(0, document.body.scrollHeight);
    }
    $("send").textContent = A.running ? "Stop" : "Send";
    $("send").onclick = A.running ? function () { act("stopAssistant"); } : send;
    $("send").className = "btn " + (A.running ? "danger" : "primary");
    // The plugin on the PC: check, update, restart.
    var u = s.update || {};
    // Installed, but the panel on the PC still runs the version before it: Premiere has to start again to load it.
    if (u.installed && u.installed !== u.version) u.restart = true;
    $("pc").innerHTML = '<div class="row"><div class="grow"><b>AI Storyboard ' + esc(u.version || "") + '</b> on the PC'
      + (u.installing ? '<div class="prog">Installing ' + esc(u.latest) + '…</div>' : u.installed ? '<div class="prog">' + esc(u.installed) + ' is installed' + (u.restart ? ': restart Premiere to load it' : '') + '</div>' : u.newer ? '<div class="prog">' + esc(u.latest) + ' is available</div>' : u.checking ? '<div class="muted small">Checking…</div>' : u.status ? '<div class="muted small">' + esc(u.status) + '</div>' : '')
      + (u.error ? '<div class="err small">' + esc(u.error) + '</div>' : '') + '</div></div>'
      + '<div class="row" style="margin-top:8px">'
      + (u.installing || u.checking ? '' : '<button class="btn" onclick="act(\'checkUpdate\')">Check for updates</button>')
      + (u.newer && u.canInstall && !u.installing ? '<button class="btn primary" onclick="if(confirm(\'Install ' + esc(u.latest) + ' on the PC? The panel reloads.\'))act(\'installUpdate\')">Update now</button>' : '')
      + (u.canRestart && (u.restart || !u.installing) ? '<button class="btn' + (u.restart ? ' primary' : '') + '" onclick="if(confirm(\'Save the project and restart Premiere on the PC?\'))act(\'restartPremiere\')">Restart Premiere</button>' : '')
      + '</div>';
    var act = JSON.stringify([s.jobs, s.queued, s.film, s.recent, s.log, s.cuts]);
    if (tab === "activity" && act !== lastAct) {
      lastAct = act;
      $("buttons").innerHTML = (s.film ? "" : '<button class="btn primary" onclick="act(\'makeFilm\')">Make film</button>')
        + (s.jobs.length ? '<button class="btn danger" onclick="if(confirm(\'Stop every job?\'))act(\'abort\')">Abort all</button>' : "")
        + renderPicker(s.cuts || []);
      $("jobs").innerHTML = s.jobs.length ? s.jobs.map(function (j) { return '<div class="job"><span class="dot busy"></span><div class="grow"><div>' + esc(j.label) + '</div><div class="prog">' + esc(j.progress || "") + "</div></div></div>"; }).join("")
        + (s.queued ? '<div class="muted small" style="padding-top:6px">' + s.queued + " more waiting</div>" : "") : '<div class="muted small">Nothing is running.</div>';
      $("recent").innerHTML = s.recent.length ? s.recent.map(function (e) {
        var th = (e.outputs || []).map(function (o, i) { return o.kind === "image" ? '<img loading="lazy" src="' + media(o.file) + '" alt=""/>' : '<button class="vid" onclick="playRecent(\'' + e.id + "'," + i + ')">&#9654;</button>'; }).join("");
        return '<div class="card"><div class="row"><div class="grow">' + esc(e.label) + '</div><span class="state ' + esc(e.state) + '">' + esc(e.state) + "</span></div>" + (e.error ? '<div class="err small">' + esc(e.error) + "</div>" : "") + (th ? '<div class="thumbs">' + th + "</div>" : "") + "</div>";
      }).join("") : '<div class="muted small">Nothing yet.</div>';
      $("log").innerHTML = s.log.map(function (l) { return '<div class="' + (l.err ? "err" : "") + '">' + esc(l.msg) + "</div>"; }).join("") || '<span class="muted">Empty.</span>';
    }
    var vid = JSON.stringify(s.videos);
    if (tab === "videos" && vid !== lastVid) {
      lastVid = vid;
      $("films").innerHTML = list("films", "Not rendered yet. Render the film (Activity, or the Publish tab on the PC).");
      $("shorts").innerHTML = list("shorts", "No Short rendered yet.");
      $("clips").innerHTML = list("clips", "No shot has a clip yet.");
      $("playall").classList.toggle("hidden", !s.videos.clips.length);
    }
  }
  window.playRecent = function (id, i) {
    var e = state.recent.filter(function (x) { return x.id === id; })[0];
    if (e) play([{ file: e.outputs[i].file, title: e.label }], 0);
  };

  function poll() {
    clearTimeout(timer);
    if (!token) return;
    api("GET", "/api/state").then(function (s) {
      // A new version on the PC brings a new page: load it.
      var v = s.update && s.update.version;
      if (seenVersion && v && v !== seenVersion) { location.reload(); return; }
      if (v) seenVersion = v;
      if (away) { away = false; $("title").textContent = s.title || "AI Storyboard"; }
      state = s; drawStories(s); draw();
    })
      .catch(function (e) {
        if (e.message === "pair") return;
        // The story chosen is in a panel that was closed: back to this page's own story.
        if (BASE) { setStory(0); return; }
        $("dot").className = "dot off"; away = true; $("title").textContent = "The PC is not answering (reloading or restarting?)";
      })
      .then(function () { timer = setTimeout(poll, document.hidden ? 8000 : 2000); });
  }
  document.addEventListener("visibilitychange", function () { if (!document.hidden) poll(); });
  if (storyPort) setStory(storyPort);
  show();
})();
</script>
</body>
</html>`;

// The assistant's Markdown, drawn on the phone by the same function as in the panel.
const { mdLite } = require("../lib/markdown.js");
module.exports = { PAGE: PAGE.replace("/*MDLITE*/", mdLite.toString()) };
