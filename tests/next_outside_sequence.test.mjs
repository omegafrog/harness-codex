import test from 'node:test';
import assert from 'node:assert/strict';
import { followingStage } from '../.harness/src/workflow/following-stage.mjs';

const seq = ['discover', 'requirements', 'tactical-code'];
test('a stage outside the order never yields the first stage', () => {
  assert.equal(followingStage(seq, 'frontend-implementation'), null);
  assert.equal(followingStage(seq, 'frontend-visual-review'), null);
});
test('inside the order the next stage, and null after the last', () => {
  assert.equal(followingStage(seq, seq[0]), seq[1]);
  assert.equal(followingStage(seq, seq.at(-1)), null);
});
