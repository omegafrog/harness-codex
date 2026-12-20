import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { updateReviewAttempt } from '../.harness/src/workflow/review-attempts.mjs';
import { planSubmissionGate } from '../.harness/src/workflow/plan-submission-gate.mjs';

const input = { skill: 'to-ticket' };
const failed = { status: 'failed', code: 'EXECUTION_ERROR' };
const revision = { status: 'action_required', code: 'PLAN_REVISION_REQUIRED' };
const gate = (root, raw, extra = {}) => planSubmissionGate({ root, planSetId: 'set', input: extra.input || input, raw });
async function exhaust(root) {
  for (let i = 0; i < 3; i++) {
    const a = await updateReviewAttempt({ root, scope: 'plan-set', action: 'begin', inputs: { p: 'x' } });
    await updateReviewAttempt({ root, scope: 'plan-set', action: 'abort', attemptId: a.attempt_id, reason: 'review did not pass' });
  }
}
async function withRoot(fn) { const root = await mkdtemp(join(tmpdir(), 'plan-gate-')); try { await fn(root); } finally { await rm(root, { recursive: true, force: true }); } }

test('no history: failed and PLAN_REVISION_REQUIRED are rejected', () => withRoot(async (root) => {
  assert.equal((await gate(root, failed)).rejection.errors[0].code, 'PLAN_REVIEW_STILL_AVAILABLE');
  assert.ok((await gate(root, revision)).rejection);
}));
test('budget left after an aborted round is rejected', () => withRoot(async (root) => {
  const a = await updateReviewAttempt({ root, scope: 'plan-set', action: 'begin', inputs: { p: 'x' } });
  await updateReviewAttempt({ root, scope: 'plan-set', action: 'abort', attemptId: a.attempt_id, reason: 'review did not pass' });
  assert.ok((await gate(root, failed)).rejection);
}));
test('exhausted budget needing resolution is allowed; after resolve it is rejected', () => withRoot(async (root) => {
  await exhaust(root);
  assert.equal((await gate(root, revision)).rejection, null);
  await updateReviewAttempt({ root, scope: 'plan-set', action: 'resolve', reason: 'user allowed more review' });
  assert.ok((await gate(root, revision)).rejection);
}));
test('completed, questions, other codes and other skills pass', () => withRoot(async (root) => {
  assert.equal((await gate(root, { status: 'completed' })).rejection, null);
  assert.equal((await gate(root, { ...revision, questions: [{ id: 'q' }] })).rejection, null);
  assert.equal((await gate(root, { status: 'action_required', code: 'USER_DECISION_REQUIRED' })).rejection, null);
  assert.equal((await gate(root, { status: 'action_required', code: 'SPEC_REVISION_REQUIRED' })).rejection, null);
  assert.equal((await gate(root, { status: 'blocked', code: 'DEPENDENCY' })).rejection, null);
  assert.equal((await gate(root, failed, { input: { skill: 'interface' } })).rejection, null);
}));
