/* Dragging the in and out of a cut's shot on its bar (the in/out editor of the Cuts tab). The same code
 * runs in the panel and, injected into it, on the phone's page: plain old JavaScript, no modules inside.
 *
 * trimDrag(root, { fps, hold, commit(box, which, t), seek(box, t) }): on every .trimedit inside root (now
 * or later), a long press on its .trimbar (hold ms, 350 by default) puts the nearer handle (or the one
 * pressed) in move mode: it grows, the phone buzzes, and it follows the finger or the mouse; the bar and the
 * numbers follow, the player (if any) shows the frame, and on release commit() is told the new in or out.
 * A quick swipe over the bar still scrolls the page; a move before the hold cancels it. */

function trimDrag(root, opts) {
  var o = opts || {};
  var drag = null, pending = null;
  var fps = Number(o.fps) || 24;
  var hold = o.hold != null ? Number(o.hold) : 350;
  var frame = 1 / fps;
  function read(box) { return { a: Number(box.dataset.in) || 0, b: Number(box.dataset.out) || 0, full: Number(box.dataset.full) || 0 }; }
  function timeAt(ev, bar, full) {
    var r = bar.getBoundingClientRect();
    var x = Math.min(Math.max(ev.clientX - r.left, 0), r.width || 1);
    return Math.round(((x / (r.width || 1)) * full) * fps) / fps;
  }
  function pct(t, full) { return full > 0 ? Math.max(0, Math.min(100, (t / full) * 100)) : 0; }
  function draw(box, r) {
    var bar = box.querySelector(".trimbar");
    if (!bar) return;
    var range = bar.querySelector(".range"), hin = bar.querySelector('.h[data-h="in"]'), hout = bar.querySelector('.h[data-h="out"]');
    if (range) { range.style.left = pct(r.a, r.full).toFixed(2) + "%"; range.style.width = Math.max(0.5, pct(r.b, r.full) - pct(r.a, r.full)).toFixed(2) + "%"; }
    if (hin) hin.style.left = pct(r.a, r.full).toFixed(2) + "%";
    if (hout) hout.style.left = pct(r.b, r.full).toFixed(2) + "%";
    var read2 = box.querySelector(".trimread");
    if (read2) read2.innerHTML = "in <b>" + r.a.toFixed(2) + "s</b> · out <b>" + r.b.toFixed(2) + "s</b> · plays <b>" + (r.b - r.a).toFixed(2) + "s</b> of " + r.full.toFixed(2) + "s";
  }
  function seek(box, t) {
    if (o.seek) { o.seek(box, t); return; }
    var v = box.querySelector("video.trimplayer");
    if (v && v.readyState > 0) { try { v.pause(); v.currentTime = t; } catch (e) { /* not seekable yet */ } }
  }
  function move(ev) {
    var t = timeAt(ev, drag.bar, drag.r.full);
    if (drag.which === "in") drag.r.a = Math.max(0, Math.min(t, drag.r.b - frame));
    else drag.r.b = Math.min(drag.r.full, Math.max(t, drag.r.a + frame));
    draw(drag.box, drag.r);
    seek(drag.box, drag.which === "in" ? drag.r.a : drag.r.b);
  }
  function cancelPending() { if (pending) { clearTimeout(pending.timer); pending = null; } }
  function end(ev) {
    cancelPending();
    if (!drag || (ev && ev.pointerId != null && drag.id != null && ev.pointerId !== drag.id)) return;
    var d = drag;
    drag = null;
    root.__trimDragging = false;
    d.box.classList.remove("moving");
    var hh = d.bar.querySelector('.h[data-h="' + d.which + '"]');
    if (hh) hh.classList.remove("moving");
    if (ev && ev.type === "pointercancel") { draw(d.box, read(d.box)); return; } // taken away: nothing changes
    if (o.commit) o.commit(d.box, d.which, d.which === "in" ? d.r.a : d.r.b);
  }
  /** The long press is held: move mode. */
  function start(p) {
    pending = null;
    drag = { bar: p.bar, box: p.box, which: p.which, r: p.r, id: p.id };
    root.__trimDragging = true;
    p.box.classList.add("moving");
    var hh = p.bar.querySelector('.h[data-h="' + p.which + '"]');
    if (hh) hh.classList.add("moving");
    try { p.bar.setPointerCapture(p.id); } catch (e) { /* the moves still come to root */ }
    try { if (typeof navigator !== "undefined" && navigator.vibrate) navigator.vibrate(15); } catch (e) { /* no buzz here */ }
    move(p.last);
  }
  root.addEventListener("pointerdown", function (ev) {
    var bar = ev.target && ev.target.closest ? ev.target.closest(".trimbar") : null;
    if (!bar) return;
    var box = bar.closest(".trimedit");
    if (!box) return;
    var r = read(box);
    if (!(r.full > 0)) return;
    if (!(r.b > 0)) r.b = r.full;
    var handle = ev.target.closest(".h");
    var t = timeAt(ev, bar, r.full);
    var which = handle ? handle.dataset.h : (Math.abs(t - r.a) <= Math.abs(t - r.b) ? "in" : "out");
    cancelPending();
    var p = { bar: bar, box: box, which: which, r: r, id: ev.pointerId, x: ev.clientX, y: ev.clientY, last: { clientX: ev.clientX, clientY: ev.clientY } };
    if (!(hold > 0)) { start(p); return; }
    p.timer = setTimeout(function () { if (pending === p) start(p); }, hold);
    pending = p;
  });
  root.addEventListener("pointermove", function (ev) {
    if (pending && ev.pointerId === pending.id) {
      // Moved before the hold: a swipe or a scroll, not a move of the handle.
      if (Math.abs(ev.clientX - pending.x) > 8 || Math.abs(ev.clientY - pending.y) > 8) cancelPending();
      else pending.last = { clientX: ev.clientX, clientY: ev.clientY };
      return;
    }
    if (drag && (drag.id == null || ev.pointerId === drag.id)) move(ev);
  });
  // In move mode the page does not scroll under the finger; a long press does not open a menu.
  root.addEventListener("touchmove", function (ev) { if (drag && ev.cancelable) ev.preventDefault(); }, { passive: false });
  root.addEventListener("contextmenu", function (ev) { if (ev.target && ev.target.closest && ev.target.closest(".trimbar")) ev.preventDefault(); });
  root.addEventListener("pointerup", end);
  root.addEventListener("pointercancel", end);
  return { dragging: function () { return !!drag; } };
}

if (typeof module !== "undefined") module.exports = { trimDrag };
