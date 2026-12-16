/* A behavioural fake of Premiere's ExtendScript object model (app.project, bins, sequences, tracks,
 * clips, markers, Source Monitor) plus an "engine" that runs cep/host.jsx the way Premiere does:
 * as ECMAScript 3 with no JSON and none of the ES5 library functions. The CEP panel talks to it
 * through evalScript(), exactly as in the real host. */
const vm = require("node:vm");
const fs = require("node:fs");
const path = require("node:path");

const BIN = 2, CLIP = 1, ROOT = 3, FILE = 4;

function collection(countName, items = []) {
  Object.defineProperty(items, countName, { get() { return items.length; } });
  return items;
}

/**
 * mediaInfo(path) → { duration (seconds), width, height, fps } for files the fake "imports".
 * importFails(path) → true to simulate a file Premiere refuses to import.
 * qe: true → the unofficial QE DOM is there and can add audio tracks to the active sequence.
 */
function fakeExtendScriptPremiere({ mediaInfo = () => ({}), importFails = () => false, version = "25.2.3", qe = false, projectPath = "", appPath = "", exportFails = "", onExport = null, canClone = true } = {}) {
  const ops = [];
  const state = { monitor: [], playhead: 0, selection: [], ids: 0 };
  const basename = (p) => String(p).split(/[\\/]/).pop();
  const kindOf = (p) => (/\.(wav|mp3)$/i.test(p) ? "audio" : /\.(mp4|mov|webm)$/i.test(p) ? "video" : "still");

  function Time() { this.seconds = 0; }
  Object.defineProperty(Time.prototype, "ticks", { get() { return String(Math.round(this.seconds * 254016000000)); } });
  const T = (s) => Object.assign(new Time(), { seconds: s });

  function makeBin(name, type = BIN) {
    const bin = {
      name, type, children: collection("numItems"),
      createBin(n) { const b = makeBin(n); bin.children.push(b); ops.push(["bin", n]); return b; },
      getMediaPath() { return ""; },
    };
    return bin;
  }
  function makeClip(p) {
    const clip = {
      name: basename(p), type: CLIP, __path: p, in: null, out: null, scaled: false,
      getMediaPath() { return p; },
      setInPoint(s, mediaType) { if (mediaType !== 4) throw new Error("fake: expected mediaType 4 (all)"); clip.in = Number(s); },
      setOutPoint(s, mediaType) { if (mediaType !== 4) throw new Error("fake: expected mediaType 4 (all)"); clip.out = Number(s); },
      clearInPoint() { clip.in = null; return true; },
      getInPoint() { return { seconds: clip.in || 0 }; },
      getOutPoint() { return { seconds: clip.out != null ? clip.out : (mediaInfo(p) || {}).duration || 1 }; },
      clearOutPoint() { clip.out = null; return true; },
      setScaleToFrameSize() { clip.scaled = true; },
    };
    return clip;
  }
  const root = makeBin("ROOT", ROOT);

  function overwrite(list, entry) {
    const out = [];
    for (const e of list) {
      if (e.end.seconds <= entry.start.seconds + 1e-9 || e.start.seconds >= entry.end.seconds - 1e-9) { out.push(e); continue; }
      if (e.start.seconds < entry.start.seconds - 1e-9) out.push(makeItem(list, e.projectItem, e.start.seconds, entry.start.seconds));
      if (e.end.seconds > entry.end.seconds + 1e-9) out.push(makeItem(list, e.projectItem, entry.end.seconds, e.end.seconds));
    }
    out.push(entry);
    out.sort((a, b) => a.start.seconds - b.start.seconds);
    list.length = 0;
    list.push(...out);
  }
  function makeItem(list, projectItem, start, end) {
    const item = {
      projectItem, name: projectItem.name, start: T(start), end: T(end),
      isSelected: () => state.selection.includes(item),
      remove(ripple, align) {
        if (ripple !== false || align !== false) throw new Error("fake: expected remove(false, false)");
        const i = list.indexOf(item);
        if (i < 0) return false;
        list.splice(i, 1);
        ops.push(["remove", item.name]);
        return true;
      },
    };
    return item;
  }

  function makeSequence(name, first) {
    const info = first ? mediaInfo(first.__path) || {} : {};
    const seq = {
      name, sequenceID: `seq-${++state.ids}`,
      settings: { w: info.width || 1920, h: info.height || 1080, fps: info.fps || 30 },
      muted: new Set(), markerList: [],
      videoTracks: collection("numTracks"), audioTracks: collection("numTracks"),
      get frameSizeHorizontal() { return seq.settings.w; },
      get frameSizeVertical() { return seq.settings.h; },
      getSettings() { return { videoFrameWidth: seq.settings.w, videoFrameHeight: seq.settings.h, videoFrameRate: T(1 / seq.settings.fps) }; },
      setSettings(s) {
        seq.settings = { w: s.videoFrameWidth, h: s.videoFrameHeight, fps: Math.round(1 / s.videoFrameRate.seconds * 1000) / 1000 };
        ops.push(["settings", seq.settings.w, seq.settings.h, seq.settings.fps]);
      },
      // Export in Premiere itself: the fake notes it and, like Premiere, answers "No Error".
      exportAsMediaDirect(output, preset, workArea) {
        if (exportFails) return exportFails;
        ops.push(["export", name, output, preset, workArea]);
        if (onExport) onExport(output, preset, seq);
        return "No Error";
      },
      get end() { return String(Math.round(Math.max(0, ...[...seq.videoTracks, ...seq.audioTracks].flatMap((t) => [...t.clips].map((c) => c.end.seconds))) * 254016000000)); },
      getSelection() { return state.selection.slice(); },
      // "Sequence Copy": the same clips at the same places, as its own sequence in the project.
      clone() {
        const copy = makeSequence(`${seq.name} Copy`, null);
        copy.settings = { ...seq.settings };
        while (copy.audioTracks.length < seq.audioTracks.length) copy.addAudioTrack();
        for (const kind of ["videoTracks", "audioTracks"]) seq[kind].forEach((t, i) => { for (const c of t.clips) copy[kind][i].clips.push(makeItem(copy[kind][i].clips, c.projectItem, c.start.seconds, c.end.seconds)); });
        project.sequences.push(copy);
        ops.push(["clone", seq.name]);
        return true;
      },
      getPlayerPosition() { return T(state.playhead); },
      setPlayerPosition(ticks) {
        if (typeof ticks !== "string" || !/^\d+$/.test(ticks)) throw new Error("fake: setPlayerPosition wants ticks as a string");
        state.playhead = Number(ticks) / 254016000000;
      },
    };
    seq.markers = {
      get numMarkers() { return seq.markerList.length; },
      createMarker(start) {
        const m = { start: T(start), end: T(start), name: "", comments: "", type: "", setTypeAsComment() { m.type = "Comment"; } };
        seq.markerList.push(m);
        return m;
      },
    };
    const makeTrack = (kind, index) => {
      const clips = collection("numItems");
      const track = {
        clips,
        isMuted: () => seq.muted.has(`${kind}${index}`),
        setMute(n) { if (n) seq.muted.add(`${kind}${index}`); else seq.muted.delete(`${kind}${index}`); },
        // An insert edit: everything from that time on, on every track, moves later by the clip's length.
        insertClip(item, time) {
          if (!item || item.type !== CLIP) throw new Error("fake: insertClip needs a clip project item");
          const at = typeof time === "number" ? time : time.seconds;
          const k = kindOf(item.__path);
          if (kind === "video" && k === "audio") throw new Error("fake: audio clip on a video track");
          const natural = k === "still" ? 5 : (mediaInfo(item.__path) || {}).duration || 1;
          const dur = item.out != null ? item.out - (item.in || 0) : natural;
          for (const t of [...seq.videoTracks, ...seq.audioTracks]) for (const c of t.clips) if (c.start.seconds >= at - 1e-9) { c.start = T(c.start.seconds + dur); c.end = T(c.end.seconds + dur); }
          clips.unshift(makeItem(clips, item, at, at + dur));
          clips.sort((a, b) => a.start.seconds - b.start.seconds);
          if (kind === "video" && k === "video" && seq.audioTracks[index]) { const a = seq.audioTracks[index].clips; a.push(makeItem(a, item, at, at + dur)); a.sort((x, y) => x.start.seconds - y.start.seconds); }
          ops.push(["insert", item.name, +at.toFixed(2), +dur.toFixed(2), `${kind === "video" ? "V" : "A"}${index + 1}`, seq.name]);
          return true;
        },
        overwriteClip(item, time) {
          if (!item || item.type !== CLIP) throw new Error("fake: overwriteClip needs a clip project item");
          const start = typeof time === "number" ? time : time.seconds;
          if (!(start >= 0)) throw new Error("fake: bad time");
          const k = kindOf(item.__path);
          if (kind === "video" && k === "audio") throw new Error("fake: audio clip on a video track");
          if (kind === "audio" && k !== "audio") throw new Error("fake: picture on an audio track");
          const natural = k === "still" ? 5 : (mediaInfo(item.__path) || {}).duration || 1;
          const dur = item.out != null ? item.out - (item.in || 0) : natural;
          const placedItem = makeItem(clips, item, start, start + dur);
          placedItem.inPoint = item.in || 0; // where in its media the clip starts
          overwrite(clips, placedItem);
          if (kind === "video" && k === "video" && seq.audioTracks[index]) overwrite(seq.audioTracks[index].clips, makeItem(seq.audioTracks[index].clips, item, start, start + dur));
          ops.push(["place", item.name, +start.toFixed(2), +dur.toFixed(2), `${kind === "video" ? "V" : "A"}${index + 1}`]);
          return true;
        },
      };
      return track;
    };
    for (let i = 0; i < 3; i++) { seq.videoTracks.push(makeTrack("video", i)); seq.audioTracks.push(makeTrack("audio", i)); }
    seq.addAudioTrack = () => { seq.audioTracks.push(makeTrack("audio", seq.audioTracks.length)); };
    if (!canClone) delete seq.clone; // a Premiere too old to copy a sequence from a script
    return seq;
  }

  const project = {
    // No path unless a test gives one: the panel then keeps the story it has (see "follow the project").
    name: projectPath ? basename(projectPath) : "Fake Project.prproj", path: projectPath,
    rootItem: root,
    sequences: collection("numSequences"),
    save() { ops.push(["saveProject", project.path]); return true; },
    activeSequence: null,
    importFiles(paths, suppressUI, bin) {
      if (suppressUI !== true) throw new Error("fake: importFiles should suppress UI");
      if (!bin || bin.type !== BIN) throw new Error("fake: importFiles needs a target bin");
      let ok = true;
      for (const p of paths) {
        if (importFails(p)) { ok = false; continue; }
        bin.children.push(makeClip(p));
      }
      ops.push(["import", paths.length, bin.name]);
      return ok;
    },
    deleteSequence(seq) {
      const i = project.sequences.indexOf(seq);
      if (i < 0) return false;
      project.sequences.splice(i, 1);
      if (project.activeSequence === seq) project.activeSequence = null;
      ops.push(["deleteSeq", seq.name]);
      return true;
    },
    createNewSequenceFromClips(name, items, bin) {
      const seq = makeSequence(name, items[0]);
      project.sequences.push(seq);
      project.activeSequence = seq;
      // Premiere drops the clip into the new sequence; the host script must clear it.
      seq.videoTracks[0].overwriteClip(items[0], 0);
      ops.length -= 1;
      ops.push(["seq", name]);
      return seq;
    },
  };

  const sandbox = {
    app: {
      version, build: "4", project, path: appPath, encoder: { ENCODE_ENTIRE: 0, ENCODE_IN_TO_OUT: 1, ENCODE_WORKAREA: 2 },
      sourceMonitor: { openFilePath(p) { state.monitor.push(p); return true; }, openProjectItem(item) { state.monitor.push(item.__path); return true; }, play() {} },
      enableQE() {},
      quit() { ops.push(["quit"]); state.quit = true; },
    },
    ProjectItemType: { BIN, CLIP, ROOT, FILE },
    Time,
    $: {},
  };
  if (qe) {
    sandbox.qe = { project: { getActiveSequence: () => ({
      addTracks(video, afterVideo, audio, audioType, afterAudio) {
        const seq = project.activeSequence;
        if (video !== 0 || audioType !== 1 || afterAudio !== seq.audioTracks.length) throw new Error("fake: addTracks(0, 0, n, 1 /* stereo */, after the last audio track)");
        for (let i = 0; i < audio; i++) seq.addAudioTrack();
        ops.push(["addTracks", audio]);
      },
    }) } };
  }

  const api = {
    sandbox, ops, state, root, project,
    track(label, seq = project.activeSequence) {
      const t = seq[label[0] === "V" ? "videoTracks" : "audioTracks"][Number(label.slice(1)) - 1];
      return t.clips.map((e) => ({ name: e.name, start: +e.start.seconds.toFixed(2), end: +e.end.seconds.toFixed(2), ...(e.inPoint ? { inPoint: e.inPoint } : {}) }));
    },
    entries(label, seq = project.activeSequence) { return seq[label[0] === "V" ? "videoTracks" : "audioTracks"][Number(label.slice(1)) - 1].clips; },
    select(match) {
      const seq = project.activeSequence;
      state.selection = seq ? [...seq.videoTracks, ...seq.audioTracks].flatMap((t) => [...t.clips]).filter((e) => match(e.name)) : [];
    },
    /** Add a clip the plugin doesn't know about (the editor's own music, titles...). */
    addForeign(label, p, start, end, seq = project.activeSequence) {
      const list = api.entries(label, seq);
      list.push(makeItem(list, makeClip(p), start, end));
    },
    placed: () => ops.filter((o) => o[0] === "place"),
  };
  return api;
}

