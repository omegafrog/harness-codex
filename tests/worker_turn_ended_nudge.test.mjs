import test from 'node:test';
import assert from 'node:assert/strict';
import { MAX_TURN_ENDED_NUDGES, nextTurnEndedNudge, turnEndedFeedback, turnEndedNudgeText } from '../.harness/src/workflow/stage-worker-policy.mjs';

test('nudge counter stops after the allowed nudges', () => {
  assert.equal(nextTurnEndedNudge(undefined), 1);
  assert.equal(nextTurnEndedNudge(1), 2);
  assert.equal(nextTurnEndedNudge(MAX_TURN_ENDED_NUDGES), 0);
});

test('feedback texts quote a clipped last message and tell the truth', () => {
  const long = 'x'.repeat(900);
  const text = turnEndedNudgeText({ lastMessage: long, why: 'bad json' });
  assert.ok(text.includes('x'.repeat(600)) && !text.includes('x'.repeat(601)));
  assert.match(text, /receive_command/);
  assert.match(turnEndedFeedback('done for now'), /without submitting a result \(its last message: "done for now"\)/);
  assert.doesNotMatch(turnEndedFeedback(''), /API error/);
});
