import test from 'node:test';
import assert from 'node:assert/strict';
import '../logic.js';
const A = globalThis.Automatey;
const { NoteOps, AutoOps } = A;

// A little clip of notes: four quarter notes rising, clip-relative ticks, 960 PPQ.
const Q = 960;
function notes() {
  return [
    { rowid: 1, pitch: 60, start: 0, length: Q, velocity: 100 },
    { rowid: 2, pitch: 62, start: Q, length: Q, velocity: 80 },
    { rowid: 3, pitch: 64, start: 2 * Q, length: Q, velocity: 60 },
    { rowid: 4, pitch: 67, start: 3 * Q, length: Q, velocity: 40 }
  ];
}
const byRow = (r) => { const m = {}; r.changes.forEach((c) => (m[c.rowid] = c.velocity)); return m; };

test('fixed velocity sets every note and clamps to 1..127', () => {
  const r = NoteOps.fixedVelocity(notes(), { value: 200 });
  assert.equal(r.kind, 'velocity');
  assert.deepEqual(byRow(r), { 1: 127, 2: 127, 3: 127, 4: 127 });
  assert.equal(NoteOps.fixedVelocity(notes(), { value: 0 }).changes[0].velocity, 1);
});

test('crescendo ramps first-to-last across the span by start tick', () => {
  const r = NoteOps.crescendo(notes(), { from: 20, to: 120 });
  const v = byRow(r);
  assert.equal(v[1], 20);           // first note
  assert.equal(v[4], 120);          // last note
  assert.ok(v[2] > v[1] && v[3] > v[2] && v[4] > v[3], 'monotonic rise');
});

test('velocity limiter clamps into a band, leaving in-range notes alone', () => {
  const v = byRow(NoteOps.velocityLimiter(notes(), { min: 50, max: 90 }));
  assert.deepEqual(v, { 1: 90, 2: 80, 3: 60, 4: 50 });
});

test('transpose shifts pitch and clamps at 127', () => {
  const r = NoteOps.transpose(notes(), { semitones: 12 });
  assert.equal(r.kind, 'rewrite');
  assert.deepEqual(r.remove, [1, 2, 3, 4]);
  assert.deepEqual(r.add.map((n) => n.pitch), [72, 74, 76, 79]);
  assert.equal(NoteOps.transpose([{ rowid: 9, pitch: 120, start: 0, length: Q, velocity: 100 }], { semitones: 24 }).add[0].pitch, 127);
});

test('reverse pitch mirrors around the selection min/max', () => {
  // range 60..67, so 60<->67, 62<->65, 64<->63, 67<->60
  assert.deepEqual(NoteOps.reversePitch(notes()).add.map((n) => n.pitch), [67, 65, 63, 60]);
});

test('reverse position mirrors note times within the span, keeping lengths', () => {
  const add = NoteOps.reversePosition(notes()).add;
  assert.deepEqual(add.map((n) => n.start), [3 * Q, 2 * Q, Q, 0]);
  assert.deepEqual(add.map((n) => n.length), [Q, Q, Q, Q]);
});

test('double speed halves positions and lengths from the span start', () => {
  const add = NoteOps.scaleTime(notes(), { factor: 0.5 }).add;
  assert.deepEqual(add.map((n) => n.start), [0, Q / 2, Q, 1.5 * Q]);
  assert.deepEqual(add.map((n) => n.length), [Q / 2, Q / 2, Q / 2, Q / 2]);
});

test('half speed doubles positions and lengths', () => {
  const add = NoteOps.scaleTime(notes(), { factor: 2 }).add;
  assert.deepEqual(add.map((n) => n.start), [0, 2 * Q, 4 * Q, 6 * Q]);
});

