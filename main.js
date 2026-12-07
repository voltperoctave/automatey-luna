/*
 * Automatey - LUNA wiring (EventField Audio)
 *
 * Reads the user's selection from LUNA, hands the notes or automation breakpoints to the pure
 * transforms in logic.js, and writes the result back as one undo entry. The maths lives in
 * logic.js; this file is only the bridge to LUNA and the screen.
 */
(function () {
  'use strict';
  var A = globalThis.Automatey;
  var $ = function (id) { return document.getElementById(id); };
  var luna = null, session = null, busy = false, lanes = [];
  var PPQ = 96e9; // overwritten from Luna.TICKS_PER_BEAT once connected.

  function status(msg, bad) {
    var s = $('status');
    if (s) { s.textContent = msg; s.classList.toggle('bad', !!bad); }
  }
  function beatsToTicks(beats) { return Math.round(beats * PPQ); }
  // Run an SDK write but never let the UI hang on its value-match wait: the write posts
  // immediately; if its confirmation takes too long (e.g. LUNA clamped a value), we move on.
  function withTimeout(promise, ms) {
    var settled = false;
    var guarded = Promise.resolve(promise).then(function (v) { settled = true; return v; }, function () { settled = true; });
    return Promise.race([guarded, new Promise(function (res) { setTimeout(function () { if (!settled) res('timeout'); }, ms); })]);
  }
  function freshSeed() { return (Date.now() ^ Math.floor(Math.random() * 0x7fffffff)) >>> 0; }
  function seedFrom(vals) { var sd = Number(vals && vals.seed) || 0; return sd > 0 ? sd : freshSeed(); }

  // ---- selection: MIDI notes -> abstract notes grouped by clip ----
  async function collectNotes() {
    var perClip = new Map();
    if (!session) return perClip;
    var ctx = session.context;
    try { await ctx.reload(); } catch (e) { /* use what we have */ }
    var push = function (clip, note) { if (!perClip.has(clip)) perClip.set(clip, []); perClip.get(clip).push(note); };
    var midiClipsOf = async function (playlist) {
      if (!playlist) return [];
      try { await playlist.clips.load(); } catch (e) { /* already */ }
      return playlist.clips.items.filter(function (c) { return c.clipType.value === 'midi'; });
    };

    var sel = ctx.notes || [];
    if (sel.length) {
      for (var i = 0; i < sel.length; i++) {
        var playlist = session.playlists.byId(sel[i].playlist_uid);
        var clips = await midiClipsOf(playlist);
        for (var j = 0; j < sel[i].notes.length; j++) {
          var t = sel[i].notes[j]; // [pitch, start, stop, rowid] absolute ticks
          var clip = clips.find(function (c) { var s = c.start.value || 0, e = c.stop.value; return t[1] >= s && (e == null || t[1] < e); });
          if (!clip) continue;
          try { await clip.midi.ready(); } catch (e) { /* ok */ }
          var live = clip.midi.notes.byId(t[3]);
          push(clip, { rowid: t[3], pitch: t[0], start: t[1], length: Math.max(1, t[2] - t[1]), velocity: live ? live.velocity : 100 });
        }
      }
      return perClip;
    }

    // No explicit note selection: fall back to the selected region on the selected tracks.
    var a = ctx.selectionStart.value, b = ctx.selectionStop.value;
    var trackUids = ctx.selectionTracks.value || [];
    if (a == null || b == null || !trackUids.length) return perClip;
    for (var k = 0; k < trackUids.length; k++) {
      var track = session.tracks.byId(trackUids[k]);
      if (!track) continue;
      for (var pi = 0; pi < session.playlists.items.length; pi++) {
        var pl = session.playlists.items[pi];
        if (pl.trackUid && pl.trackUid.value && pl.trackUid.value !== track.id) continue;
        var cl = await midiClipsOf(pl);
        for (var ci = 0; ci < cl.length; ci++) {
          var c2 = cl[ci];
          try { await c2.midi.ready(); } catch (e) { /* ok */ }
          var base = c2.start.value || 0;
          c2.midi.notes.items.forEach(function (n) {
            var abs = base + n.startTick;
            if (abs >= a && abs <= b) push(c2, { rowid: n.rowid, pitch: n.pitch, start: abs, length: Math.max(1, (n.stopTick || n.startTick) - n.startTick), velocity: n.velocity });
          });
        }
      }
    }
    return perClip;
  }

  function resolveParams(specs, vals) {
    var p = {};
    (specs || []).forEach(function (s) {
      var v = vals[s.key];
      p[s.key] = s.type === 'noteval' ? beatsToTicks(v) : v;
    });
    p.seed = seedFrom(vals);
    return p;
  }

  async function applyNote(def, vals) {
    if (busy || !session) return;
    var perClip = await collectNotes();
    var total = 0; perClip.forEach(function (a2) { total += a2.length; });
    if (!total) return status('Select some MIDI notes first, or a region on MIDI tracks.', true);
    var p = resolveParams(def.params, vals);
    busy = true; document.body.classList.add('busy');
    try {
      await session.transaction(def.label, async function () {
        var entries = Array.from(perClip.entries());
        for (var i = 0; i < entries.length; i++) {
          var clip = entries[i][0], notes = entries[i][1];
          var res = def.run(notes, p);
          if (res.kind === 'velocity') {
            var ch = res.changes.map(function (c) { return { note: clip.midi.notes.byId(c.rowid), velocity: c.velocity }; }).filter(function (c) { return c.note; });
            if (ch.length) await clip.midi.setVelocities(ch);
          } else {
            var base = clip.start.value || 0;
            var rm = res.remove.map(function (id) { return clip.midi.notes.byId(id); }).filter(Boolean);
            var add = res.add.map(function (n) { return { pitch: n.pitch, tick: Math.max(0, n.start - base), lengthTicks: n.length, velocity: n.velocity }; });
            if (rm.length) await clip.midi.deleteNotes(rm);
            if (add.length) await clip.addNotes(add);
          }
        }
      });
      status(def.label + ': ' + total + (total === 1 ? ' note.' : ' notes.'));
    } catch (e) {
      status(def.label + " didn't apply: " + (e && e.message ? e.message : e), true);
    } finally { busy = false; document.body.classList.remove('busy'); }
  }

  // ---- automation ----
  function focusedTrack() {
    if (!session) return null;
    var t = (session.focusedTrack && session.focusedTrack.value) || null;
    if (!t) { var u = (session.context.selectionTracks.value || [])[0]; t = u ? session.tracks.byId(u) : null; }
    if (!t && session.visibleTracks && session.visibleTracks.length) t = session.visibleTracks[0];
    if (!t && session.tracks && session.tracks.items && session.tracks.items.length) t = session.tracks.items[0];
    return t;
  }
  function currentLane() {
    var sel = $('lane'); if (!sel) return {};
    var l = lanes[Number(sel.value)];
    if (!l) return {};
    var tr = focusedTrack();
    return { control: l.control, name: (tr ? (tr.name.value || tr.id) + ' ' : '') + l.name };
  }
  function rebuildLaneSelect(prevName) {
    var sel = $('lane'); if (!sel) return;
    sel.replaceChildren();
    if (!lanes.length) { sel.appendChild(Object.assign(document.createElement('option'), { value: '', textContent: 'no track' })); return; }
    var groups = {}, order = [];
    lanes.forEach(function (l, i) { if (!groups[l.group]) { groups[l.group] = []; order.push(l.group); } groups[l.group].push(i); });
    var chosen = 0;
    order.forEach(function (g) {
      var og = document.createElement('optgroup'); og.label = g;
      groups[g].forEach(function (i) {
        var op = document.createElement('option'); op.value = String(i); op.textContent = lanes[i].name;
        if (prevName && lanes[i].name === prevName) { op.selected = true; chosen = i; }
        og.appendChild(op);
      });
      sel.appendChild(og);
    });
    sel.value = String(chosen);
  }
  // Build the list of automatable lanes for the focused track: Volume, Pan, each send, each plugin param.
  var buildingLanes = false;
  async function buildLanes() {
    if (!session || buildingLanes) return;
    buildingLanes = true;
    var prev = (function () { var l = lanes[Number(($('lane') || {}).value)]; return l ? l.name : null; })();
    var track = focusedTrack();
    lanes = [];
    try {
      if (!track) { rebuildLaneSelect(); return; }
      try { await track.loadStrip(); } catch (e) { /* ok */ }
      lanes.push({ group: 'Track', name: 'Volume', control: track.gain });
      lanes.push({ group: 'Track', name: 'Pan', control: track.pan });
      try {
        await track.outputs.load();
        track.outputs.items.filter(function (o) { return o.isSend; }).sort(function (a, b) { return (a.index || 0) - (b.index || 0); }).forEach(function (o) {
          var dest = (o.destinations && o.destinations.value && o.destinations.value.map(function (d) { return d.name; }).join(', ')) || ('Send ' + ((o.index || 0) + 1));
          if (o.gain) lanes.push({ group: 'Sends', name: dest, control: o.gain });
        });
      } catch (e) { /* no sends */ }
      try {
        await track.effects.load();
        var slots = track.effects.items.filter(function (sl) { return !sl.isEmpty; });
        for (var i = 0; i < slots.length; i++) {
          var slot = slots[i];
          try { await slot.controls.load(); } catch (e) { /* ok */ }
          var pname = (slot.pluginName && slot.pluginName.value) || ('Plugin ' + (i + 1));
          (slot.params || []).forEach(function (pm) {
            if (pm.automatable && pm.automatable.value === false) return;
            lanes.push({ group: pname, name: (pm.name && pm.name.value) || pm.id, control: pm });
          });
        }
      } catch (e) { /* no effects */ }
      rebuildLaneSelect(prev);
    } finally { buildingLanes = false; }
  }

  function resolveAutoParams(def, vals, bounds) {
    var lo = bounds.lo, hi = bounds.hi, span = hi - lo;
    var p = {};
    (def.params || []).forEach(function (s) {
      var v = vals[s.key];
      if (s.type === 'noteval') v = beatsToTicks(v);
      else if (def.pct && (s.key === 'from' || s.key === 'to' || s.key === 'value' || s.key === 'min' || s.key === 'max')) v = lo + (v / 100) * span; // absolute
      else if (def.pct && (s.key === 'delta' || s.key === 'amount')) v = (v / 100) * span;                                                       // relative
      p[s.key] = v;
    });
    if (def.pct) { p.lo = lo; p.hi = hi; }
    p.seed = seedFrom(vals);
    return p;
  }

  async function applyAuto(def, vals) {
    if (busy || !session) return;
    var lane = currentLane();
    if (!lane.control) return status('Pick an automation lane first.', true);
    busy = true; document.body.classList.add('busy');
    try {
      try { await session.context.reload(); } catch (e) { /* ok */ }
      var control = lane.control;
      try { await control.load(); } catch (e) { /* ok */ }
      var laneAuto = control.automation;
      try { await laneAuto.load(); } catch (e) { /* ok */ }
      try { await laneAuto.reload(); } catch (e) { /* load is enough */ }
      var items = (laneAuto.items || []).map(function (b) { return { tick: (b.start && b.start.value) || 0, value: (b.value && b.value.value) || 0 }; }).sort(function (a, b) { return a.tick - b.tick; });
      if (!items.length) { status('No breakpoints on ' + lane.name + ' to work on. Draw some, or set the lane to Latch/Write and record a move.', true); return; }
      var ctx = session.context;
      var a = ctx.selectionStart.value, b = ctx.selectionStop.value;
      if (a == null || b == null) { if (items.length) { a = items[0].tick; b = items[items.length - 1].tick; } else { a = null; b = null; } }
      var inRange = (a == null || b == null) ? [] : items.filter(function (p) { return p.tick >= a && p.tick <= b; });
      var bounds = await laneBounds(control, inRange);
      if (!inRange.length) {
        if (def.gen && a != null && b != null && b > a) {
          var count = def.id === 'autoRandom' ? 16 : 2;   // seed points for the generator to shape
          for (var gi = 0; gi < count; gi++) { inRange.push({ tick: Math.round(a + (b - a) * (count === 1 ? 0 : gi / (count - 1))), value: bounds.lo }); }
        } else if (def.gen) {
          status('Select a time range in LUNA first, then ' + def.label + ' will draw into it.', true); return;
        } else {
          status('No breakpoints in range on ' + lane.name + '. Draw a couple, or select a range and use a generator (Ramp, Shape, Fixed, Randomise).', true); return;
        }
      }
      var p = resolveAutoParams(def, vals, bounds);
      p.range = { startTick: a, stopTick: b };
      var res = def.run(inRange, p);
      await writeBreakpoints(laneAuto, res.points, res.range.startTick, res.range.stopTick);
      status(def.label + ' applied to ' + lane.name + ' (' + res.points.length + ' point' + (res.points.length === 1 ? '' : 's') + ').');
      setTimeout(function () { wireCount(control).then(function (w) { if (w != null) status(def.label + ' on ' + lane.name + ': lane now ' + w + ' points.'); }); }, 500);
    } catch (e) {
      status(def.label + " didn't apply: " + (e && e.message ? e.message : e), true);
    } finally { busy = false; document.body.classList.remove('busy'); }
  }

  // Clear the range, then fire the SDK insert WITHOUT awaiting its value-match settle, which can
  // spin for seconds when LUNA clamps a value. The points are written as soon as the post lands;
  // we don't block the UI on confirmation.
  async function writeBreakpoints(laneAuto, points, a, b) {
    try { if (a != null && b != null) await withTimeout(laneAuto.clear(a, b), 1200); } catch (e) { /* clear optional */ }
    laneAuto.insert(points).catch(function () { /* clamp/settle timeout: points already written */ });
  }
  async function wireCount(control) {
    try {
      var node = await luna.raw.get(control.path + '/automation', { children: true, levels: 3, commands: false, flatvalue: true });
      return node && node.children ? node.children.length : null;
    } catch (e) { return null; }
  }
  // A value range for percent params: the breakpoints in range, or (empty lane) a sensible
  // span around the control's current value so generators can still draw something.
  async function laneBounds(control, inRange) {
    if (inRange && inRange.length) return boundsOf(inRange);
    var v = 0;
    try { v = control.value.value; } catch (e) { }
    if (v == null) v = 0;
    if (v >= -0.0001 && v <= 1.0001) return { lo: 0, hi: 1 };   // a 0..1 native parameter
    return { lo: v - 12, hi: v + 12 };                          // dB-ish, centred on the current value
  }
  function boundsOf(points) {
    var lo = Infinity, hi = -Infinity;
    points.forEach(function (p) { lo = Math.min(lo, p.value); hi = Math.max(hi, p.value); });
    if (!isFinite(lo)) return { lo: 0, hi: 1 };
    if (lo === hi) { lo -= 1; hi += 1; }
    return { lo: lo, hi: hi };
  }

  // ---- UI from the registry ----
  function field(spec, value) {
    var init = value == null ? spec.def : value;
    var wrap = document.createElement('label'); wrap.className = 'f' + (spec.type === 'choice' ? ' wide' : '');
    wrap.appendChild(Object.assign(document.createElement('span'), { textContent: spec.label }));
    var input;
    if (spec.type === 'noteval') {
      input = document.createElement('select');
      A.NOTEVALS.forEach(function (nv) {
        var o = document.createElement('option'); o.value = String(nv.beats); o.textContent = nv.label;
        if (Math.abs(nv.beats - Number(init)) < 1e-9) o.selected = true;
        input.appendChild(o);
      });
      input.dataset.num = '1';
    } else if (spec.type === 'choice') {
      input = document.createElement('select');
      spec.options.forEach(function (o) { var op = document.createElement('option'); op.value = String(o.value); op.textContent = o.label; if (String(o.value) === String(init)) op.selected = true; input.appendChild(op); });
      if (spec.int) input.dataset.num = '1';
    } else {
      input = document.createElement('input'); input.type = 'number'; input.value = init;
      if (spec.min != null) input.min = spec.min;
      if (spec.max != null) input.max = spec.max;
      if (spec.type === 'vel') { input.min = 1; input.max = 127; }
      input.dataset.num = '1';
    }
    input.dataset.key = spec.key;
    wrap.appendChild(input);
    return wrap;
  }
  function readFields(card) {
    var vals = {};
    card.querySelectorAll('[data-key]').forEach(function (el) { vals[el.dataset.key] = el.dataset.num ? Number(el.value) : el.value; });
    return vals;
  }
  function card(def, apply) {
    var c = document.createElement('div'); c.className = 'card';
    var head = document.createElement('div'); head.className = 'title';
    head.appendChild(Object.assign(document.createElement('span'), { className: 'cname', textContent: def.label, title: def.label }));
    var btn = Object.assign(document.createElement('button'), { className: 'apply small', textContent: 'Apply' });
    btn.onclick = function () { apply(def, readFields(c)); };
    head.appendChild(btn);
    c.appendChild(head);
    if (def.params && def.params.length) {
      var row = document.createElement('div'); row.className = 'params';
      def.params.forEach(function (s) { row.appendChild(field(s)); });
      c.appendChild(row);
    }
    return c;
  }
  // ===================== Chain + presets =====================
  var chain = { target: 'notes', steps: [] }; // steps: [{ id, vals }]
  function transformsFor(t) { return t === 'auto' ? A.AUTO_TRANSFORMS : A.NOTE_TRANSFORMS; }
  function defById(t, id) { return transformsFor(t).filter(function (d) { return d.id === id; })[0]; }
  function defaultVals(def) { var v = {}; (def.params || []).forEach(function (s) { v[s.key] = s.def; }); return v; }

  function buildPalette() {
    var pal = $('chain-palette'); if (!pal) return; pal.replaceChildren();
    var seen = {};
    transformsFor(chain.target).forEach(function (d) {
      if (!seen[d.cat]) { seen[d.cat] = true; pal.appendChild(Object.assign(document.createElement('div'), { className: 'phead', textContent: d.cat })); }
      var chip = Object.assign(document.createElement('div'), { className: 'pchip', textContent: d.label, draggable: true, title: 'Drag into the chain, or double-click to add' });
      chip.addEventListener('dragstart', function (e) { e.dataTransfer.setData('text/plain', 'new:' + d.id); e.dataTransfer.effectAllowed = 'copy'; });
      chip.addEventListener('dblclick', function () { chain.steps.push({ id: d.id, vals: defaultVals(d) }); renderSteps(); });
      pal.appendChild(chip);
    });
  }

  function renderSteps() {
    var box = $('chain-steps'); if (!box) return; box.replaceChildren();
    if (!chain.steps.length) { box.appendChild(Object.assign(document.createElement('div'), { className: 'empty', textContent: 'Drop blocks here to build a chain.' })); return; }
    chain.steps.forEach(function (st, i) {
      var def = defById(chain.target, st.id); if (!def) return;
      var row = document.createElement('div'); row.className = 'step'; row.draggable = true;
      row.addEventListener('dragstart', function (e) { e.dataTransfer.setData('text/plain', 'move:' + i); e.dataTransfer.effectAllowed = 'move'; row.classList.add('dragging'); });
      row.addEventListener('dragend', function () { row.classList.remove('dragging'); });
      row.appendChild(Object.assign(document.createElement('span'), { className: 'grip', textContent: '\u2630', title: 'Drag to reorder' }));
      row.appendChild(Object.assign(document.createElement('span'), { className: 'num', textContent: String(i + 1) }));
      row.appendChild(Object.assign(document.createElement('span'), { className: 'nm', textContent: def.label }));
      if (def.params && def.params.length) {
        var pr = document.createElement('div'); pr.className = 'params';
        def.params.forEach(function (spec) {
          var f = field(spec, st.vals[spec.key]); var input = f.querySelector('[data-key]');
          input.addEventListener('input', function () { st.vals[spec.key] = input.dataset.num ? Number(input.value) : input.value; });
          pr.appendChild(f);
        });
        row.appendChild(pr);
      }
      var del = Object.assign(document.createElement('button'), { className: 'del', textContent: '\u2715', title: 'Remove' }); del.onclick = function () { chain.steps.splice(i, 1); renderSteps(); };
      row.appendChild(del);
      box.appendChild(row);
    });
  }

  function dropIndex(container, y) {
    var steps = container.querySelectorAll('.step'); 
    for (var i = 0; i < steps.length; i++) { var r = steps[i].getBoundingClientRect(); if (y < r.top + r.height / 2) return i; }
    return steps.length;
  }
  function setupChainDnD() {
    var lane = $('chain-steps'); if (!lane) return;
    lane.addEventListener('dragover', function (e) { e.preventDefault(); lane.classList.add('drag'); });
    lane.addEventListener('dragleave', function (e) { if (e.target === lane) lane.classList.remove('drag'); });
    lane.addEventListener('drop', function (e) {
      e.preventDefault(); lane.classList.remove('drag');
      var d = e.dataTransfer.getData('text/plain') || ''; var idx = dropIndex(lane, e.clientY);
      if (d.indexOf('new:') === 0) {
        var def = defById(chain.target, d.slice(4)); if (def) { chain.steps.splice(idx, 0, { id: def.id, vals: defaultVals(def) }); renderSteps(); }
      } else if (d.indexOf('move:') === 0) {
        var from = Number(d.slice(5)); if (from < idx) idx--; var st = chain.steps.splice(from, 1)[0]; if (st) { chain.steps.splice(idx, 0, st); renderSteps(); }
      }
    });
  }

  async function runChain() {
    if (busy || !session) return;
    if (!chain.steps.length) return status('Add at least one step to the chain.', true);
    return chain.target === 'auto' ? runAutoChain() : runNoteChain();
  }
  async function runNoteChain() {
    var perClip = await collectNotes();
    var total = 0; perClip.forEach(function (a2) { total += a2.length; });
    if (!total) return status('Select some MIDI notes first.', true);
    var steps = chain.steps.map(function (st) { var def = defById('notes', st.id); return { run: def.run, params: resolveParams(def.params, st.vals) }; });
    busy = true; document.body.classList.add('busy');
    try {
      await session.transaction('Automatey chain', async function () {
        var entries = Array.from(perClip.entries());
        for (var i = 0; i < entries.length; i++) {
          var clip = entries[i][0], notes = entries[i][1];
          var out = A.foldNotes(notes, steps);
          if (out.rewrote) {
            var base = clip.start.value || 0;
            var rm = notes.map(function (n) { return clip.midi.notes.byId(n.rowid); }).filter(Boolean);
            var add = out.notes.map(function (n) { return { pitch: n.pitch, tick: Math.max(0, n.start - base), lengthTicks: n.length, velocity: n.velocity }; });
            if (rm.length) await clip.midi.deleteNotes(rm);
            if (add.length) await clip.addNotes(add);
          } else {
            var ch = out.notes.map(function (n) { return { note: clip.midi.notes.byId(n.rowid), velocity: n.velocity }; }).filter(function (c) { return c.note; });
            if (ch.length) await clip.midi.setVelocities(ch);
          }
        }
      });
      status('Ran a chain of ' + chain.steps.length + ' on ' + total + (total === 1 ? ' note.' : ' notes.'));
    } catch (e) { status("Chain didn't run: " + (e && e.message ? e.message : e), true); }
    finally { busy = false; document.body.classList.remove('busy'); }
  }
  async function runAutoChain() {
    var lane = currentLane();
    if (!lane.control) return status('Pick an automation lane for the chain.', true);
    busy = true; document.body.classList.add('busy');
    try {
      try { await session.context.reload(); } catch (e) { }
      var control = lane.control;
      try { await control.load(); } catch (e) { }
      var laneAuto = control.automation;
      try { await laneAuto.load(); } catch (e) { }
      try { await laneAuto.reload(); } catch (e) { }
      var items = (laneAuto.items || []).map(function (b) { return { tick: (b.start && b.start.value) || 0, value: (b.value && b.value.value) || 0 }; }).sort(function (a, b) { return a.tick - b.tick; });
      if (!items.length) { status('No breakpoints on ' + lane.name + ' to work on.', true); return; }
      var ctx = session.context; var a = ctx.selectionStart.value, b = ctx.selectionStop.value;
      if (a == null || b == null) { a = items[0].tick; b = items[items.length - 1].tick; }
      var cur = items.filter(function (p) { return p.tick >= a && p.tick <= b; });
      if (!cur.length) { status('No breakpoints in the selected range on ' + lane.name + '.', true); return; }
      chain.steps.forEach(function (st) {
        var def = defById('auto', st.id); if (!def) return;
        var p = resolveAutoParams(def, st.vals, boundsOf(cur)); p.range = { startTick: a, stopTick: b };
        cur = def.run(cur, p).points;
      });
      await writeBreakpoints(laneAuto, cur, a, b);
      status('Ran a chain of ' + chain.steps.length + ' on ' + lane.name + '.');
      setTimeout(function () { wireCount(control).then(function (w) { if (w != null) status('Chain on ' + lane.name + ': lane now ' + w + ' points.'); }); }, 500);
    } catch (e) { status("Chain didn't run: " + (e && e.message ? e.message : e), true); }
    finally { busy = false; document.body.classList.remove('busy'); }
  }

  var PKEY = 'automatey.presets';
  function loadPresets() { try { return JSON.parse(localStorage.getItem(PKEY) || '[]'); } catch (e) { return []; } }
  function storePresets(list) { try { localStorage.setItem(PKEY, JSON.stringify(list)); } catch (e) { } }
  function refreshPresetList(sel) {
    var el = $('preset-list'); if (!el) return; var list = loadPresets();
    el.replaceChildren(Object.assign(document.createElement('option'), { value: '', textContent: '—' }));
    list.forEach(function (p) { el.appendChild(Object.assign(document.createElement('option'), { value: p.name, textContent: p.name + ' (' + (p.target === 'auto' ? 'auto' : 'notes') + ')' })); });
    if (sel) el.value = sel;
  }
  function applyChain(p) { chain.target = p.target === 'auto' ? 'auto' : 'notes'; var ts = $('chain-target'); if (ts) ts.value = chain.target; chain.steps = JSON.parse(JSON.stringify(p.steps || [])); buildPalette(); renderSteps(); }
  function savePreset() {
    var name = ($('preset-name').value || '').trim();
    if (!name) return status('Give the preset a name first.', true);
    if (!chain.steps.length) return status('Nothing to save yet: add steps first.', true);
    var list = loadPresets().filter(function (p) { return p.name !== name; });
    list.push({ name: name, target: chain.target, steps: JSON.parse(JSON.stringify(chain.steps)) });
    storePresets(list); refreshPresetList(name); status('Saved preset "' + name + '".');
  }
  function deletePreset() { var name = $('preset-list').value; if (!name) return; storePresets(loadPresets().filter(function (p) { return p.name !== name; })); refreshPresetList(); $('preset-name').value = ''; status('Deleted "' + name + '".'); }
  async function copyChain() { var p = { name: ($('preset-name').value || 'chain'), target: chain.target, steps: chain.steps }; await copyText(JSON.stringify(p)); status('Chain copied as text. Share it, or paste it into another Automatey with Import.'); }
  async function importChain() {
    var txt = ''; try { txt = await navigator.clipboard.readText(); } catch (e) { txt = ''; }
    if (!txt) return status('Copy a chain to the clipboard first, then press Import.', true);
    try { var p = JSON.parse(txt); if (!p || !p.steps) throw 0; applyChain(p); if (p.name) $('preset-name').value = p.name; status('Imported a chain of ' + p.steps.length + ' step(s).'); }
    catch (e) { status("The clipboard didn't hold a valid Automatey chain.", true); }
  }
  function prefsCtx() { return session.preferences.context('com.eventfieldaudio.automatey.luna'); }
  async function sessionSave() {
    if (!session) return status('No session open.', true);
    try {
      var prefs = prefsCtx(); if (prefs.load) await prefs.load();
      var val = { target: chain.target, steps: chain.steps };
      var v = prefs.value('chain', 'current');
      if (v && v.value !== undefined) await v.set(val); else await prefs.add('chain', 'current', val);
      status('Stored this chain inside the session. Save the session to keep it.');
    } catch (e) { status("Couldn't store with the session: " + (e && e.message ? e.message : e), true); }
  }
  async function sessionLoad() {
    if (!session) return status('No session open.', true);
    try {
      var prefs = prefsCtx(); if (prefs.load) await prefs.load();
      var v = prefs.value('chain', 'current'); var p = v ? v.value : null;
      if (!p || !p.steps) return status('No chain stored in this session yet.', true);
      applyChain(p); status('Loaded the chain stored in this session.');
    } catch (e) { status("Couldn't read from the session: " + (e && e.message ? e.message : e), true); }
  }
  function initChain() {
    buildPalette(); renderSteps(); refreshPresetList(); setupChainDnD();
    $('chain-target').onchange = function () { chain.target = $('chain-target').value; chain.steps = []; buildPalette(); renderSteps(); };
    $('chain-run').onclick = runChain;
    $('preset-list').onchange = function () { var n = $('preset-list').value; if (n) { var p = loadPresets().filter(function (x) { return x.name === n; })[0]; if (p) { applyChain(p); $('preset-name').value = n; status('Loaded "' + n + '".'); } } };
    $('preset-save').onclick = savePreset;
    $('preset-del').onclick = deletePreset;
    $('preset-copy').onclick = copyChain;
    $('preset-import').onclick = importChain;
    $('preset-ssave').onclick = sessionSave;
    $('preset-sload').onclick = sessionLoad;
  }

  // ===================== Automation recorder (capture lane moves as shapes) =====================
  var SHAPEKEY = 'automatey.shapes';
  function loadShapes() { try { return JSON.parse(localStorage.getItem(SHAPEKEY) || '[]'); } catch (e) { return []; } }
  function storeShapes(a) { try { localStorage.setItem(SHAPEKEY, JSON.stringify(a)); } catch (e) { } }
  function readLanePoints(laneAuto) {
    return (laneAuto.items || []).map(function (b) { return { tick: (b.start && b.start.value) || 0, value: (b.value && b.value.value) || 0 }; }).sort(function (x, y) { return x.tick - y.tick; });
  }
  async function captureLane() {
    if (busy || !session) return;
    var lane = currentLane();
    if (!lane.control) return status('Pick a lane to capture first.', true);
    try {
      var control = lane.control; try { await control.load(); } catch (e) { }
      var laneAuto = control.automation; try { await laneAuto.load(); } catch (e) { } try { await laneAuto.reload(); } catch (e) { }
      var items = readLanePoints(laneAuto);
      if (items.length < 2) return status('Draw or record at least two breakpoints on ' + lane.name + ' first.', true);
      var shape = A.captureShape(items, { startTick: items[0].tick, stopTick: items[items.length - 1].tick });
      var list = loadShapes(); var name = 'Shape ' + (list.length + 1);
      list.push({ name: name, points: shape.points }); storeShapes(list); renderCaptured();
      status('Captured ' + items.length + ' points from ' + lane.name + ' as "' + name + '". Apply it to any lane and range.');
    } catch (e) { status("Couldn't capture: " + (e && e.message ? e.message : e), true); }
  }
  async function applyCaptured(entry) {
    if (busy || !session) return;
    var lane = currentLane();
    if (!lane.control) return status('Pick a lane to apply the shape to.', true);
    busy = true; document.body.classList.add('busy');
    try {
      var control = lane.control; try { await control.load(); } catch (e) { }
      var laneAuto = control.automation; try { await laneAuto.load(); } catch (e) { } try { await laneAuto.reload(); } catch (e) { }
      var items = readLanePoints(laneAuto);
      var ctx = session.context; var a = ctx.selectionStart.value, b = ctx.selectionStop.value;
      if (a == null || b == null) {
        if (items.length) { a = items[0].tick; b = items[items.length - 1].tick; }
        else { status('Select a time range in LUNA to place the shape (the lane is empty).', true); return; }
      }
      var res = A.stampShape({ points: entry.points }, { startTick: a, stopTick: b });
      await writeBreakpoints(laneAuto, res.points, a, b);
      status('Stamped "' + entry.name + '" onto ' + lane.name + '.');
      setTimeout(function () { wireCount(control).then(function (w) { if (w != null) status('"' + entry.name + '" on ' + lane.name + ': lane now ' + w + ' points.'); }); }, 500);
    } catch (e) { status("Couldn't apply shape: " + (e && e.message ? e.message : e), true); }
    finally { busy = false; document.body.classList.remove('busy'); }
  }
  function renderCaptured() {
    var host = $('auto-list'); if (!host) return;
    var old = document.getElementById('captured-cat'); if (old) old.remove();
    var sec = document.createElement('div'); sec.className = 'cat'; sec.id = 'captured-cat';
    sec.appendChild(Object.assign(document.createElement('div'), { className: 'cathead', textContent: 'Captured Shapes' }));
    var cards = document.createElement('div'); cards.className = 'cards';
    var cap = document.createElement('div'); cap.className = 'card';
    var ch = document.createElement('div'); ch.className = 'title';
    ch.appendChild(Object.assign(document.createElement('span'), { className: 'cname', textContent: 'Capture lane' }));
    var cb = Object.assign(document.createElement('button'), { className: 'apply small', textContent: 'Capture' }); cb.onclick = captureLane;
    ch.appendChild(cb); cap.appendChild(ch);
    cap.appendChild(Object.assign(document.createElement('div'), { className: 'f', textContent: 'Reads the selected lane into a reusable shape.', style: 'text-transform:none;font-size:9.5px;' }));
    cards.appendChild(cap);
    loadShapes().forEach(function (entry, i) {
      var c = document.createElement('div'); c.className = 'card';
      var head = document.createElement('div'); head.className = 'title';
      head.appendChild(Object.assign(document.createElement('span'), { className: 'cname', textContent: entry.name, title: entry.name }));
      var ab = Object.assign(document.createElement('button'), { className: 'apply small', textContent: 'Apply' }); ab.onclick = function () { applyCaptured(entry); };
      head.appendChild(ab);
      var del = Object.assign(document.createElement('button'), { className: 'del', textContent: '\u2715', title: 'Delete' });
      del.style.cssText = 'width:20px;height:18px;margin-left:4px;'; del.onclick = function () { var l = loadShapes(); l.splice(i, 1); storeShapes(l); renderCaptured(); };
      head.appendChild(del);
      c.appendChild(head);
      c.appendChild(Object.assign(document.createElement('div'), { className: 'f', textContent: entry.points.length + ' points', style: 'text-transform:none;font-size:9.5px;' }));
      cards.appendChild(c);
    });
    sec.appendChild(cards); host.appendChild(sec);
  }

  function buildSections(container, defs, apply) {
    if (!container) return; container.replaceChildren();
    var cats = [], byCat = {};
    defs.forEach(function (d) { if (!byCat[d.cat]) { byCat[d.cat] = []; cats.push(d.cat); } byCat[d.cat].push(d); });
    cats.forEach(function (cat) {
      var sec = document.createElement('div'); sec.className = 'cat';
      sec.appendChild(Object.assign(document.createElement('div'), { className: 'cathead', textContent: cat }));
      var cards = document.createElement('div'); cards.className = 'cards';
      byCat[cat].forEach(function (d) { cards.appendChild(card(d, apply)); });
      sec.appendChild(cards); container.appendChild(sec);
    });
  }
  function buildUI() {
    buildSections($('notes-list'), A.NOTE_TRANSFORMS, applyNote);
    buildSections($('auto-list'), A.AUTO_TRANSFORMS, applyAuto);
    renderCaptured();
    initChain();
    for (var t of document.querySelectorAll('.tab')) t.onclick = function (e) { showTab(e.target.dataset.tab); };
    var q = $('search');
    if (q) q.oninput = function () {
      var s = q.value.trim().toLowerCase();
      document.querySelectorAll('.card').forEach(function (c) { c.style.display = !s || c.textContent.toLowerCase().includes(s) ? '' : 'none'; });
      document.querySelectorAll('.cat').forEach(function (sec) { var any = Array.prototype.some.call(sec.querySelectorAll('.card'), function (c) { return c.style.display !== 'none'; }); sec.style.display = any ? '' : 'none'; });
    };
  }
  function showTab(name) {
    for (var p of document.querySelectorAll('.pane')) p.classList.toggle('on', p.dataset.tab === name);
    for (var t of document.querySelectorAll('.tab')) t.classList.toggle('on', t.dataset.tab === name);
    if ((name === 'auto' || name === 'chain') && session) buildLanes().then(refreshReadout);
  }

  // ---- selection readout, kept live ----
  function refreshReadout() {
    if (!session) return;
    var ctx = session.context;
    var sel = ctx.notes || [];
    var n = sel.reduce(function (s, p) { return s + p.notes.length; }, 0);
    var lane = currentLane();
    var r = $('readout');
    if (r) r.textContent = (n ? n + ' note' + (n === 1 ? '' : 's') + ' selected' : 'No notes selected') + (lane.name ? ' · lane: ' + lane.name : '');
  }

  // ---- splash ----
  function initSplash() {
    var sp = $('splash');
    if (!sp) return;
    sp.onclick = function () { sp.classList.add('gone'); };
    setTimeout(function () { sp.classList.add('ready'); }, 300);
    var ban = document.querySelector('.banner');
    if (ban) { ban.style.cursor = 'pointer'; ban.title = 'Show the splash screen'; ban.onclick = function () { sp.classList.add('ready'); sp.classList.remove('gone'); }; }
  }

  var releases = [];
  function releaseAll() { releases.forEach(function (u) { try { u(); } catch (e) {} }); releases = []; }

  async function bind() {
    releaseAll();
    session = null;
    try { session = (luna.sessions.current && luna.sessions.current()) || null; } catch (e) { session = null; }
    if (!session) { try { session = await luna.session(); } catch (e) { session = null; } }
    if (!session) { status('No session open. Open or create one in LUNA and it will connect.', true); var r0 = $('readout'); if (r0) r0.textContent = 'Waiting for a session…'; return; }
    try {
      if (session.ready) await session.ready();
      await session.playlists.load();
      var ctx = session.context;
      [ctx.selectionNotes, ctx.selectionStart, ctx.selectionStop].forEach(function (p) { if (p && p.onChange) releases.push(p.onChange(refreshReadout)); });
      if (ctx.selectionTracks && ctx.selectionTracks.onChange) releases.push(ctx.selectionTracks.onChange(function () { buildLanes().then(refreshReadout); }));
      if (session.focusedTrack && session.focusedTrack.onChange) releases.push(session.focusedTrack.onChange(refreshReadout));
      status('Ready. Select notes (or a region), pick a transform, and hit Apply.');
      refreshReadout();
    } catch (e) {
      status("Couldn't read the session: " + (e && e.message ? e.message : e), true);
    }
  }

  async function connect() {
    for (var i = 0; i < 60 && !luna; i++) {
      try { luna = await Luna.connect(); } catch (e) { await new Promise(function (r) { setTimeout(r, 1000); }); }
    }
    if (!luna) return status('Not connected to LUNA.', true);
    if (Luna && Luna.TICKS_PER_BEAT) PPQ = Luna.TICKS_PER_BEAT;
    try { if (luna.sessions && luna.sessions.ready) await luna.sessions.ready(); } catch (e) { /* carry on */ }
    await bind();
    try {
      if (luna.sessions) {
        if (luna.sessions.focused && luna.sessions.focused.onChange) luna.sessions.focused.onChange(bind);
        if (luna.sessions.items && luna.sessions.items.onChange) luna.sessions.items.onChange(bind);
      }
    } catch (e) { /* ok */ }
  }

  buildUI();
  showTab('notes');
  initSplash();
  connect();
})();
