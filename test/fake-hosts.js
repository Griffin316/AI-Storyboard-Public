/* Behavioural fakes of the UXP host and of Premiere's `premierepro` module for tests.
 *
 * The Premiere fake models bins, clips, sequences with real tracks and overwrite semantics, and it
 * enforces the documented rules that are easy to break:
 *   - create*Action must be called inside project.lockedAccess()  ("Script action failed to execute")
 *   - executeTransaction must run inside the lock
 *   - a TrackItemSelection from createEmptySelection is only valid inside its callback
 *   - track.getTrackItems() is synchronous; importFiles resolves before items appear
 */

function fakeUxp({ files = new Map(), secrets = new Map(), pickFolder = "/proj" } = {}) {
  const folder = (name, nativePath) => ({
    name, nativePath, isFolder: true,
    async getEntry(n) {
      const p = `${nativePath}/${n}`;
      if (files.get(p) === "DIR") return folder(n, p);
      if (!files.has(p)) throw new Error("not found " + p);
      return file(n, p);
    },
    async createFolder(n) { files.set(`${nativePath}/${n}`, "DIR"); return folder(n, `${nativePath}/${n}`); },
    async createFile(n) { return file(n, `${nativePath}/${n}`); },
  });
  const file = (name, p) => ({
    name, nativePath: p,
    async write(data) { files.set(p, typeof data === "string" ? data : new Uint8Array(data)); },
    async read({ format }) { const d = files.get(p); return format === "utf8" ? d : d.buffer.slice(d.byteOffset, d.byteOffset + d.byteLength); },
  });
  files.set(pickFolder, "DIR");
  files.set("/data", "DIR");
  const registered = { panels: {}, commands: {}, calls: 0 };
  return {
    files, secrets, registered,
    module: {
      host: { name: "premierepro", version: "27.0.0" },
      versions: { uxp: "uxp-9.4.0" },
      entrypoints: {
        setup(cfg) {
          if (registered.calls++) throw new Error("entrypoints.setup() can be called only once");
          Object.assign(registered, { panels: cfg.panels || {}, commands: cfg.commands || {} });
        },
      },
      storage: {
        formats: { utf8: "utf8", binary: "binary" },
        localFileSystem: {
          getFolder: async () => folder(pickFolder.split("/").pop(), pickFolder),
          getDataFolder: async () => folder("data", "/data"),
          createPersistentToken: async () => "tok",
          getEntryForPersistentToken: async () => null,
          getFileForOpening: async () => null,
        },
        secureStorage: {
          getItem: async (k) => (secrets.has(k) ? Uint8Array.from(Buffer.from(secrets.get(k))) : null),
          setItem: async (k, v) => secrets.set(k, v),
          removeItem: async (k) => secrets.delete(k),
        },
      },
    },
  };
}