test('fixed / max / min / quantize length', () => {
  assert.deepEqual(NoteOps.fixedLength(notes(), { length: 480 }).add.map((n) => n.length), [480, 480, 480, 480]);
  const mixed = [{ rowid: 1, pitch: 60, start: 0, length: 300, velocity: 90 }, { rowid: 2, pitch: 60, start: Q, length: 1500, velocity: 90 }];
  assert.deepEqual(NoteOps.maxLength(mixed, { length: 960 }).add.map((n) => n.length), [300, 960]);
  assert.deepEqual(NoteOps.minLength(mixed, { length: 960 }).add.map((n) => n.length), [960, 1500]);
  assert.deepEqual(NoteOps.quantizeLength([{ rowid: 1, pitch: 60, start: 0, length: 1000, velocity: 90 }], { grid: Q }).add[0].length, Q);
});

test('quantize position snaps to the grid at full strength, partially at half', () => {
  const off = [{ rowid: 1, pitch: 60, start: 1040, length: Q, velocity: 90 }]; // 80 ticks past beat 1
  assert.equal(NoteOps.quantizePosition(off, { grid: Q, strength: 1 }).add[0].start, Q);
  assert.equal(NoteOps.quantizePosition(off, { grid: Q, strength: 0.5 }).add[0].start, 1000);
});

test('randomize is deterministic for a seed and varies by seed', () => {
  const a = NoteOps.randomize(notes(), { pitch: 2, velocity: 10, length: 0, seed: 7 }).add.map((n) => n.pitch);
  const b = NoteOps.randomize(notes(), { pitch: 2, velocity: 10, length: 0, seed: 7 }).add.map((n) => n.pitch);
  const c = NoteOps.randomize(notes(), { pitch: 2, velocity: 10, length: 0, seed: 8 }).add.map((n) => n.pitch);
  assert.deepEqual(a, b, 'same seed, same result');
  assert.notDeepEqual(a, c, 'different seed, different result');
  a.forEach((p, i) => assert.ok(Math.abs(p - notes()[i].pitch) <= 2, 'within range'));
});

test('humanize jitters timing and velocity but never moves before 0 or out of 1..127', () => {
  const r = NoteOps.humanize([{ rowid: 1, pitch: 60, start: 0, length: Q, velocity: 2 }], { time: 50, velocity: 50, seed: 3 });
  assert.ok(r.add[0].start >= 0 && r.add[0].velocity >= 1 && r.add[0].velocity <= 127);
});

// ---- automation ----
function bps() { return [{ tick: 0, value: -12 }, { tick: Q, value: -6 }, { tick: 2 * Q, value: 0 }]; }

test('automation ramp replaces values across the range and reports the range', () => {
  const r = AutoOps.ramp(bps(), { from: 0, to: 6, range: { startTick: 0, stopTick: 2 * Q } });
  assert.deepEqual(r.points.map((p) => p.value), [0, 3, 6]);
  assert.deepEqual(r.range, { startTick: 0, stopTick: 2 * Q });
});

test('automation offset shifts every value and can clamp to control bounds', () => {
  assert.deepEqual(AutoOps.offset(bps(), { delta: 3 }).points.map((p) => p.value), [-9, -3, 3]);
  assert.deepEqual(AutoOps.offset(bps(), { delta: 12, lo: -24, hi: 0 }).points.map((p) => p.value), [0, 0, 0]);
});

test('automation reverse time mirrors ticks, reverse value flips around the span', () => {
  assert.deepEqual(AutoOps.reverseTime(bps(), {}).points.map((p) => p.tick), [0, Q, 2 * Q]);
  assert.deepEqual(AutoOps.reverseTime(bps(), {}).points.map((p) => p.value), [0, -6, -12]);
  assert.deepEqual(AutoOps.reverseValue(bps(), {}).points.map((p) => p.value), [0, -6, -12]);
});

test('automation points come back sorted by tick', () => {
  const r = AutoOps.reverseTime([{ tick: 0, value: 1 }, { tick: 100, value: 2 }], {});
  assert.ok(r.points[0].tick <= r.points[1].tick);
});

