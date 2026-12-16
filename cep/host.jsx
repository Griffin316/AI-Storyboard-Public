/* AI Storyboard: ExtendScript host for the CEP panel (Premiere Pro 15 - 25.x and later).
 *
 * The panel calls   $._aisb.call("name", { ...args })   through CEP's evalScript and gets back a
 * JSON string: {"ok":true,"value":...} or {"ok":false,"error":"..."}.
 *
 * ExtendScript is ECMAScript 3: no JSON, no Array.prototype.map/forEach/indexOf, no Object.keys,
 * no trailing commas, no let/const/arrow functions. Keep it that way (test/cep-host.check.js
 * parses this file as ES3 and runs it with those library functions removed).
 */
(function () {
  var TICKS_PER_SECOND = 254016000000;
  var api = {};

  /* ---------------- helpers ---------------- */

  function norm(p) {
    return String(p || "").replace(/\\/g, "/").toLowerCase();
  }

  function quote(s) {
    var out = '"', i, c, code;
    s = String(s);
    for (i = 0; i < s.length; i++) {
      c = s.charAt(i);
      code = s.charCodeAt(i);
      if (c === '"') out += '\\"';
      else if (c === "\\") out += "\\\\";
      else if (c === "\n") out += "\\n";
      else if (c === "\r") out += "\\r";
      else if (c === "\t") out += "\\t";
      else if (code < 32 || code > 126) out += "\\u" + ("0000" + code.toString(16)).slice(-4);
      else out += c;
    }
    return out + '"';
  }

  function toJSON(v) {
    var parts = [], i, k;
    if (v === null || v === undefined) return "null";
    if (typeof v === "boolean") return v ? "true" : "false";
    if (typeof v === "number") return isFinite(v) ? String(v) : "null";
    if (typeof v === "string") return quote(v);
    if (v instanceof Array) {
      for (i = 0; i < v.length; i++) parts.push(toJSON(v[i]));
      return "[" + parts.join(",") + "]";
    }
    if (typeof v === "object") {
      for (k in v) {
        if (v.hasOwnProperty(k) && typeof v[k] !== "function" && v[k] !== undefined) parts.push(quote(k) + ":" + toJSON(v[k]));
      }
      return "{" + parts.join(",") + "}";
    }
    return "null";
  }

  function message(e) {
    return String(e && e.message ? e.message : e);
  }

  function isBin(item) {
    return !!item && (item.type === ProjectItemType.BIN || item.type === ProjectItemType.ROOT);
  }

  function childBin(parent, name) {
    var i, c, n = parent.children ? parent.children.numItems : 0;
    for (i = 0; i < n; i++) {
      c = parent.children[i];
      if (c && c.name === name && isBin(c)) return c;
    }
    return null;
  }

  /** The bin at this path under the project root, created as needed. */
  function ensureBin(names) {
    var bin = app.project.rootItem, i, next;
    for (i = 0; i < names.length; i++) {
      next = childBin(bin, names[i]);
      if (!next) {
        next = bin.createBin(names[i]);
        if (!next || !isBin(next)) next = childBin(bin, names[i]);
      }
      if (!next) throw new Error("Could not create the bin " + names[i]);
      bin = next;
    }
    return bin;
  }

  function mediaPath(item) {
    try {
      return item.getMediaPath() || "";
    } catch (e) {
      return "";
    }
  }

  /** map[normalised media path] = project item, for a bin's own clips (and sub-bins when deep). */
  function indexBin(bin, map, deep) {
    var i, c, p, n = bin.children ? bin.children.numItems : 0;
    for (i = 0; i < n; i++) {
      c = bin.children[i];
      if (!c) continue;
      if (isBin(c)) {
        if (deep) indexBin(c, map, deep);
      } else {
        p = mediaPath(c);
        if (p) map[norm(p)] = c;
      }
    }
    return map;
  }

  function findSequence(id) {
    var seqs = app.project.sequences, i, n;
    if (!id) {
      if (!app.project.activeSequence) throw new Error("Open the sequence in the Timeline first");
      return app.project.activeSequence;
    }
    n = seqs ? seqs.numSequences : 0;
    for (i = 0; i < n; i++) {
      if (seqs[i] && seqs[i].sequenceID === id) return seqs[i];
    }
    throw new Error("The sequence is no longer in the project");
  }

  function clearTrack(track) {
    var i;
    if (!track || !track.clips) return;
    for (i = track.clips.numItems - 1; i >= 0; i--) {
      try {
        track.clips[i].remove(false, false);
      } catch (e) {}
    }
  }

  function describeTracks(tracks, kind, items) {
    var t, i, clip, n = tracks ? tracks.numTracks : 0, count;
    for (t = 0; t < n; t++) {
      count = tracks[t].clips ? tracks[t].clips.numItems : 0;
      for (i = 0; i < count; i++) {
        clip = tracks[t].clips[i];
        if (!clip) continue;
        items.push({
          kind: kind,
          track: t,
          path: clip.projectItem ? mediaPath(clip.projectItem) : "",
          start: clip.start.seconds,
          end: clip.end.seconds
        });
      }
    }
  }

  /**
   * Add audio tracks until the sequence has `wanted` of them. ExtendScript itself cannot add tracks;
   * Premiere's QE scripting can (addTracks: video count, after video track, audio count, audio type
   * with 1 = stereo, after audio track). It is unofficial, so every step is allowed to fail: the
   * panel works with the number of tracks the sequence ends up with.
   */
  function addAudioTracks(seq, wanted) {
    var i, have = seq.audioTracks.numTracks, missing = wanted - have, qseq;
    if (!wanted || missing <= 0) return;
    try {
      app.enableQE();
      app.project.activeSequence = seq;
      qseq = qe.project.getActiveSequence();
      for (i = 0; i < missing; i++) {
        if (seq.audioTracks.numTracks >= wanted) break;
        qseq.addTracks(0, 0, 1, 1, seq.audioTracks.numTracks);
      }
    } catch (e) {}
  }

  /* ---------------- calls ---------------- */

  /** Which project file is open: the panel shows the story that belongs to it. */
  api.projectInfo = function () {
    var p = app.project;
    return { name: p ? String(p.name || "") : "", path: p ? String(p.path || "") : "" };
  };

  api.info = function () {
    var seq = app.project.activeSequence;
    return {
      version: app.version,
      build: app.build,
      project: app.project.name,
      activeSequence: seq ? seq.name : "",
      canCreateFromClips: typeof app.project.createNewSequenceFromClips === "function"
    };
  };

  /**
   * a = { root: [binName, title], groups: [{ bin: "Audio", files: [absolute paths] }], scale: true, importMissing: true }
   * Imports files that are not in their bin yet. Returns { imported, missing: [paths not found afterwards] }.
   */
  api.importMedia = function (a) {
    var g, f, group, bin, map, todo, imported = 0, missing = [], warnings = [], item;
    for (g = 0; g < a.groups.length; g++) {
      group = a.groups[g];
      bin = ensureBin(a.root.concat([group.bin]));
      map = indexBin(bin, {}, false);
      todo = [];
      for (f = 0; f < group.files.length; f++) {
        if (!map[norm(group.files[f])]) todo.push(group.files[f]);
      }
      if (todo.length && a.importMissing !== false) {
        if (app.project.importFiles(todo, true, bin, false) === false) warnings.push("Premiere reported a problem importing into " + group.bin);
        map = indexBin(bin, {}, false);
        for (f = 0; f < todo.length; f++) {
          item = map[norm(todo[f])];
          if (!item) continue;
          imported++;
          if (a.scale && group.bin !== "Audio" && !group.audio) {
            try {
              item.setScaleToFrameSize();
            } catch (e) {}
          }
        }
      }
      for (f = 0; f < group.files.length; f++) {
        if (!map[norm(group.files[f])]) missing.push(group.files[f]);
      }
    }
    return { imported: imported, missing: missing, warnings: warnings };
  };

  /**
   * a = { name, root, firstFile, width, height, fps, audioTracks }
   * Creates a sequence matching firstFile (no dialog), empties it, and corrects size / frame rate if needed.
   * audioTracks: how many audio tracks the panel would like; the answer says how many there are.
   */
  api.createSequence = function (a) {
    var root = ensureBin(a.root), map = indexBin(root, {}, true), item = map[norm(a.firstFile)];
    var seq = null, warnings = [], t, settings, rate, changed = false, frame;
    if (!item) throw new Error("The first clip was not imported: " + a.firstFile);
    if (typeof app.project.createNewSequenceFromClips === "function") {
      seq = app.project.createNewSequenceFromClips(a.name, [item], root);
    }
    if (!seq) throw new Error("Premiere could not create a sequence from the clip");

    for (t = 0; t < seq.videoTracks.numTracks; t++) clearTrack(seq.videoTracks[t]);
    for (t = 0; t < seq.audioTracks.numTracks; t++) clearTrack(seq.audioTracks[t]);

    try {
      settings = seq.getSettings();
      if (settings.videoFrameWidth !== a.width || settings.videoFrameHeight !== a.height) {
        settings.videoFrameWidth = a.width;
        settings.videoFrameHeight = a.height;
        changed = true;
      }
      rate = settings.videoFrameRate ? settings.videoFrameRate.seconds : 0;
      if (a.fps && (!rate || Math.abs(1 / rate - a.fps) > 0.01)) {
        try {
          frame = new Time();
          frame.seconds = 1 / a.fps;
          settings.videoFrameRate = frame;
          changed = true;
        } catch (e1) {
          warnings.push("Could not set the frame rate to " + a.fps + " fps: " + message(e1));
        }
      }
      if (changed) seq.setSettings(settings);
    } catch (e2) {
      warnings.push("Could not set the sequence to " + a.width + "x" + a.height + " at " + a.fps + " fps: " + message(e2));
    }
    try {
      app.project.activeSequence = seq;
    } catch (e3) {}
    addAudioTracks(seq, a.audioTracks);

    return {
      id: seq.sequenceID,
      name: seq.name,
      width: seq.frameSizeHorizontal,
      height: seq.frameSizeVertical,
      videoTracks: seq.videoTracks.numTracks,
      audioTracks: seq.audioTracks.numTracks,
      warnings: warnings
    };
  };

  /**
   * a = { sequenceId, root, clips: [{ file, kind, start, duration, track, audioTrack }], remove: [{ track, start }] }
   * Overwrites clips onto the sequence. Pictures get their source in/out set to (0, duration) first, so
   * stills, cards and trimmed videos land at exactly the planned length. `remove` lists audio clips to
   * take out first (a new voice take can be shorter than the one it replaces).
   */
  api.placeClips = function (a) {
    var seq = findSequence(a.sequenceId), map = indexBin(ensureBin(a.root), {}, true);
    var placed = 0, removed = 0, warnings = [], i, j, c, item, track, tracks, r, clip, index;
    var removeList = a.remove || [];

    for (i = 0; i < removeList.length; i++) {
      r = removeList[i];
      track = seq.audioTracks[r.track];
      if (!track) continue;
      for (j = track.clips.numItems - 1; j >= 0; j--) {
        clip = track.clips[j];
        if (clip && Math.abs(clip.start.seconds - r.start) < 0.05) {
          try {
            clip.remove(false, false);
            removed++;
          } catch (e) {
            warnings.push("Could not remove the old voice clip at " + r.start + "s: " + message(e));
          }
          break;
        }
      }
    }

    for (i = 0; i < a.clips.length; i++) {
      c = a.clips[i];
      item = map[norm(c.file)];
      if (!item) {
        warnings.push("Not in the project: " + c.file);
        continue;
      }
      tracks = c.kind === "audio" ? seq.audioTracks : seq.videoTracks;
      index = c.track;
      if (index >= tracks.numTracks) {
        warnings.push("The sequence has no " + (c.kind === "audio" ? "A" : "V") + (index + 1) + " track; used " + (c.kind === "audio" ? "A" : "V") + tracks.numTracks + " instead");
        index = tracks.numTracks - 1;
      }
      track = tracks[index];
      if (!track) {
        warnings.push("No track for " + c.file);
        continue;
      }
      try {
        // skip: seconds cut from the start of the media (a shot a cut trims); otherwise from its start.
        if (c.kind === "audio" && !c.skip) {
          item.clearInPoint();
          item.clearOutPoint();
        } else {
          item.setInPoint(c.skip || 0, 4);
          item.setOutPoint((c.skip || 0) + c.duration, 4);
        }
      } catch (e4) {
        warnings.push("Could not set the clip length for " + item.name + ": " + message(e4));
      }
      try {
        track.overwriteClip(item, c.start);
        placed++;
      } catch (e5) {
        warnings.push("Could not place " + item.name + " at " + c.start + "s: " + message(e5));
      }
    }
    return { placed: placed, removed: removed, warnings: warnings };
  };

  /** a = { sequenceId, markers: [{ name, start, duration, comment }] } */
  api.addMarkers = function (a) {
    var seq = findSequence(a.sequenceId), i, m, marker, end, added = 0, warnings = [];
    for (i = 0; i < a.markers.length; i++) {
      m = a.markers[i];
      try {
        marker = seq.markers.createMarker(m.start, m.name, m.duration, m.comment || "");
        if (!marker) throw new Error("no marker returned");
        marker.name = m.name;
        marker.comments = m.comment || "";
        try {
          marker.setTypeAsComment();
        } catch (e1) {}
        try {
          end = new Time();
          end.seconds = m.start + m.duration;
          marker.end = end;
        } catch (e2) {}
        added++;
      } catch (e) {
        warnings.push("Marker " + m.name + ": " + message(e));
      }
    }
    return { added: added, warnings: warnings };
  };

  /** a = { sequenceId, track }: mute an audio track (the generated videos' own audio). */
  api.muteAudioTrack = function (a) {
    var seq = findSequence(a.sequenceId), track = seq.audioTracks[a.track];
    if (!track) return { muted: false };
    if (!track.isMuted()) track.setMute(1);
    return { muted: true };
  };

  /** Every clip on the active sequence: { name, id, items: [{ kind, track, path, start, end }] }. */
  api.readSequence = function () {
    var seq = findSequence(""), items = [];
    describeTracks(seq.videoTracks, "video", items);
    describeTracks(seq.audioTracks, "audio", items);
    return { name: seq.name, id: seq.sequenceID, audioTracks: seq.audioTracks.numTracks, items: items };
  };

  /** Media paths of the clips selected in the active sequence: [{ path, start }]. */
  api.selectedClips = function () {
    var seq = app.project.activeSequence, out = [], sel, i, p;
    if (!seq) return out;
    sel = seq.getSelection();
    if (!sel) return out;
    for (i = 0; i < sel.length; i++) {
      if (!sel[i] || !sel[i].projectItem) continue;
      p = mediaPath(sel[i].projectItem);
      if (p) out.push({ path: p, start: sel[i].start.seconds });
    }
    return out;
  };

  /** a = { path }: open a file in the Source Monitor and play it. */
  api.preview = function (a) {
    if (app.sourceMonitor.openFilePath(a.path) === false) throw new Error("Premiere could not open the file in the Source Monitor");
    try {
      app.sourceMonitor.play(1.0);
    } catch (e) {}
    return true;
  };

  /** The project item of a media file anywhere in the project, imported into the project's root when it is not there. */
  function itemOf(path, root) {
    var item = indexBin(app.project.rootItem, {}, true)[norm(path)], bin;
    if (!item) {
      bin = ensureBin((root || []).concat(["Video"]));
      app.project.importFiles([path], true, bin, false);
      item = indexBin(bin, {}, false)[norm(path)];
    }
    if (!item) throw new Error("Premiere could not import " + path);
    return item;
  }

  /** a = { path, in, out }: open a clip in the Source Monitor with its in and out marked, to change them there (I and O). */
  api.markInOut = function (a) {
    var item = itemOf(a.path, a.root);
    item.setInPoint(a["in"] || 0, 4);
    if (a.out > 0) item.setOutPoint(a.out, 4); else item.clearOutPoint();
    var opened = false;
    try { app.sourceMonitor.openProjectItem(item); opened = true; } catch (e) {}
    if (!opened && app.sourceMonitor.openFilePath(a.path) === false) throw new Error("Premiere could not open the clip in the Source Monitor");
    return true;
  };

  /** a = { path }: the in and out marked on a clip (in the Source Monitor), in seconds. */
  api.readInOut = function (a) {
    var item = itemOf(a.path, a.root), i, o;
    try { i = item.getInPoint(1); } catch (e) { i = item.getInPoint(); }
    try { o = item.getOutPoint(1); } catch (e2) { o = item.getOutPoint(); }
    return { "in": i ? Number(i.seconds) : 0, out: o ? Number(o.seconds) : 0 };
  };

  /** a = { seconds }: move the playhead of the active sequence. */
  api.goTo = function (a) {
    findSequence("").setPlayerPosition(String(Math.round(Math.max(0, a.seconds) * TICKS_PER_SECOND)));
    return true;
  };

  /** Where Premiere is installed and where the user's documents are: the export presets are found from these. */
  api.places = function () {
    var docs = "";
    try {
      docs = Folder.myDocuments.fsName;
    } catch (e) {}
    return { app: String(app["path"] || ""), documents: String(docs || "") };
  };

  /**
   * a = { sequenceId, output, preset }: export the whole sequence to a file with a preset (.epr), in
   * Premiere itself. Premiere shows its own progress and this returns when the file is written.
   */
  api.exportSequence = function (a) {
    var src = findSequence(a.sequenceId), seq = src, res, whole = 0, seconds = 0, out;
    var intro = a.intro || [], made = null, before = {}, all, i, s, map, item, put = 0, failure = null;
    if (typeof src.exportAsMediaDirect !== "function") throw new Error("This Premiere version cannot export from a plugin");
    try {
      if (app.encoder && typeof app.encoder.ENCODE_ENTIRE === "number") whole = app.encoder.ENCODE_ENTIRE;
    } catch (e) {}

    // Clips that go before the film: a copy of the sequence gets them at its start (everything
    // moves along), the copy is exported and taken away again. The sequence itself is not touched.
    if (intro.length) {
      if (typeof src.clone !== "function") throw new Error("This Premiere version cannot copy a sequence from a plugin, so nothing can be put before the film. Put the clip on the timeline yourself, or take it off the list under Publish.");
      all = app.project.sequences;
      for (i = 0; i < all.numSequences; i++) before[all[i].sequenceID] = true;
      src.clone();
      all = app.project.sequences;
      for (i = 0; i < all.numSequences; i++) {
        s = all[i];
        if (s && !before[s.sequenceID]) made = s;
      }
      if (!made) throw new Error("Premiere did not copy the sequence, so nothing could be put before the film");
      try {
        made.name = src.name + " + intro";
      } catch (e0) {}
      try {
        map = indexBin(ensureBin(a.root), {}, true);
        for (i = intro.length - 1; i >= 0; i--) {
          item = map[norm(intro[i])];
          if (!item) throw new Error("the clip is not in the project: " + intro[i]);
          try {
            item.clearInPoint();
            item.clearOutPoint();
          } catch (e1) {}
          made.videoTracks[0].insertClip(item, 0);
          put++;
        }
        seq = made;
      } catch (e3) {
        failure = "The clip could not be put before the film: " + message(e3);
      }
    }

    if (!failure) {
      try {
        res = seq.exportAsMediaDirect(a.output, a.preset, whole);
        if (res && String(res) !== "No Error" && String(res) !== "true") failure = "Premiere could not export the sequence: " + res;
      } catch (e4) {
        failure = "Premiere could not export the sequence: " + message(e4);
      }
    }
    try {
      seconds = Number(seq.end) / TICKS_PER_SECOND;
    } catch (e2) {}
    out = { name: src.name, id: src.sequenceID, width: src.frameSizeHorizontal, height: src.frameSizeVertical, seconds: seconds, intro: put, left: "" };
    if (made) {
      try {
        app.project.deleteSequence(made);
      } catch (e5) {
        out.left = made.name;
      }
      try {
        app.project.activeSequence = src;
      } catch (e6) {}
    }
    if (failure) throw new Error(failure);
    return out;
  };

  /** Save the project that is open. Returns its file (a project never saved has none: nothing is saved then). */
  api.saveProject = function () {
    var p = app.project, file = p ? String(p.path || "") : "";
    if (!file) return "";
    p.save();
    return file;
  };

  /** Close Premiere (after api.saveProject). */
  api.quit = function () {
    app.quit();
    return true;
  };

  /** The sequence that is open in the Timeline: { name, id, width, height }, or null when none is. */
  api.activeSequence = function () {
    var seq = app.project.activeSequence;
    if (!seq) return null;
    return { name: seq.name, id: seq.sequenceID, width: seq.frameSizeHorizontal, height: seq.frameSizeVertical };
  };

  $._aisb = {
    version: 1,
    call: function (name, args) {
      try {
        if (typeof api[name] !== "function") throw new Error("Unknown host call " + name);
        if (!app.project || !app.project.rootItem) throw new Error("Open a Premiere project first");
        return toJSON({ ok: true, value: api[name](args || {}) });
      } catch (e) {
        return toJSON({ ok: false, error: message(e) });
      }
    }
  };
})();
