import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NOTHING_DONE_FEEDBACK, briefFeedback, composeFeedbackChain } from '../.harness/src/workflow/feedback-chain.mjs';
import { reopenFeedback } from '../.harness/src/workflow/stage-reopen.mjs';
import { RERUN_FEEDBACK } from '../.harness/src/workflow/answer-text.mjs';
import { stageExecutionPaths } from '../.harness/src/workflow/session-output.mjs';

const root = mkdtempSync(join(tmpdir(), 'chain-'));
const store = (id, body) => { const p = stageExecutionPaths(root, id).files.feedback; mkdirSync(join(p, '..'), { recursive: true }); writeFileSync(p, JSON.stringify(body)); };

test('a chain blocked, failed, new attempt carries both earlier reasons and the union scope', async () => {
  store('s-1', { feedback: 'requirements judgment: INV-100 call wiring', inbound: 'requirements judgment: INV-100 call wiring', reopen_scope: { ids: ['INV-100'], reason: 'r' } });
  store('s-2', { feedback: 'rejected by the Harness gate: INV-100 must name a method', inbound: 'rejected by the Harness gate: INV-100 must name a method' });
  const entry = { execution_id: 's-2', status: 'failed', code: 'EXECUTION_ERROR', attempts: [{ execution_id: 's-1', status: 'blocked', code: 'DEPENDENCY_INCOMPLETE' }] };
  const out = await composeFeedbackChain({ root, entry, feedback: 'EX-46 summary', scope: { ids: ['EX-46'], reason: 'r' } });
  assert.match(out.feedback, /^EX-46 summary/);
  assert.match(out.feedback, /INV-100 call wiring/);
  assert.match(out.feedback, /INV-100 must name a method/);
  assert.deepEqual(out.scope.ids.sort(), ['EX-46', 'INV-100']);
});

test('a stage with its own record does not get an instruction again after it asked the user', async () => {
  store('d-1', { feedback: 'discuss again', inbound: 'discuss again' });
  store('d-2', { feedback: 'rejected by the gate', inbound: 'rejected by the gate' });
  const entry = { execution_id: 'd-2', status: 'failed', attempts: [{ execution_id: 'd-1', status: 'waiting', code: 'USER_DECISION_REQUIRED' }] };
  const kept = await composeFeedbackChain({ root, entry, feedback: 'x', scope: null, recorded: true });
  assert.match(kept.feedback, /rejected by the gate/);
  assert.doesNotMatch(kept.feedback, /discuss again/);
  assert.match((await composeFeedbackChain({ root, entry, feedback: 'x', scope: null })).feedback, /discuss again/);
});

test('a completed attempt resets the chain; duplicates are dropped; older text is trimmed with its path', async () => {
  const done = { execution_id: 's-1', status: 'completed', code: 'OK' };
  const entry = { execution_id: 's-2', status: 'failed', attempts: [done] };
  const reset = await composeFeedbackChain({ root, entry: { ...entry, attempts: [done, { execution_id: 's-3', status: 'blocked' }, done] , execution_id: 's-1', status: 'completed', code: 'OK' }, feedback: 'x', scope: null });
  assert.equal(reset.feedback, 'x');
  store('s-long', { feedback: 'L'.repeat(2000) });
  store('s-new', { feedback: 'new reason' });
  const out = await composeFeedbackChain({ root, feedback: 'x', scope: null, entry: { execution_id: 's-new', status: 'failed', attempts: [done, { execution_id: 's-long', status: 'failed' }, { execution_id: 's-dup', status: 'failed' }] } });
  assert.match(out.feedback, /new reason/);
  assert.match(out.feedback, /trimmed; full text in .*s-long\/feedback\.json/);
  assert.equal(out.scope, null);
});

test('what the user said is kept whole when the text around it is trimmed or its gap has ended', async () => {
  const gap = `${reopenFeedback({ ownerStage: 'requirements', blockedStage: 'tactical-design', blockedExecutionId: 't-1', gap: 'G'.repeat(4000), rerunOrder: ['requirements'] })}\n<user_words>\n비밀번호는 뺀다\n</user_words>`;
  store('u-gap', { feedback: gap, inbound: gap });
  const entry = { execution_id: 'u-gap', status: 'blocked', code: 'ENVIRONMENT_UNAVAILABLE' };
  const cut = (await composeFeedbackChain({ root, entry, feedback: 'x', scope: null })).feedback;
  assert.match(cut, /trimmed; full text in/);
  assert.match(cut, /<user_words>\n비밀번호는 뺀다\n<\/user_words>/);
  const ended = (await composeFeedbackChain({ root, entry, feedback: RERUN_FEEDBACK, scope: null })).feedback;
  assert.match(ended, /비밀번호는 뺀다/);
  assert.doesNotMatch(ended, /GGGG/);
});

