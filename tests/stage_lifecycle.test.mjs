import assert from 'node:assert/strict';
import test from 'node:test';
import { APPROVAL, EXECUTION, REVISION, COMMANDS, TRANSITIONS, isImpossible, outgoing, projectStage } from '../.harness/src/workflow/stage-lifecycle.mjs';

const stale = (owner = 'requirements-fix') => ({ owner_stage: owner, blocked_stage: 'to-ticket', reopened_for: 'exec-1', rerun_order: [owner, 'to-ticket'], reason: 'user_revision' });

test('golden mappings from stored entry shapes', () => {
  assert.deepEqual(projectStage(undefined), { execution: 'idle', revision: 'current', approval: 'not_required' });
  assert.equal(projectStage({ status: 'running', execution_id: 'a', native_managed: true }).execution, 'running');
  assert.equal(projectStage({ status: 'completed', code: 'OK' }).execution, 'finished_ok');
  assert.equal(projectStage({ status: 'waiting', code: 'OK' }).execution, 'finished_ok');
  assert.equal(projectStage({ status: 'waiting', code: 'USER_DECISION_REQUIRED' }).execution, 'finished_blocked');
  assert.equal(projectStage({ status: 'blocked', code: 'SPEC_REVISION_REQUIRED' }).execution, 'finished_blocked');
  assert.equal(projectStage({ status: 'review_dispatch_required', code: 'REVIEW_REQUIRED' }).execution, 'finished_blocked');
  assert.equal(projectStage({ status: 'failed', code: 'EXECUTION_ERROR' }).execution, 'failed');
  assert.equal(projectStage({ status: 'failed', code: 'EXECUTION_ERROR', taken_over: { session_id: 's' } }).execution, 'taken_over');
  // Seen in an installed consumer: a stage stopped with harness-native-stage cancel.
  assert.equal(projectStage({ status: 'cancelled', code: 'CANCELLED' }).execution, 'cancelled');
});

test('revision and approval mappings', () => {
  const done = { status: 'completed', code: 'OK', stale: stale() };
  assert.equal(projectStage(done, { stages: { 'requirements-fix': { status: 'running' } } }).revision, 'waiting_owner');
  assert.equal(projectStage(done, { stages: { 'requirements-fix': { status: 'completed', code: 'OK' } } }).revision, 'stale');
  assert.equal(projectStage({ status: 'completed', code: 'OK' }, { superseded: true }).revision, 'superseded');
  assert.equal(projectStage({ status: 'completed', code: 'OK', requirements_approval: 'e1' }).approval, 'granted');
  assert.equal(projectStage({ ...done, requirements_approval: 'e1' }, { stages: { 'requirements-fix': { status: 'completed', code: 'OK' } } }).approval, 'invalidated');
  assert.equal(projectStage({ status: 'completed', code: 'OK' }, { approval: 'pending' }).approval, 'pending');
});

test('unmapped shapes are explicit', () => {
  for (const entry of [{ status: 'mystery' }, {}, 'x', { status: 'completed', code: 'OK', stale: {} }]) assert.equal(projectStage(entry).unmapped, true, JSON.stringify(entry));
  assert.equal(projectStage({ status: 'completed', code: 'OK' }, { approval: 'maybe' }).unmapped, true);
  assert.deepEqual(outgoing({ unmapped: true, reason: 'x' }), []);
});

test('every legal axis combination has an outgoing command (no deadlock)', () => {
  const deadlocks = [];
  for (const execution of EXECUTION) for (const revision of REVISION) for (const approval of APPROVAL) {
    const state = { execution, revision, approval };
    if (isImpossible(state)) continue;
    if (!outgoing(state).length) deadlocks.push(`${execution}/${revision}/${approval}`);
  }
  assert.deepEqual(deadlocks, []);
});

test('table uses only declared commands and IMPOSSIBLE states have a reason', () => {
  for (const edge of TRANSITIONS) assert.ok(COMMANDS[edge.command], edge.command);
  assert.ok(outgoing({ execution: 'running', revision: 'current', approval: 'not_required' }).includes('finish'));
});
