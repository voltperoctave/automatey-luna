import test from 'node:test';
import assert from 'node:assert/strict';
import '../logic.js';

// The transform maths is covered in logic.test.js. This just confirms the registry loaded.
test('registry exposes the note and automation transforms', () => {
  const A = globalThis.Automatey;
  assert.ok(A.NOTE_TRANSFORMS.length >= 18, 'all Logic note transforms present');
  assert.ok(A.AUTO_TRANSFORMS.length >= 8, 'automation transforms present');
  assert.ok(A.NOTEVALS.length, 'note values present');
});