test('foldNotes chains transforms in memory, keeping rowids, one final write', () => {
  const Q = 960;
  const ns = [
    { rowid: 1, pitch: 60, start: 0, length: Q, velocity: 100 },
    { rowid: 2, pitch: 62, start: Q, length: Q, velocity: 40 }
  ];
  // chain: transpose +12, then fixed velocity 80
  const steps = [
    { run: (n) => NoteOps.transpose(n, { semitones: 12 }), params: {} },
    { run: (n) => NoteOps.fixedVelocity(n, { value: 80 }), params: {} }
  ];
  const out = A.foldNotes(ns, steps);
  assert.equal(out.rewrote, true, 'a pitch change marks a rewrite');
  assert.equal(out.notes.length, 2);
  assert.deepEqual(out.notes.map((n) => n.pitch), [72, 74]);
  assert.deepEqual(out.notes.map((n) => n.velocity), [80, 80], 'later velocity step applied after transpose');
});

test('foldNotes with only velocity steps does not flag a rewrite', () => {
  const ns = [{ rowid: 1, pitch: 60, start: 0, length: 960, velocity: 50 }];
  const out = A.foldNotes(ns, [{ run: (n) => NoteOps.fixedVelocity(n, { value: 90 }), params: {} }]);
  assert.equal(out.rewrote, false);
  assert.equal(out.notes[0].velocity, 90);
});


test('snapToKey maps pitches into the chosen scale', () => {
  const ns = [{ rowid: 1, pitch: 61, start: 0, length: 960, velocity: 90 }, { rowid: 2, pitch: 66, start: 0, length: 960, velocity: 90 }];
  // C major: 61 (C#) -> 60 or 62; 66 (F#) -> 65 or 67. Nearest.
  const out = NoteOps.snapToKey(ns, { root: 0, scale: 'major' });
  out.add.forEach((n) => assert.ok([0,2,4,5,7,9,11].includes(((n.pitch % 12) + 12) % 12), 'pitch is in C major'));
});

test('harmonize adds a note per original, thin removes some, echo multiplies', () => {
  const ns = [{ rowid: 1, pitch: 60, start: 0, length: 480, velocity: 90 }, { rowid: 2, pitch: 64, start: 480, length: 480, velocity: 90 }, { rowid: 3, pitch: 67, start: 960, length: 480, velocity: 90 }];
  assert.equal(NoteOps.harmonize(ns, { interval: 7 }).add.length, 6, 'one harmony per note');
  assert.equal(NoteOps.thin(ns, { keep: 2 }).add.length, 2, 'keeps every 2nd');
  assert.equal(NoteOps.echo([ns[0]], { times: 3, delay: 240, falloff: 0.5 }).add.length, 4, 'original + 3 echoes');
});

test('shape draws a dense curve spanning from..to; smooth keeps the points', () => {
  const pts = [{ tick: 0, value: 0 }, { tick: 480, value: 1 }, { tick: 960, value: 0 }];
  const sh = AutoOps.shape(pts, { from: 0, to: 10, wave: 'sine', cycles: 1, range: { startTick: 0, stopTick: 960 } });
  assert.ok(sh.points.length > 10, 'shape lays down many points for a smooth curve');
  assert.equal(Math.min(...sh.points.map((p) => p.value)), 0);
  assert.equal(Math.max(...sh.points.map((p) => p.value)), 10);
  const sm = AutoOps.smooth(pts, { amount: 1 });
  assert.equal(sm.points.length, 3, 'smooth keeps the existing points');
});

test('capture then stamp replays values and remaps time to a new range', () => {
  const cap = A.captureShape([{ tick: 100, value: -6 }, { tick: 600, value: 0 }], { startTick: 100, stopTick: 600 });
  assert.deepEqual(cap.points, [{ t: 0, value: -6 }, { t: 1, value: 0 }]);
  const out = A.stampShape(cap, { startTick: 0, stopTick: 1000 });
  assert.deepEqual(out.points, [{ tick: 0, value: -6 }, { tick: 1000, value: 0 }]);
});
