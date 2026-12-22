import './support/trusted-codex-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { consumerWorkflow } from './support/consumer-workflow.mjs';
import { childRollout, parentRollout, rolloutPath, writeRollout } from './support/codex-subagent-rollout.mjs';
import { MAX_TURN_ENDED_NUDGES, MAX_TURN_ENDED_NUDGES_TOTAL, nextTurnEndedNudge, turnEndedFeedback, turnEndedNudgeRecord, turnEndedNudgeText } from '../.harness/src/workflow/stage-worker-policy.mjs';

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

test('a nudge is not counted when the documents changed since the previous one, up to a total', () => {
  let record = turnEndedNudgeRecord(null, 'a');
  assert.deepEqual(record, { count: 1, total: 1, signature: 'a' });
  record = turnEndedNudgeRecord(record, 'a');
  assert.deepEqual(record, { count: 2, total: 2, signature: 'a' });
  assert.equal(turnEndedNudgeRecord(record, 'a'), null);
  assert.deepEqual(turnEndedNudgeRecord(record, 'b'), { count: 1, total: 3, signature: 'b' });
  assert.equal(turnEndedNudgeRecord({ count: 1, total: MAX_TURN_ENDED_NUDGES_TOTAL, signature: 'a' }, 'b'), null);
  // A record written by an older runner has only a count.
  assert.equal(turnEndedNudgeRecord({ count: 2 }, 'a'), null);
});

test('next continues the same Codex worker after a prose ending, and closes the attempt only when it stops making changes', async (t) => {
  const { workspace } = await consumerWorkflow(t, '게시글 삭제 기능을 추가해줘');
  const statePath = join(workspace, '.io/runtime/orchestrator/state.json');
  const state = () => JSON.parse(readFileSync(statePath, 'utf8'));
  const parentId = state().orchestrator_session_id;
  const next = (...args) => {
    const run = spawnSync(process.execPath, [join(workspace, '.harness/scripts/harness.mjs'), 'next', ...args], { cwd: workspace, encoding: 'utf8', env: { ...process.env, CODEX_THREAD_ID: parentId } });
    assert.equal(run.status, 0, run.stderr || run.stdout);
    return JSON.parse(run.stdout);
  };
  const launched = next();
  const childId = '019e0000-0000-7000-8000-00000000c0f1';
  const agentPath = '/root/prose_worker';
  const sessions = join(process.env.CODEX_HOME, 'sessions');
  await writeRollout(rolloutPath(sessions, parentId), parentRollout({ parentId, childId, cwd: workspace, agentPath }));
  const child = childRollout({ parentId, childId, cwd: workspace, agentPath });
  await writeRollout(rolloutPath(sessions, childId), child.stoppedRows);
  assert.equal(next('--bind-worker', agentPath).kind, 'worker_return');
  const prose = '문서 세 개를 고쳤고 나머지는 남아 있습니다.';
  // Spawn turn ends in prose before any followup: the assignment is handed over, nothing is counted.
  await writeRollout(rolloutPath(sessions, childId), [...child.stoppedRows, ...child.finalRows('waiting for the assignment'), child.completeRow('waiting for the assignment')]);
  const first = next();
  assert.equal(first.kind, 'worker_return', JSON.stringify(first));
  assert.match(readFileSync(first.feedback_path, 'utf8'), /assignment\.md/);
  assert.doesNotMatch(readFileSync(first.feedback_path, 'utf8'), /without submitting/);
  assert.equal(existsSync(join(workspace, '.io/runtime/executions', launched.execution_id, 'turn-ended-nudges.json')), false);
  // The followup opens a second turn that ends in prose: normal counting applies.
  const second = childRollout({ parentId, childId, cwd: workspace, agentPath, turnId: 'turn-child-2' });
  await writeRollout(rolloutPath(sessions, childId), [...child.stoppedRows, ...child.finalRows('waiting for the assignment'), child.completeRow('waiting for the assignment'), second.stoppedRows[1], ...second.finalRows(prose), second.completeRow(prose)]);
  const nudged = () => {
    const step = next();
    assert.equal(step.kind, 'worker_return', JSON.stringify(step));
    assert.equal(step.agent_id, agentPath);
    assert.equal(step.execution_id, launched.execution_id);
    assert.match(step.receive_command, /receive/);
    assert.equal(state().stages[launched.stage_id].status, 'running');
    return readFileSync(step.feedback_path, 'utf8');
  };
  const feedback = nudged();
  assert.match(feedback, /문서 세 개를 고쳤고/);
  assert.match(feedback, /not one JSON object/);
  assert.match(feedback, /assignment\.md/);
  nudged();
  await mkdir(join(workspace, 'docs'), { recursive: true });
  await writeFile(join(workspace, 'docs/progress.md'), 'one more document\n');
  nudged();
  nudged();
  const stopped = next();
  // The relaunched worker is told what the last one said, not that it hit an API error.
  const relaunchFeedback = readFileSync(join(workspace, '.io/runtime/executions', stopped.execution_id, 'feedback.json'), 'utf8');
  assert.match(relaunchFeedback, /문서 세 개를 고쳤고/);
  assert.doesNotMatch(relaunchFeedback, /API error/);
  assert.notEqual(stopped.execution_id === launched.execution_id && stopped.kind === 'worker_return', true, JSON.stringify(stopped));
  assert.notEqual(state().stages[launched.stage_id].execution_id === launched.execution_id && state().stages[launched.stage_id].status === 'running', true);
});