function fakePremiere({ mediaDuration = () => 1, importDelayMs = 0 } = {}) {
  const ops = [];
  const state = { locked: 0, sequences: [], active: null, selection: [], listeners: [], monitor: [], playhead: 0, ids: 0 };
  const T = (s) => ({ seconds: s });
  const basename = (p) => p.split(/[\\/]/).pop();
  const kindOf = (p) => (/\.(wav|mp3)$/i.test(p) ? "audio" : /\.(mp4|mov|webm)$/i.test(p) ? "video" : "still");

  /** Actions may only be created while the project is locked. */
  const act = (run) => {
    if (!state.locked) throw new Error("Script action failed to execute");
    return { run };
  };

  function makeBin(name, type = 0) {
    const bin = {
      name, type, __bin: true, items: [],
      getItems: async () => bin.items.slice(),
      createBinAction: (n) => act(() => { bin.items.push(makeBin(n)); ops.push(["bin", n]); }),
    };
    return bin;
  }
  function makeClip(path) {
    const clip = {
      name: basename(path), type: 1, __path: path, in: null, out: null, scaled: false,
      getMediaFilePath: async () => path,
      createSetInOutPointsAction: (a, b) => act(() => { clip.in = a.seconds; clip.out = b.seconds; }),
      createSetScaleToFrameSizeAction: () => act(() => { clip.scaled = true; }),
    };
    return clip;
  }
  const root = makeBin("ROOT", 4);

  function overwrite(list, entry) {
    const out = [];
    for (const e of list) {
      if (e.end <= entry.start + 1e-9 || e.start >= entry.end - 1e-9) { out.push(e); continue; }
      if (e.start < entry.start - 1e-9) out.push({ ...e, end: entry.start });
      if (e.end > entry.end + 1e-9) out.push({ ...e, start: entry.end });
    }
    out.push(entry);
    out.sort((a, b) => a.start - b.start);
    list.length = 0;
    list.push(...out);
  }
  const wrap = (entry) => ({
    __entry: entry,
    getStartTime: async () => T(entry.start),
    getEndTime: async () => T(entry.end),
    getProjectItem: async () => entry.clip,
  });

  function makeSequence(name) {
    const seq = {
      name, guid: { toString: () => seq.__guid }, __guid: `guid-${++state.ids}`,
      video: [[], [], []], audio: [[], [], []], muted: new Set(), settings: { w: 1920, h: 1080, fps: 30 }, markers: [],
      getVideoTrackCount: async () => seq.video.length,
      getAudioTrackCount: async () => seq.audio.length,
      getVideoTrack: async (i) => track("video", i),
      getAudioTrack: async (i) => track("audio", i),
      getSettings: async () => {
        const draft = { ...seq.settings };
        return {
          __draft: draft,
          getVideoFrameRect: async () => ({ width: draft.w, height: draft.h }),
          setVideoFrameRect: async (r) => { draft.w = r.width; draft.h = r.height; return true; },
          setVideoFrameRate: (fr) => { draft.fps = fr.value; return true; },
        };
      },
      createSetSettingsAction: (settings) => act(() => { seq.settings = settings.__draft; }),
      getFrameSize: async () => ({ width: seq.settings.w, height: seq.settings.h }),
      getEndTime: async () => T(Math.max(0, ...[...seq.video, ...seq.audio].flat().map((e) => e.end))),
      getSelection: async () => ({ getTrackItems: async () => state.selection.slice() }),
      setPlayerPosition: async (t) => { state.playhead = t.seconds; return true; },
    };
    const track = (kind, i) => ({
      getTrackItems: (type, includeEmpty) => {
        if (type !== ppro.Constants.TrackItemType.CLIP) throw new Error("fake: only CLIP items are modelled");
        return seq[kind][i].map(wrap); // synchronous, like the real API
      },
      isMuted: async () => seq.muted.has(`${kind}${i}`),
      setMute: async (m) => { if (m) seq.muted.add(`${kind}${i}`); else seq.muted.delete(`${kind}${i}`); return true; },
    });
    return seq;
  }

  const project = {
    name: "Fake Project.prproj",
    getRootItem: async () => root,
    getActiveSequence: async () => state.active,
    createSequence: async (name) => {
      const seq = makeSequence(name);
      state.sequences.push(seq);
      state.active = seq;
      ops.push(["seq", name]);
      return seq;
    },
    importFiles: async (paths, suppressUI, bin) => {
      const add = () => { for (const p of paths) bin.items.push(makeClip(p)); };
      if (importDelayMs) setTimeout(add, importDelayMs); else add(); // resolves before the items exist
      ops.push(["import", paths.length, bin.name]);
      return true;
    },
    lockedAccess: (fn) => { state.locked++; try { fn(); } finally { state.locked--; } },
    executeTransaction: (fn, label) => {
      if (!state.locked) throw new Error("executeTransaction outside lockedAccess");
      fn({ addAction: (a) => { a.run(); return true; } });
      ops.push(["tx", label]);
      return true;
    },
  };

  const ppro = {
    Project: { getActiveProject: async () => project },
    ProjectItem: { cast: (it) => it, TYPE_BIN: 0, TYPE_CLIP: 1, TYPE_ROOT: 4 },
    FolderItem: { cast: (it) => (it && it.__bin ? it : null) },
    ClipProjectItem: { cast: (it) => (it && !it.__bin ? it : null) },
    TickTime: { createWithSeconds: T },
    FrameRate: { createWithValue: (value) => ({ value }) },
    Marker: { MARKER_TYPE_COMMENT: "Comment" },
    Markers: {
      getMarkers: async (seq) => ({
        createAddMarkerAction: (name, type, start, duration, comments) => act(() => { seq.markers.push({ name, type, start: start.seconds, duration: duration.seconds, comments }); }),
        getMarkers: () => seq.markers.slice(),
      }),
    },
    SequenceEditor: {
      getEditor: (seq) => ({
        createOverwriteItemAction: (clip, time, v, a) => act(() => {
          const kind = kindOf(clip.__path);
          const natural = kind === "still" ? 5 : mediaDuration(clip.__path);
          const dur = clip.out != null ? clip.out - (clip.in || 0) : natural;
          const entry = { clip, start: time.seconds, end: time.seconds + dur };
          if (kind !== "audio") overwrite(seq.video[v], entry);
          if (kind !== "still") overwrite(seq.audio[a], { ...entry });
          ops.push(["place", clip.name, +time.seconds.toFixed(2), +dur.toFixed(2), kind === "audio" ? `A${a + 1}` : `V${v + 1}`]);
        }),
        createRemoveItemsAction: (sel, ripple, mediaType) => {
          if (!sel.__valid) throw new Error("The script object is no longer valid.");
          const doomed = sel.__items.map((it) => it.__entry);
          return act(() => {
            for (const list of [...seq.video, ...seq.audio]) {
              for (let i = list.length - 1; i >= 0; i--) if (doomed.some((d) => d.clip === list[i].clip && Math.abs(d.start - list[i].start) < 1e-6)) list.splice(i, 1);
            }
            ops.push(["remove", doomed.map((d) => d.clip.name).join(",")]);
          });
        },
      }),
    },
    TrackItemSelection: {
      createEmptySelection: (cb) => {
        const sel = { __valid: true, __items: [], addItem(it) { if (!sel.__valid) throw new Error("The script object is no longer valid."); sel.__items.push(it); return true; } };
        cb(sel);
        sel.__valid = false;
        return true;
      },
    },
    EventManager: {
      addGlobalEventListener: (event, fn) => { state.listeners.push({ event, fn }); },
      removeGlobalEventListener: (event, fn) => { state.listeners = state.listeners.filter((l) => !(l.event === event && l.fn === fn)); },
    },
    SourceMonitor: {
      openFilePath: async (p) => { state.monitor.push(p); return true; },
      play: async () => true,
    },
    Constants: {
      TrackItemType: { EMPTY: 0, CLIP: 1, TRANSITION: 2 },
      MediaType: { ANY: 0, DATA: 1, VIDEO: 2, AUDIO: 3 },
      SequenceEvent: { ACTIVATED: 0, CLOSED: 1, SELECTION_CHANGED: 2 },
      ProjectItemType: { BIN: 0, CLIP: 1, COMPOUND: 2, FILE: 3, ROOT: 4, STYLE: 5 },
    },
  };

  /** Test conveniences. */
  const api = {
    module: ppro, ops, state, root, project,
    /** "V1"/"A2" → [{ name, start, end }] of the active sequence. */
    track(label, seq = state.active) {
      const list = seq[label[0] === "V" ? "video" : "audio"][Number(label.slice(1)) - 1];
      return list.map((e) => ({ name: e.clip.name, start: +e.start.toFixed(2), end: +e.end.toFixed(2) }));
    },
    entries(label, seq = state.active) { return seq[label[0] === "V" ? "video" : "audio"][Number(label.slice(1)) - 1]; },
    /** Select the clips whose file name matches, as if clicked in the timeline. */
    select(match) {
      const seq = state.active;
      state.selection = seq ? [...seq.video, ...seq.audio].flat().filter((e) => match(e.clip.name)).map(wrap) : [];
      for (const l of state.listeners.filter((x) => x.event === ppro.Constants.SequenceEvent.SELECTION_CHANGED)) l.fn({ id: seq && seq.__guid });
    },
    placed: () => ops.filter((o) => o[0] === "place"),
  };
  return api;
}

/** Route require("uxp") / require("premierepro") to the fakes for the duration of a test. */
function installHosts(uxp, premiere) {
  const Module = require("node:module");
  const orig = Module._load;
  Module._load = function (req, ...rest) {
    if (req === "uxp") return uxp.module;
    if (req === "premierepro") return premiere.module;
    return orig.call(this, req, ...rest);
  };
  return () => { Module._load = orig; };
}

module.exports = { fakeUxp, fakePremiere, installHosts };
