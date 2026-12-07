/*
 * Automatey - transform math (EventField Audio)
 *
 * Pure functions, no LUNA. Everything the add-on does to MIDI notes and to automation
 * breakpoints is worked out here, so it can be unit-tested on its own. main.js reads the
 * selection from LUNA, calls these, and writes the result back.
 *
 * Two shapes flow through:
 *   note        { rowid, pitch, start, length, velocity }   ticks, absolute (session) time
 *   breakpoint  { tick, value }                              one automation point
 *
 * A note transform returns one of:
 *   { kind: 'velocity', changes: [{ rowid, velocity }] }     a velocity-only edit
 *   { kind: 'rewrite',  remove: [rowid], add: [note] }       delete-then-add (pitch/time/length)
 * so the wiring knows whether to use setVelocities or a delete+add transaction.
 *
 * An automation transform always returns { points: [breakpoint], range: { startTick, stopTick } }:
 * the points replace everything in range, as one undo entry.
 */
(function () {
  'use strict';

  var TICKS_PER_BEAT = 960; // LUNA's PPQ; main.js passes Luna.TICKS_PER_BEAT in case it differs.

  // ---- helpers ----
  var clamp = function (v, lo, hi) { return v < lo ? lo : v > hi ? hi : v; };
  var vClamp = function (v) { return clamp(Math.round(v), 1, 127); };   // velocity 1..127
  var pClamp = function (v) { return clamp(Math.round(v), 0, 127); };   // pitch 0..127
  var round = Math.round;

  // Deterministic RNG (mulberry32) so tests are repeatable and a "seed" can lock a random pass.
  function makeRng(seed) {
    var a = (seed >>> 0) || 1;
    return function () {
      a |= 0; a = (a + 0x6d2b79f5) | 0;
      var t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  // A ± b uniform.
  function jitter(rng, amount) { return (rng() * 2 - 1) * amount; }

  // Span of a set of items by a tick-reading function. Falls back to an explicit range.
  function spanOf(items, startOf, stopOf, range) {
    if (range && range.startTick != null && range.stopTick != null) return { a: range.startTick, b: range.stopTick };
    if (!items.length) return { a: 0, b: 0 };
    var a = Infinity, b = -Infinity;
    for (var i = 0; i < items.length; i++) { a = Math.min(a, startOf(items[i])); b = Math.max(b, stopOf(items[i])); }
    return { a: a, b: b };
  }

  // Position of a note/point in a 0..1 ramp across the span (by its start).
  function fraction(t, a, b) { return b > a ? clamp((t - a) / (b - a), 0, 1) : 0; }

  // Shape a 0..1 ramp. curve 0 = linear; >0 slow start (exponential); <0 fast start.
  function shape(f, curve) {
    if (!curve) return f;
    var k = Math.pow(2, curve * 4); // curve in roughly -1..1
    return Math.pow(f, k);
  }

  // =====================================================================================
  //  NOTE TRANSFORMS
  // =====================================================================================

  function velEdit(changes) { return { kind: 'velocity', changes: changes }; }
  function rewrite(notes, make) {
    var add = [], remove = [];
    for (var i = 0; i < notes.length; i++) {
      var n = make(notes[i], i);
      if (!n) continue;
      remove.push(notes[i].rowid);
      add.push({ pitch: pClamp(n.pitch), start: Math.max(0, round(n.start)), length: Math.max(1, round(n.length)), velocity: vClamp(n.velocity) });
    }
    return { kind: 'rewrite', remove: remove, add: add };
  }

  var SCALES = {
    major: [0, 2, 4, 5, 7, 9, 11], minor: [0, 2, 3, 5, 7, 8, 10], harmonic_minor: [0, 2, 3, 5, 7, 8, 11],
    dorian: [0, 2, 3, 5, 7, 9, 10], mixolydian: [0, 2, 4, 5, 7, 9, 10], lydian: [0, 2, 4, 6, 7, 9, 11],
    phrygian: [0, 1, 3, 5, 7, 8, 10], pentatonic: [0, 2, 4, 7, 9], minor_pentatonic: [0, 3, 5, 7, 10],
    blues: [0, 3, 5, 6, 7, 10], whole_tone: [0, 2, 4, 6, 8, 10], chromatic: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]
  };
  function snapPitch(pitch, root, scale) {
    var best = pitch, bestd = 99;
    for (var oct = -1; oct <= 1; oct++) {
      var octBase = Math.floor((pitch - root) / 12) + oct;
      for (var k = 0; k < scale.length; k++) {
        var cand = root + scale[k] + 12 * octBase, d = Math.abs(cand - pitch);
        if (d < bestd) { bestd = d; best = cand; }
      }
    }
    return best;
  }
  // A rewrite that can change the note count: remove every input note, add whatever builder returns.
  function rewriteAll(notes, builder) {
    var add = builder(notes).map(function (n) { return { pitch: pClamp(n.pitch), start: Math.max(0, round(n.start)), length: Math.max(1, round(n.length)), velocity: vClamp(n.velocity) }; });
    return { kind: 'rewrite', remove: notes.map(function (n) { return n.rowid; }), add: add };
  }

  var NoteOps = {
    // --- velocity only ---
    fixedVelocity: function (notes, o) {
      var v = vClamp(o.value);
      return velEdit(notes.map(function (n) { return { rowid: n.rowid, velocity: v }; }));
    },
    randomVelocity: function (notes, o) {
      var rng = makeRng(o.seed), lo = Math.min(o.min, o.max), hi = Math.max(o.min, o.max);
      return velEdit(notes.map(function (n) { return { rowid: n.rowid, velocity: vClamp(lo + rng() * (hi - lo)) }; }));
    },
    crescendo: function (notes, o) {
      var s = spanOf(notes, function (n) { return n.start; }, function (n) { return n.start; }, o.range);
      return velEdit(notes.map(function (n) {
        var f = shape(fraction(n.start, s.a, s.b), o.curve || 0);
        return { rowid: n.rowid, velocity: vClamp(o.from + (o.to - o.from) * f) };
      }));
    },
    exponentialVelocity: function (notes, o) {
      return NoteOps.crescendo(notes, { from: o.from, to: o.to, curve: o.curve == null ? 0.6 : o.curve, range: o.range });
    },
    velocityLimiter: function (notes, o) {
      var lo = o.min == null ? 1 : o.min, hi = o.max == null ? 127 : o.max;
      return velEdit(notes.map(function (n) { return { rowid: n.rowid, velocity: vClamp(clamp(n.velocity, lo, hi)) }; }));
    },
    humanizeVelocity: function (notes, o) {
      var rng = makeRng(o.seed), amt = o.amount || 0;
      return velEdit(notes.map(function (n) { return { rowid: n.rowid, velocity: vClamp(n.velocity + jitter(rng, amt)) }; }));
    },

    // --- pitch (rewrite) ---
    transpose: function (notes, o) {
      return rewrite(notes, function (n) { return { pitch: n.pitch + o.semitones, start: n.start, length: n.length, velocity: n.velocity }; });
    },
    randomPitch: function (notes, o) {
      var rng = makeRng(o.seed), r = o.range || 0;
      return rewrite(notes, function (n) { return { pitch: n.pitch + round(jitter(rng, r)), start: n.start, length: n.length, velocity: n.velocity }; });
    },
    reversePitch: function (notes, o) {
      if (!notes.length) return rewrite(notes, function () { return null; });
      var lo = Infinity, hi = -Infinity;
      notes.forEach(function (n) { lo = Math.min(lo, n.pitch); hi = Math.max(hi, n.pitch); });
      return rewrite(notes, function (n) { return { pitch: lo + hi - n.pitch, start: n.start, length: n.length, velocity: n.velocity }; });
    },

    // --- position / length (rewrite) ---
    reversePosition: function (notes, o) {
      o = o || {};
      var s = spanOf(notes, function (n) { return n.start; }, function (n) { return n.start + n.length; }, o.range);
      return rewrite(notes, function (n) { return { pitch: n.pitch, start: s.a + s.b - (n.start + n.length), length: n.length, velocity: n.velocity }; });
    },
    scaleTime: function (notes, o) {
      var s = spanOf(notes, function (n) { return n.start; }, function (n) { return n.start + n.length; }, o.range);
      var f = o.factor;
      return rewrite(notes, function (n) { return { pitch: n.pitch, start: s.a + (n.start - s.a) * f, length: n.length * f, velocity: n.velocity }; });
    },
    humanizeTiming: function (notes, o) {
      var rng = makeRng(o.seed), amt = o.amount || 0;
      return rewrite(notes, function (n) { return { pitch: n.pitch, start: n.start + jitter(rng, amt), length: n.length, velocity: n.velocity }; });
    },
    fixedLength: function (notes, o) {
      return rewrite(notes, function (n) { return { pitch: n.pitch, start: n.start, length: o.length, velocity: n.velocity }; });
    },
    maxLength: function (notes, o) {
      return rewrite(notes, function (n) { return { pitch: n.pitch, start: n.start, length: Math.min(n.length, o.length), velocity: n.velocity }; });
    },
    minLength: function (notes, o) {
      return rewrite(notes, function (n) { return { pitch: n.pitch, start: n.start, length: Math.max(n.length, o.length), velocity: n.velocity }; });
    },
    quantizeLength: function (notes, o) {
      var g = o.grid;
      return rewrite(notes, function (n) { return { pitch: n.pitch, start: n.start, length: Math.max(g, round(n.length / g) * g), velocity: n.velocity }; });
    },
    quantizePosition: function (notes, o) {
      var g = o.grid, strength = o.strength == null ? 1 : o.strength;
      return rewrite(notes, function (n) {
        var q = round(n.start / g) * g;
        return { pitch: n.pitch, start: n.start + (q - n.start) * strength, length: n.length, velocity: n.velocity };
      });
    },

    // --- combined ---
    randomize: function (notes, o) {
      var rng = makeRng(o.seed), p = o.pitch || 0, l = o.length || 0;
      var out = rewrite(notes, function (n) {
        return {
          pitch: n.pitch + round(jitter(rng, p)),
          start: n.start,
          length: Math.max(1, n.length + jitter(rng, l)),
          velocity: n.velocity + jitter(rng, o.velocity || 0)
        };
      });
      return out;
    },
    humanize: function (notes, o) {
      // Timing + velocity jitter together, one rewrite.
      var rng = makeRng(o.seed), t = o.time || 0, v = o.velocity || 0;
      return rewrite(notes, function (n) {
        return { pitch: n.pitch, start: n.start + jitter(rng, t), length: n.length, velocity: n.velocity + jitter(rng, v) };
      });
    },

    // --- pitch & harmony (new) ---
    melodicInversion: function (notes, o) { var pv = o.pivot == null ? 60 : o.pivot; return rewrite(notes, function (n) { return { pitch: 2 * pv - n.pitch, start: n.start, length: n.length, velocity: n.velocity }; }); },
    snapToKey: function (notes, o) { var scale = SCALES[o.scale] || SCALES.major, root = ((o.root || 0) % 12 + 12) % 12; return rewrite(notes, function (n) { return { pitch: snapPitch(n.pitch, root, scale), start: n.start, length: n.length, velocity: n.velocity }; }); },
    foldToRange: function (notes, o) { var lo = o.low == null ? 48 : o.low, hi = o.high == null ? 72 : o.high; return rewrite(notes, function (n) { var p = n.pitch; while (p < lo) p += 12; while (p > hi) p -= 12; return { pitch: p, start: n.start, length: n.length, velocity: n.velocity }; }); },
    harmonize: function (notes, o) { var iv = o.interval || 0; return rewriteAll(notes, function (ns) { var out = []; ns.forEach(function (n) { out.push({ pitch: n.pitch, start: n.start, length: n.length, velocity: n.velocity }); out.push({ pitch: n.pitch + iv, start: n.start, length: n.length, velocity: n.velocity }); }); return out; }); },

    // --- dynamics (new) ---
    compressVelocity: function (notes, o) { var c = o.center == null ? 64 : o.center, r = o.ratio == null ? 0.5 : o.ratio; return velEdit(notes.map(function (n) { return { rowid: n.rowid, velocity: vClamp(c + (n.velocity - c) * r) }; })); },
    accent: function (notes, o) { var every = Math.max(1, o.every || 2), amt = o.amount || 20; var order = notes.slice().sort(function (a, b) { return a.start - b.start; }); var boost = {}; order.forEach(function (n, i) { if (i % every === 0) boost[n.rowid] = amt; }); return velEdit(notes.map(function (n) { return { rowid: n.rowid, velocity: vClamp(n.velocity + (boost[n.rowid] || 0)) }; })); },
    velocityFromPitch: function (notes, o) { if (!notes.length) return velEdit([]); var lo = Infinity, hi = -Infinity; notes.forEach(function (n) { lo = Math.min(lo, n.pitch); hi = Math.max(hi, n.pitch); }); var lv = o.min == null ? 40 : o.min, hv = o.max == null ? 110 : o.max; return velEdit(notes.map(function (n) { var f = hi > lo ? (n.pitch - lo) / (hi - lo) : 0.5; return { rowid: n.rowid, velocity: vClamp(lv + (hv - lv) * f) }; })); },
    velocityFromLength: function (notes, o) { if (!notes.length) return velEdit([]); var lo = Infinity, hi = -Infinity; notes.forEach(function (n) { lo = Math.min(lo, n.length); hi = Math.max(hi, n.length); }); var lv = o.min == null ? 40 : o.min, hv = o.max == null ? 110 : o.max; return velEdit(notes.map(function (n) { var f = hi > lo ? (n.length - lo) / (hi - lo) : 0.5; return { rowid: n.rowid, velocity: vClamp(lv + (hv - lv) * f) }; })); },
    smoothVelocity: function (notes, o) { var amt = o.amount == null ? 0.5 : o.amount; var order = notes.slice().sort(function (a, b) { return a.start - b.start; }); var vals = order.map(function (n) { return n.velocity; }); var out = {}; for (var i = 0; i < order.length; i++) { var prev = vals[i - 1] == null ? vals[i] : vals[i - 1], next = vals[i + 1] == null ? vals[i] : vals[i + 1]; out[order[i].rowid] = vClamp(vals[i] + ((prev + vals[i] + next) / 3 - vals[i]) * amt); } return velEdit(notes.map(function (n) { return { rowid: n.rowid, velocity: out[n.rowid] }; })); },

    // --- timing & rhythm (new) ---
    swing: function (notes, o) { var g = o.grid || 0, amt = (o.amount || 0) / 100; if (!g) return rewrite(notes, function (n) { return { pitch: n.pitch, start: n.start, length: n.length, velocity: n.velocity }; }); return rewrite(notes, function (n) { var idx = Math.round(n.start / g), delay = (idx % 2 !== 0) ? g * amt : 0; return { pitch: n.pitch, start: n.start + delay, length: n.length, velocity: n.velocity }; }); },
    nudge: function (notes, o) { var t = o.ticks || 0; return rewrite(notes, function (n) { return { pitch: n.pitch, start: Math.max(0, n.start + t), length: n.length, velocity: n.velocity }; }); },

    // --- length (new) ---
    legato: function (notes, o) { var gap = o.gap || 0; var order = notes.slice().sort(function (a, b) { return a.start - b.start; }); var next = {}; for (var i = 0; i < order.length; i++) { next[order[i].rowid] = order[i + 1] ? order[i + 1].start : order[i].start + order[i].length; } return rewrite(notes, function (n) { return { pitch: n.pitch, start: n.start, length: Math.max(1, next[n.rowid] - n.start - gap), velocity: n.velocity }; }); },
    staccato: function (notes, o) { var f = o.fraction == null ? 0.5 : o.fraction; return rewrite(notes, function (n) { return { pitch: n.pitch, start: n.start, length: Math.max(1, n.length * f), velocity: n.velocity }; }); },

    // --- structural (new) ---
    strum: function (notes, o) { var sp = o.spread || 0; var order = notes.slice().sort(function (a, b) { return a.start - b.start || a.pitch - b.pitch; }); var off = {}, curStart = null, idx = 0; order.forEach(function (n) { if (curStart === null || Math.abs(n.start - curStart) > 1) { curStart = n.start; idx = 0; } off[n.rowid] = idx * sp; idx++; }); return rewrite(notes, function (n) { return { pitch: n.pitch, start: n.start + (off[n.rowid] || 0), length: n.length, velocity: n.velocity }; }); },
    thin: function (notes, o) { var every = Math.max(2, o.keep || 2); var order = notes.slice().sort(function (a, b) { return a.start - b.start; }); var keep = {}; order.forEach(function (n, i) { if (i % every === 0) keep[n.rowid] = true; }); return rewriteAll(notes, function (ns) { return ns.filter(function (n) { return keep[n.rowid]; }).map(function (n) { return { pitch: n.pitch, start: n.start, length: n.length, velocity: n.velocity }; }); }); },
    echo: function (notes, o) { var times = Math.max(1, o.times || 1), delay = o.delay || 0, fall = o.falloff == null ? 0.7 : o.falloff; return rewriteAll(notes, function (ns) { var out = []; ns.forEach(function (n) { out.push({ pitch: n.pitch, start: n.start, length: n.length, velocity: n.velocity }); var v = n.velocity; for (var k = 1; k <= times; k++) { v = v * fall; out.push({ pitch: n.pitch, start: n.start + delay * k, length: n.length, velocity: Math.max(1, v) }); } }); return out; }); }
  };

  // =====================================================================================
  //  AUTOMATION TRANSFORMS  (breakpoints [{tick, value}] within a range)
  // =====================================================================================
  // value bounds: controls carry a [lo, hi] in their own units (e.g. gain dB). Ops that need a
  // midpoint or clamp take { lo, hi }; without it they use the breakpoints' own min/max.

  function autoBounds(points, o) {
    if (o && o.lo != null && o.hi != null) return { lo: o.lo, hi: o.hi };
    if (!points.length) return { lo: 0, hi: 1 };
    var lo = Infinity, hi = -Infinity;
    points.forEach(function (p) { lo = Math.min(lo, p.value); hi = Math.max(hi, p.value); });
    return { lo: lo, hi: hi };
  }
  function clampVal(v, o) { return o && o.lo != null && o.hi != null ? clamp(v, o.lo, o.hi) : v; }
  function autoResult(points, range) {
    points.sort(function (a, b) { return a.tick - b.tick; });
    return { points: points, range: range };
  }

  var AutoOps = {
    fixed: function (pts, o) {
      return autoResult(pts.map(function (p) { return { tick: p.tick, value: clampVal(o.value, o) }; }), o.range);
    },
    offset: function (pts, o) {
      return autoResult(pts.map(function (p) { return { tick: p.tick, value: clampVal(p.value + o.delta, o) }; }), o.range);
    },
    scaleValue: function (pts, o) {
      var b = autoBounds(pts, o), mid = o.around == null ? (b.lo + b.hi) / 2 : o.around;
      return autoResult(pts.map(function (p) { return { tick: p.tick, value: clampVal(mid + (p.value - mid) * o.factor, o) }; }), o.range);
    },
    ramp: function (pts, o) {
      var s = spanOf(pts, function (p) { return p.tick; }, function (p) { return p.tick; }, o.range);
      return autoResult(pts.map(function (p) {
        var f = shape(fraction(p.tick, s.a, s.b), o.curve || 0);
        return { tick: p.tick, value: clampVal(o.from + (o.to - o.from) * f, o) };
      }), o.range);
    },
    reverseValue: function (pts, o) {
      var b = autoBounds(pts, o);
      return autoResult(pts.map(function (p) { return { tick: p.tick, value: clampVal(b.lo + b.hi - p.value, o) }; }), o.range);
    },
    reverseTime: function (pts, o) {
      var s = spanOf(pts, function (p) { return p.tick; }, function (p) { return p.tick; }, o.range);
      return autoResult(pts.map(function (p) { return { tick: round(s.a + s.b - p.tick), value: p.value }; }), o.range);
    },
    scaleTime: function (pts, o) {
      var s = spanOf(pts, function (p) { return p.tick; }, function (p) { return p.tick; }, o.range);
      var r = o.range || { startTick: s.a, stopTick: s.a + (s.b - s.a) * o.factor };
      return autoResult(pts.map(function (p) { return { tick: round(s.a + (p.tick - s.a) * o.factor), value: p.value }; }), r);
    },
    limiter: function (pts, o) {
      var lo = o.min, hi = o.max;
      return autoResult(pts.map(function (p) { return { tick: p.tick, value: clamp(p.value, lo, hi) }; }), o.range);
    },
    random: function (pts, o) {
      var rng = makeRng(o.seed), lo = Math.min(o.min, o.max), hi = Math.max(o.min, o.max);
      return autoResult(pts.map(function (p) { return { tick: p.tick, value: clampVal(lo + rng() * (hi - lo), o) }; }), o.range);
    },
    humanize: function (pts, o) {
      var rng = makeRng(o.seed), amt = o.amount || 0;
      return autoResult(pts.map(function (p) { return { tick: p.tick, value: clampVal(p.value + jitter(rng, amt), o) }; }), o.range);
    },
    smooth: function (pts, o) { var amt = o.amount == null ? 0.5 : o.amount; return autoResult(pts.map(function (p, i) { var prev = pts[i - 1] ? pts[i - 1].value : p.value, next = pts[i + 1] ? pts[i + 1].value : p.value; return { tick: p.tick, value: clampVal(p.value + ((prev + p.value + next) / 3 - p.value) * amt, o) }; }), o.range); },
    thinPoints: function (pts, o) { var every = Math.max(2, o.keep || 2); return autoResult(pts.filter(function (p, i) { return i % every === 0 || i === pts.length - 1; }), o.range); },
    quantizeTime: function (pts, o) { var g = o.grid || 1; return autoResult(pts.map(function (p) { return { tick: round(p.tick / g) * g, value: p.value }; }), o.range); },
    quantizeValue: function (pts, o) { var b = autoBounds(pts, o), steps = Math.max(2, o.steps || 4), span = (b.hi - b.lo) || 1; return autoResult(pts.map(function (p) { var f = (p.value - b.lo) / span, q = Math.round(f * (steps - 1)) / (steps - 1); return { tick: p.tick, value: b.lo + q * span }; }), o.range); },
    sampleHold: function (pts, o) {
      var rng = makeRng(o.seed), segs = Math.max(1, o.segments || 4), lo = Math.min(o.min, o.max), hi = Math.max(o.min, o.max);
      var s = spanOf(pts, function (p) { return p.tick; }, function (p) { return p.tick; }, o.range), span = s.b - s.a;
      var out = [];
      for (var k = 0; k < segs; k++) { var v = clampVal(lo + rng() * (hi - lo), o), t0 = Math.round(s.a + span * (k / segs)), t1 = Math.round(s.a + span * ((k + 1) / segs) - 1); out.push({ tick: t0, value: v }); if (t1 > t0) out.push({ tick: t1, value: v }); }
      return autoResult(out, o.range);
    },
    shape: function (pts, o) {
      var s = spanOf(pts, function (p) { return p.tick; }, function (p) { return p.tick; }, o.range);
      var cyc = o.cycles || 1, wave = o.wave || 'sine', from = o.from, to = o.to;
      function w(ph) { ph = ph - Math.floor(ph); if (wave === 'sine') return 0.5 - 0.5 * Math.cos(ph * 2 * Math.PI); if (wave === 'triangle') return ph < 0.5 ? ph * 2 : 2 - ph * 2; if (wave === 'square') return ph < 0.5 ? 1 : 0; return ph; }
      var per = Math.max(6, Math.min(32, Math.floor(600 / Math.max(1, cyc)))), n = Math.min(200, Math.max(2, Math.round(per * cyc)));
      var out = [];
      for (var i = 0; i <= n; i++) { var f = i / n; out.push({ tick: Math.round(s.a + f * (s.b - s.a)), value: clampVal(from + (to - from) * w(f * cyc), o) }); }
      return autoResult(out, o.range);
    }
  };


  // =====================================================================================
  //  TRANSFORM REGISTRY  (pure data; the UI renders from this, main.js dispatches)
  // =====================================================================================
  // param types the UI knows: vel 1..127 | semi semitones | int | noteval (a note length,
  // value = beats) | pct percent | choice. main.js resolves noteval->ticks (beats * PPQ) and
  // pct->value before calling the op. Note ops get {rowid,pitch,start,length,velocity}; auto
  // ops get breakpoints, with value params already converted from percent of the lane range.

  var NOTEVALS = [
    { label: '1/1', beats: 4 }, { label: '1/2', beats: 2 }, { label: '1/4', beats: 1 },
    { label: '1/8', beats: 0.5 }, { label: '1/16', beats: 0.25 }, { label: '1/32', beats: 0.125 },
    { label: '1/4T', beats: 2 / 3 }, { label: '1/8T', beats: 1 / 3 }, { label: '1/8.', beats: 0.75 }
  ];

  // Note transforms, in the order of Logic's MIDI Transform menu.
  var NOTE_NAMES = [{ label: 'C', value: 0 }, { label: 'C#', value: 1 }, { label: 'D', value: 2 }, { label: 'D#', value: 3 }, { label: 'E', value: 4 }, { label: 'F', value: 5 }, { label: 'F#', value: 6 }, { label: 'G', value: 7 }, { label: 'G#', value: 8 }, { label: 'A', value: 9 }, { label: 'A#', value: 10 }, { label: 'B', value: 11 }];
  var SCALE_OPTS = [{ label: 'Major', value: 'major' }, { label: 'Minor', value: 'minor' }, { label: 'Harm min', value: 'harmonic_minor' }, { label: 'Dorian', value: 'dorian' }, { label: 'Mixolyd', value: 'mixolydian' }, { label: 'Lydian', value: 'lydian' }, { label: 'Phrygian', value: 'phrygian' }, { label: 'Pentatonic', value: 'pentatonic' }, { label: 'Min pent', value: 'minor_pentatonic' }, { label: 'Blues', value: 'blues' }, { label: 'Whole', value: 'whole_tone' }, { label: 'Chromatic', value: 'chromatic' }];
  var INTERVAL_OPTS = [{ label: 'Oct up', value: 12 }, { label: '5th up', value: 7 }, { label: '4th up', value: 5 }, { label: 'Maj3 up', value: 4 }, { label: 'Min3 up', value: 3 }, { label: 'Min3 dn', value: -3 }, { label: 'Maj3 dn', value: -4 }, { label: '5th dn', value: -7 }, { label: 'Oct dn', value: -12 }];
  var WAVE_OPTS = [{ label: 'Sine', value: 'sine' }, { label: 'Triangle', value: 'triangle' }, { label: 'Square', value: 'square' }, { label: 'Saw', value: 'saw' }];
  var DIR_OPTS = [{ label: 'Later', value: 'later' }, { label: 'Earlier', value: 'earlier' }];

  var NOTE_TRANSFORMS = [
    // Pitch & Harmony
    { id: 'transpose', label: 'Transposition', cat: 'Pitch & Harmony', params: [{ key: 'semitones', type: 'semi', label: 'Semitones', def: 12 }], run: function (n, p) { return NoteOps.transpose(n, p); } },
    { id: 'randomPitch', label: 'Random Pitch', cat: 'Pitch & Harmony', params: [{ key: 'range', type: 'int', label: 'Range', def: 2, min: 0, max: 48 }, { key: 'seed', type: 'int', label: 'Seed 0=rnd', def: 0, min: 0, max: 99999 }], run: function (n, p) { return NoteOps.randomPitch(n, p); } },
    { id: 'reversePitch', label: 'Reverse Pitch', cat: 'Pitch & Harmony', params: [], run: function (n) { return NoteOps.reversePitch(n, {}); } },
    { id: 'melodicInversion', label: 'Melodic Inversion', cat: 'Pitch & Harmony', params: [{ key: 'pivot', type: 'int', label: 'Pivot note', def: 60, min: 0, max: 127 }], run: function (n, p) { return NoteOps.melodicInversion(n, p); } },
    { id: 'snapToKey', label: 'Snap to Key', cat: 'Pitch & Harmony', params: [{ key: 'root', type: 'choice', int: true, label: 'Root', def: 0, options: NOTE_NAMES }, { key: 'scale', type: 'choice', label: 'Scale', def: 'major', options: SCALE_OPTS }], run: function (n, p) { return NoteOps.snapToKey(n, p); } },
    { id: 'foldToRange', label: 'Fold to Range', cat: 'Pitch & Harmony', params: [{ key: 'low', type: 'int', label: 'Low note', def: 48, min: 0, max: 127 }, { key: 'high', type: 'int', label: 'High note', def: 72, min: 0, max: 127 }], run: function (n, p) { return NoteOps.foldToRange(n, p); } },
    { id: 'harmonize', label: 'Harmonize', cat: 'Pitch & Harmony', params: [{ key: 'interval', type: 'choice', int: true, label: 'Add', def: 7, options: INTERVAL_OPTS }], run: function (n, p) { return NoteOps.harmonize(n, p); } },

    // Dynamics
    { id: 'fixedVelocity', label: 'Fixed Velocity', cat: 'Dynamics', params: [{ key: 'value', type: 'vel', label: 'Velocity', def: 100 }], run: function (n, p) { return NoteOps.fixedVelocity(n, p); } },
    { id: 'randomVelocity', label: 'Random Velocity', cat: 'Dynamics', params: [{ key: 'min', type: 'vel', label: 'Min', def: 60 }, { key: 'max', type: 'vel', label: 'Max', def: 110 }, { key: 'seed', type: 'int', label: 'Seed 0=rnd', def: 0, min: 0, max: 99999 }], run: function (n, p) { return NoteOps.randomVelocity(n, p); } },
    { id: 'crescendo', label: 'Crescendo', cat: 'Dynamics', params: [{ key: 'from', type: 'vel', label: 'From', def: 30 }, { key: 'to', type: 'vel', label: 'To', def: 120 }], run: function (n, p) { return NoteOps.crescendo(n, p); } },
    { id: 'exponentialVelocity', label: 'Exponential Velocity', cat: 'Dynamics', params: [{ key: 'from', type: 'vel', label: 'From', def: 30 }, { key: 'to', type: 'vel', label: 'To', def: 120 }, { key: 'curve', type: 'pct', label: 'Curve', def: 60, min: -100, max: 100 }], run: function (n, p) { return NoteOps.exponentialVelocity(n, { from: p.from, to: p.to, curve: p.curve / 100 }); } },
    { id: 'velocityLimiter', label: 'Velocity Limiter', cat: 'Dynamics', params: [{ key: 'min', type: 'vel', label: 'Min', def: 20 }, { key: 'max', type: 'vel', label: 'Max', def: 110 }], run: function (n, p) { return NoteOps.velocityLimiter(n, p); } },
    { id: 'compressVelocity', label: 'Compress / Expand', cat: 'Dynamics', params: [{ key: 'center', type: 'vel', label: 'Centre', def: 64 }, { key: 'ratio', type: 'pct', label: 'Ratio', def: 50, min: 0, max: 300 }], run: function (n, p) { return NoteOps.compressVelocity(n, { center: p.center, ratio: p.ratio / 100 }); } },
    { id: 'accent', label: 'Accent Pattern', cat: 'Dynamics', params: [{ key: 'every', type: 'int', label: 'Every', def: 2, min: 1, max: 16 }, { key: 'amount', type: 'int', label: 'By', def: 24, min: -127, max: 127 }], run: function (n, p) { return NoteOps.accent(n, p); } },
    { id: 'velocityFromPitch', label: 'Velocity from Pitch', cat: 'Dynamics', params: [{ key: 'min', type: 'vel', label: 'Low', def: 40 }, { key: 'max', type: 'vel', label: 'High', def: 110 }], run: function (n, p) { return NoteOps.velocityFromPitch(n, p); } },
    { id: 'velocityFromLength', label: 'Velocity from Length', cat: 'Dynamics', params: [{ key: 'min', type: 'vel', label: 'Short', def: 40 }, { key: 'max', type: 'vel', label: 'Long', def: 110 }], run: function (n, p) { return NoteOps.velocityFromLength(n, p); } },
    { id: 'smoothVelocity', label: 'Smooth Velocity', cat: 'Dynamics', params: [{ key: 'amount', type: 'pct', label: 'Amount', def: 60, min: 0, max: 100 }], run: function (n, p) { return NoteOps.smoothVelocity(n, { amount: p.amount / 100 }); } },

    // Timing & Rhythm
    { id: 'doubleSpeed', label: 'Double Speed', cat: 'Timing & Rhythm', params: [], run: function (n) { return NoteOps.scaleTime(n, { factor: 0.5 }); } },
    { id: 'halfSpeed', label: 'Half Speed', cat: 'Timing & Rhythm', params: [], run: function (n) { return NoteOps.scaleTime(n, { factor: 2 }); } },
    { id: 'swing', label: 'Swing', cat: 'Timing & Rhythm', params: [{ key: 'amount', type: 'pct', label: 'Amount', def: 60, min: 0, max: 100 }, { key: 'grid', type: 'noteval', label: 'Grid', def: 0.5 }], run: function (n, p) { return NoteOps.swing(n, { amount: p.amount, grid: p.grid }); } },
    { id: 'nudge', label: 'Nudge', cat: 'Timing & Rhythm', params: [{ key: 'amount', type: 'noteval', label: 'By', def: 0.0625 }, { key: 'dir', type: 'choice', label: 'Dir', def: 'later', options: DIR_OPTS }], run: function (n, p) { return NoteOps.nudge(n, { ticks: (p.dir === 'earlier' ? -1 : 1) * p.amount }); } },
    { id: 'quantizePosition', label: 'Quantize Position', cat: 'Timing & Rhythm', params: [{ key: 'grid', type: 'noteval', label: 'Grid', def: 0.25 }, { key: 'strength', type: 'pct', label: 'Strength', def: 100, min: 0, max: 100 }], run: function (n, p) { return NoteOps.quantizePosition(n, { grid: p.grid, strength: p.strength / 100 }); } },
    { id: 'humanize', label: 'Humanize', cat: 'Timing & Rhythm', params: [{ key: 'time', type: 'noteval', label: 'Timing +/-', def: 0.0625 }, { key: 'velocity', type: 'int', label: 'Vel +/-', def: 10, min: 0, max: 63 }, { key: 'seed', type: 'int', label: 'Seed 0=rnd', def: 0, min: 0, max: 99999 }], run: function (n, p) { return NoteOps.humanize(n, p); } },

    // Length
    { id: 'legato', label: 'Legato', cat: 'Length', params: [], run: function (n) { return NoteOps.legato(n, {}); } },
    { id: 'staccato', label: 'Staccato', cat: 'Length', params: [{ key: 'fraction', type: 'pct', label: 'Length', def: 50, min: 5, max: 100 }], run: function (n, p) { return NoteOps.staccato(n, { fraction: p.fraction / 100 }); } },
    { id: 'fixedLength', label: 'Fixed Note Length', cat: 'Length', params: [{ key: 'length', type: 'noteval', label: 'Length', def: 0.25 }], run: function (n, p) { return NoteOps.fixedLength(n, p); } },
    { id: 'maxLength', label: 'Maximum Note Length', cat: 'Length', params: [{ key: 'length', type: 'noteval', label: 'Length', def: 1 }], run: function (n, p) { return NoteOps.maxLength(n, p); } },
    { id: 'minLength', label: 'Minimum Note Length', cat: 'Length', params: [{ key: 'length', type: 'noteval', label: 'Length', def: 0.25 }], run: function (n, p) { return NoteOps.minLength(n, p); } },
    { id: 'quantizeLength', label: 'Quantize Note Length', cat: 'Length', params: [{ key: 'grid', type: 'noteval', label: 'To', def: 0.25 }], run: function (n, p) { return NoteOps.quantizeLength(n, p); } },

    // Structural
    { id: 'reversePosition', label: 'Reverse Position', cat: 'Structural', params: [], run: function (n) { return NoteOps.reversePosition(n, {}); } },
    { id: 'randomize', label: 'Random Pitch, Vel, Length', cat: 'Structural', params: [{ key: 'pitch', type: 'int', label: 'Pitch +/-', def: 2, min: 0, max: 24 }, { key: 'velocity', type: 'int', label: 'Vel +/-', def: 15, min: 0, max: 63 }, { key: 'length', type: 'noteval', label: 'Len +/-', def: 0.125 }, { key: 'seed', type: 'int', label: 'Seed 0=rnd', def: 0, min: 0, max: 99999 }], run: function (n, p) { return NoteOps.randomize(n, p); } },
    { id: 'strum', label: 'Strum', cat: 'Structural', params: [{ key: 'spread', type: 'noteval', label: 'Spread', def: 0.125 }], run: function (n, p) { return NoteOps.strum(n, { spread: p.spread }); } },
    { id: 'thin', label: 'Thin', cat: 'Structural', params: [{ key: 'keep', type: 'int', label: 'Keep 1 of', def: 2, min: 2, max: 16 }], run: function (n, p) { return NoteOps.thin(n, p); } },
    { id: 'echo', label: 'Echo', cat: 'Structural', params: [{ key: 'times', type: 'int', label: 'Repeats', def: 3, min: 1, max: 16 }, { key: 'delay', type: 'noteval', label: 'Delay', def: 0.25 }, { key: 'falloff', type: 'pct', label: 'Falloff', def: 70, min: 0, max: 100 }], run: function (n, p) { return NoteOps.echo(n, { times: p.times, delay: p.delay, falloff: p.falloff / 100 }); } }
  ];

  // Automation transforms. Value params are percent of the selected lane's own range, so they
  // need no unit knowledge; main.js turns percent into native values via the breakpoints' bounds.
  var AUTO_TRANSFORMS = [
    // Level & Shape
    { id: 'autoRamp', gen: true, label: 'Ramp', cat: 'Level & Shape', pct: true, params: [{ key: 'from', type: 'pct', label: 'From %', def: 0, min: 0, max: 100 }, { key: 'to', type: 'pct', label: 'To %', def: 100, min: 0, max: 100 }], run: function (b, p) { return AutoOps.ramp(b, p); } },
    { id: 'autoFixed', gen: true, label: 'Fixed Value', cat: 'Level & Shape', pct: true, params: [{ key: 'value', type: 'pct', label: 'Value %', def: 50, min: 0, max: 100 }], run: function (b, p) { return AutoOps.fixed(b, p); } },
    { id: 'autoOffset', label: 'Offset', cat: 'Level & Shape', pct: true, params: [{ key: 'delta', type: 'pct', label: 'By %', def: 10, min: -100, max: 100 }], run: function (b, p) { return AutoOps.offset(b, p); } },
    { id: 'autoScale', label: 'Scale Value', cat: 'Level & Shape', params: [{ key: 'factor', type: 'pct', label: 'Scale %', def: 50, min: 0, max: 400 }], run: function (b, p) { return AutoOps.scaleValue(b, { factor: p.factor / 100 }); } },
    { id: 'autoShape', gen: true, label: 'Shape (LFO)', cat: 'Level & Shape', pct: true, params: [{ key: 'wave', type: 'choice', label: 'Wave', def: 'sine', options: WAVE_OPTS }, { key: 'cycles', type: 'int', label: 'Cycles', def: 2, min: 1, max: 64 }, { key: 'from', type: 'pct', label: 'From %', def: 0, min: 0, max: 100 }, { key: 'to', type: 'pct', label: 'To %', def: 100, min: 0, max: 100 }], run: function (b, p) { return AutoOps.shape(b, { from: p.from, to: p.to, wave: p.wave, cycles: p.cycles }); } },

    // Direction
    { id: 'autoReverseValue', label: 'Reverse Value', cat: 'Direction', params: [], run: function (b, p) { return AutoOps.reverseValue(b, p); } },
    { id: 'autoReverseTime', label: 'Reverse Position', cat: 'Direction', params: [], run: function (b, p) { return AutoOps.reverseTime(b, p); } },
    { id: 'autoDouble', label: 'Double Speed', cat: 'Direction', params: [], run: function (b) { return AutoOps.scaleTime(b, { factor: 0.5 }); } },
    { id: 'autoHalf', label: 'Half Speed', cat: 'Direction', params: [], run: function (b) { return AutoOps.scaleTime(b, { factor: 2 }); } },

    // Character
    { id: 'autoHumanize', label: 'Humanize', cat: 'Character', pct: true, params: [{ key: 'amount', type: 'pct', label: 'Amount %', def: 10, min: 0, max: 100 }, { key: 'seed', type: 'int', label: 'Seed 0=rnd', def: 0, min: 0, max: 99999 }], run: function (b, p) { return AutoOps.humanize(b, p); } },
    { id: 'autoRandom', gen: true, label: 'Randomise', cat: 'Character', pct: true, params: [{ key: 'min', type: 'pct', label: 'Min %', def: 0, min: 0, max: 100 }, { key: 'max', type: 'pct', label: 'Max %', def: 100, min: 0, max: 100 }, { key: 'seed', type: 'int', label: 'Seed 0=rnd', def: 0, min: 0, max: 99999 }], run: function (b, p) { return AutoOps.random(b, p); } },
    { id: 'autoSampleHold', gen: true, label: 'Sample & Hold', cat: 'Character', pct: true, params: [{ key: 'segments', type: 'int', label: 'Steps', def: 8, min: 1, max: 64 }, { key: 'min', type: 'pct', label: 'Min %', def: 0, min: 0, max: 100 }, { key: 'max', type: 'pct', label: 'Max %', def: 100, min: 0, max: 100 }, { key: 'seed', type: 'int', label: 'Seed 0=rnd', def: 0, min: 0, max: 99999 }], run: function (b, p) { return AutoOps.sampleHold(b, p); } },
    { id: 'autoSmooth', label: 'Smooth', cat: 'Character', params: [{ key: 'amount', type: 'pct', label: 'Amount', def: 50, min: 0, max: 100 }], run: function (b, p) { return AutoOps.smooth(b, { amount: p.amount / 100 }); } },

    // Cleanup
    { id: 'autoThin', label: 'Thin', cat: 'Cleanup', params: [{ key: 'keep', type: 'int', label: 'Keep 1 of', def: 2, min: 2, max: 16 }], run: function (b, p) { return AutoOps.thinPoints(b, p); } },
    { id: 'autoQuantizeValue', label: 'Quantize Value', cat: 'Cleanup', params: [{ key: 'steps', type: 'int', label: 'Steps', def: 4, min: 2, max: 32 }], run: function (b, p) { return AutoOps.quantizeValue(b, p); } },
    { id: 'autoQuantizeTime', label: 'Quantize Time', cat: 'Cleanup', params: [{ key: 'grid', type: 'noteval', label: 'Grid', def: 0.25 }], run: function (b, p) { return AutoOps.quantizeTime(b, p); } },
    { id: 'autoLimiter', label: 'Limiter', cat: 'Cleanup', pct: true, params: [{ key: 'min', type: 'pct', label: 'Min %', def: 0, min: 0, max: 100 }, { key: 'max', type: 'pct', label: 'Max %', def: 100, min: 0, max: 100 }], run: function (b, p) { return AutoOps.limiter(b, p); } }
  ];


  // Fold a chain of note transforms over abstract notes in memory, so a whole chain writes once
  // (one undo). Returns { rewrote, notes } where notes keeps each original rowid with its final
  // pitch/start/length/velocity. steps: [{ run(notes, params), params }].
  function foldNotes(notes, steps) {
    var cur = notes.map(function (n) { return { rowid: n.rowid, pitch: n.pitch, start: n.start, length: n.length, velocity: n.velocity }; });
    var rewrote = false, tmp = -1;
    for (var i = 0; i < steps.length; i++) {
      var res = steps[i].run(cur, steps[i].params);
      if (res.kind === 'velocity') {
        var m = {}; res.changes.forEach(function (c) { m[c.rowid] = c.velocity; });
        cur = cur.map(function (n) { return { rowid: n.rowid, pitch: n.pitch, start: n.start, length: n.length, velocity: m[n.rowid] != null ? m[n.rowid] : n.velocity }; });
      } else {
        rewrote = true;
        cur = res.add.map(function (a) { return { rowid: tmp--, pitch: a.pitch, start: a.start, length: a.length, velocity: a.velocity }; });
      }
    }
    return { rewrote: rewrote, notes: cur };
  }

  // Record a lane's moves as a reusable shape: time normalised 0..1 across the range, values kept.
  function captureShape(points, range) {
    var a = range.startTick, span = (range.stopTick - a) || 1;
    return { points: points.map(function (p) { return { t: (p.tick - a) / span, value: p.value }; }) };
  }
  function stampShape(shape, range) {
    var a = range.startTick, span = range.stopTick - a;
    return { points: shape.points.map(function (p) { return { tick: Math.round(a + p.t * span), value: p.value }; }), range: { startTick: a, stopTick: range.stopTick } };
  }

  var api = {
    TICKS_PER_BEAT: TICKS_PER_BEAT,
    clamp: clamp, vClamp: vClamp, pClamp: pClamp, makeRng: makeRng, shape: shape, fraction: fraction, spanOf: spanOf,
    NoteOps: NoteOps, AutoOps: AutoOps, foldNotes: foldNotes, captureShape: captureShape, stampShape: stampShape,
    NOTEVALS: NOTEVALS, NOTE_TRANSFORMS: NOTE_TRANSFORMS, AUTO_TRANSFORMS: AUTO_TRANSFORMS
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (typeof globalThis !== 'undefined') globalThis.Automatey = api;
})();