test('a plain rerun drops the gap Harness reopened the stage for but keeps what the user wrote', async () => {
  const gap = reopenFeedback({ ownerStage: 'tactical-design', blockedStage: 'interface', blockedExecutionId: 'i-1', gap: 'AS-15 lacks a field', rerunOrder: ['tactical-design', 'interface'] });
  store('s-gap', { feedback: gap, inbound: gap, reopen_scope: { ids: ['AS-15'], reason: 'r' } });
  store('s-user', { feedback: 'show the source chunk', inbound: 'show the source chunk' });
  const entry = { execution_id: 's-gap', status: 'cancelled', code: 'CANCELLED', attempts: [{ execution_id: 's-user', status: 'cancelled', code: 'CANCELLED' }] };
  const rerun = await composeFeedbackChain({ root, entry, feedback: RERUN_FEEDBACK, scope: null });
  assert.match(rerun.feedback, /show the source chunk/);
  assert.doesNotMatch(rerun.feedback, /AS-15/);
  assert.equal(rerun.scope, null);
  store('s-rerun', { feedback: RERUN_FEEDBACK, inbound: RERUN_FEEDBACK });
  const later = await composeFeedbackChain({ root, entry: { execution_id: 's-rerun', status: 'blocked', code: 'ENVIRONMENT_UNAVAILABLE', attempts: [...entry.attempts, { execution_id: 's-gap', status: 'cancelled', code: 'CANCELLED' }] }, feedback: 'The user resolved the block', scope: null });
  assert.match(later.feedback, /show the source chunk/);
  assert.doesNotMatch(later.feedback, /AS-15|asked to run this stage again/, 'the rerun ended that gap, also for the attempts after it');
  assert.equal(later.scope, null);
  const revision = await composeFeedbackChain({ root, entry, feedback: 'rename the screen', scope: null });
  assert.match(revision.feedback, /AS-15 lacks a field/);
  assert.deepEqual(revision.scope.ids, ['AS-15']);
});

test('event storming is told why it runs and what the user said, and only where the rest is', async () => {
  store('t-1', { feedback: 'old', inbound: 'Upstream changed long ago' });
  store('t-2', { feedback: 'old', inbound: 'The previous attempt failed. <user_words>\n룰북은 그대로 둔다\n</user_words>' });
  const entry = { execution_id: 't-2', status: 'failed', attempts: [{ execution_id: 't-1', status: 'waiting', code: 'USER_DECISION_REQUIRED' }] };
  const out = await briefFeedback({ root, entry, inbound: 'Go on.', full: 'Go on. and much more', path: '/x/feedback-earlier.md' });
  assert.match(out, /^Go on\.\n\nThe user said before:[\s\S]*룰북은 그대로 둔다[\s\S]*\/x\/feedback-earlier\.md/);
  assert.doesNotMatch(out, /Upstream changed|previous attempt failed/);
  assert.equal(await briefFeedback({ root, entry: null, inbound: 'Go on.', full: 'Go on.', path: '/x' }), 'Go on.');
});

test('a retry of a failed user request gets the request itself, not only the text of the runner', async () => {
  store('r-1', { feedback: 'x', inbound: '이미 끝난 부탁', from_user: true });
  store('r-2', { feedback: 'x', inbound: '두 곳만 고치고 멈춰', from_user: true });
  store('r-3', { feedback: 'x', inbound: NOTHING_DONE_FEEDBACK });
  const entry = { execution_id: 'r-3', status: 'failed', attempts: [{ execution_id: 'r-1', status: 'waiting', code: 'USER_DECISION_REQUIRED' }, { execution_id: 'r-2', status: 'failed' }] };
  const out = await briefFeedback({ root, entry, inbound: NOTHING_DONE_FEEDBACK, full: 'more', path: '/x' });
  assert.match(out, /nothing beyond it[\s\S]*<user_words>\n두 곳만 고치고 멈춰\n<\/user_words>/);
  assert.equal(out.split('두 곳만').length, 2);
  assert.doesNotMatch(out, /이미 끝난 부탁|Do the whole stage now/);
  assert.doesNotMatch((await composeFeedbackChain({ root, entry, feedback: NOTHING_DONE_FEEDBACK, scope: null })).feedback, /Do the whole stage now/);
  assert.equal(await briefFeedback({ root, entry: null, inbound: NOTHING_DONE_FEEDBACK, full: NOTHING_DONE_FEEDBACK, path: '/x' }), NOTHING_DONE_FEEDBACK, 'a stage nobody limited is done whole');
});
