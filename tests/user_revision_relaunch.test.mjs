// A relaunch of an interrupted user revision (retry after cancel, automatic relaunch after failure) keeps user_revision and its request.
import assert from 'node:assert/strict';
import test from 'node:test';
import { carriedRevisionFeedback } from '../.harness/src/workflow/revision-carry.mjs';

const STAGES = new Set(['tactical-design']);
const REQUEST = '저장소 경계를 다시 설계해줘';
const revisionInput = { context: { user_revision: true } };
const stored = async () => ({ feedback: REQUEST, inbound: REQUEST });
const carry = (extra) => carriedRevisionFeedback({ userRevision: false, interrupted: true, previousInput: revisionInput, stageId: 'tactical-design', revisionStages: STAGES, feedback: null, readPreviousFeedback: stored, ...extra });

test('retry after cancel carries the revision request from the cancelled execution', async () => {
  assert.equal(await carry({}), REQUEST);
});

test('automatic relaunch after a failed execution keeps carrying it, and an explicit feedback wins', async () => {
  assert.equal(await carry({ feedback: '이어서 다시' }), '이어서 다시');
});

test('a completed predecessor, a non-revision predecessor or an unguarded stage carries nothing', async () => {
  assert.equal(await carry({ interrupted: false }), null);
  assert.equal(await carry({ previousInput: { context: { previous_result_note: 'x' } } }), null);
  assert.equal(await carry({ stageId: 'discover' }), null);
  assert.equal(await carry({ userRevision: true }), null);
});

test('a missing or empty stored request carries nothing', async () => {
  assert.equal(await carry({ readPreviousFeedback: async () => { throw new Error('ENOENT'); } }), null);
  assert.equal(await carry({ readPreviousFeedback: async () => ({ feedback: ' ' }) }), null);
});