/** ES5+ library members that ExtendScript (ES3) does not have. */
const ES5_LIBRARY = {
  "Array.prototype": ["forEach", "map", "filter", "some", "every", "indexOf", "lastIndexOf", "reduce", "reduceRight", "find", "findIndex", "includes", "fill", "flat", "flatMap", "at", "keys", "values", "entries"],
  Array: ["isArray", "from", "of"],
  Object: ["keys", "values", "entries", "assign", "create", "defineProperty", "freeze", "getOwnPropertyNames"],
  "String.prototype": ["trim", "trimStart", "trimEnd", "startsWith", "endsWith", "includes", "repeat", "padStart", "padEnd"],
  "Function.prototype": ["bind"],
  Date: ["now"],
};

/**
 * Load cep/host.jsx into an ES3-like engine around the fake. Returns { evalScript(script) → string }
 * with CEP's behaviour: the completion value as a string, or "EvalScript error." when it throws.
 */
function extendScriptEngine(fake, { hostFile = path.join(__dirname, "../cep/host.jsx") } = {}) {
  const context = vm.createContext({ ...fake.sandbox });
  const strip = Object.entries(ES5_LIBRARY).map(([target, names]) => names.map((n) => `delete ${target}.${n};`).join("")).join("");
  vm.runInContext(`${strip} JSON = undefined; Promise = undefined; Map = undefined; Set = undefined; Symbol = undefined;`, context);
  vm.runInContext(fs.readFileSync(hostFile, "utf8"), context, { filename: "host.jsx" });
  return {
    context,
    lastError: null,
    evalScript(script) {
      try {
        const out = vm.runInContext(script, context);
        return out === undefined ? "undefined" : String(out);
      } catch (e) {
        this.lastError = e;
        return "EvalScript error.";
      }
    },
  };
}

module.exports = { fakeExtendScriptPremiere, extendScriptEngine, ES5_LIBRARY };
