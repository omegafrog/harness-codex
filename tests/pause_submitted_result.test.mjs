// A result already submitted is finished work: pause and retry record it instead of cancelling it or launching a new worker.
import './support/trusted-codex-home.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { consumerWorkflow, stakeholderAnalysisDocument } from './support/consumer-workflow.mjs';
import { codexUserPrompt } from './support/codex-user-prompt.mjs';
import { continuation } from '../.harness/scripts/harness-orchestrator-stop.mjs';

const REQUEST = '게시글 삭제 기능을 추가해줘';
const stateOf = (workspace) => JSON.parse(readFileSync(join(workspace, '.io/runtime/orchestrator/state.json'), 'utf8'));
const executions = (workspace) => readdirSync(join(workspace, '.io/runtime/executions')).sort();
const outputOf = (workspace, id) => join(workspace, '.io/runtime/executions', id, 'output.json');
const script = (workspace, name, args, env = {}) => spawnSync(process.execPath, [join(workspace, '.harness/scripts', name), ...args], { cwd: workspace, encoding: 'utf8', env: { ...process.env, ...env } });
function harness(workspace, args) {
  const run = script(workspace, 'harness.mjs', args, { CODEX_THREAD_ID: stateOf(workspace).orchestrator_session_id });
  assert.equal(run.status, 0, run.stderr || run.stdout);
  return JSON.parse(run.stdout);
}

async function running(t) {
  const fixture = await consumerWorkflow(t, REQUEST);
  const first = harness(fixture.workspace, ['next']);
  assert.equal(script(fixture.workspace, 'harness-native-stage.mjs', ['bind', '--execution-id', first.execution_id, '--agent-id', '/root/w']).status, 0);
  const submit = () => fixture.submitStage({ stage: first.stage_id, started: first }, { files: { [fixture.specPath('stakeholder-analysis.md')]: stakeholderAnalysisDocument(REQUEST) } });
  return { ...fixture, first, submit };
}
// The state an older runner left behind: paused (cancelled, retry ask saved) although the result had been submitted.
const pauseIgnoringOutput = (workspace, id) => {
  const path = outputOf(workspace, id), aside = `${path}.aside`;
  renameSync(path, aside);
  assert.equal(harness(workspace, ['next', '--pause']).kind, 'paused');
  renameSync(aside, path);
};
async function reply(workspace, text, args) {
  await codexUserPrompt(workspace, text, { prefix: '' });
  return harness(workspace, ['reply', '--text', text, ...args]);
}
const assertRecorded = (workspace, result, first, before) => {
  assert.equal(result.kind, 'paused', JSON.stringify(result));
  assert.equal(result.code, 'RESULT_RECORDED');
  assert.equal(result.execution_id, first.execution_id);
  assert.equal(result.result_code, 'OK');
  assert.equal(result.worker, undefined);
  assert.match(result.instruction, /Korean/);
  assert.equal(stateOf(workspace).stages[first.stage_id].status, 'completed');
  assert.deepEqual(executions(workspace), before, 'nothing else was launched');
};

test('pause with a submitted result records it and launches nothing; the following next continues', async (t) => {
  const { workspace, first, submit } = await running(t);
  await submit();
  const before = executions(workspace);
  assertRecorded(workspace, harness(workspace, ['next', '--pause']), first, before);
  const step = harness(workspace, ['next']);
  assert.equal(step.kind, 'spawn', JSON.stringify(step));
  assert.notEqual(step.stage_id, first.stage_id);
});

test('pause without a submitted result cancels as before', async (t) => {
  const { workspace, first } = await running(t);
  const paused = harness(workspace, ['next', '--pause']);
  assert.equal(paused.kind, 'paused', JSON.stringify(paused));
  assert.equal(paused.worker, '/root/w');
  assert.equal(paused.refusal, undefined);
  assert.equal(stateOf(workspace).stages[first.stage_id].status, 'cancelled');
});

test('pause with a refused result stops the stage, keeps the output and reports the reason', async (t) => {
  const { workspace, first } = await running(t);
  writeFileSync(outputOf(workspace, first.execution_id), '{}');
  const before = executions(workspace);
  const paused = harness(workspace, ['next', '--pause']);
  assert.equal(paused.kind, 'paused', JSON.stringify(paused));
  assert.match(paused.refusal, /FORMAT_ERROR|required/);
  assert.notEqual(stateOf(workspace).stages[first.stage_id].status, 'running');
  assert.ok(existsSync(outputOf(workspace, first.execution_id)));
  assert.deepEqual(executions(workspace), before);
  const asked = harness(workspace, ['next']);
  assert.equal(asked.kind, 'ask', JSON.stringify(asked));
  assert.match(JSON.stringify(asked), /거부/);
});

test('retry on a cancelled submitted execution records it without a new worker', async (t) => {
  const { workspace, first, submit } = await running(t);
  await submit();
  pauseIgnoringOutput(workspace, first.execution_id);
  const asked = harness(workspace, ['next']);
  assert.equal(asked.kind, 'ask', JSON.stringify(asked));
  assert.match(asked.instruction, /retry records it first/);
  assert.match(JSON.stringify(asked), /제출된 결과/);
  const before = executions(workspace);
  assertRecorded(workspace, await reply(workspace, '다시 실행', ['--intent', 'retry']), first, before);
  assert.equal(harness(workspace, ['next']).kind, 'spawn');
});

test('retry on a refused submitted result relaunches the stage with the refusal as feedback', async (t) => {
  const { workspace, first } = await running(t);
  writeFileSync(outputOf(workspace, first.execution_id), '{}');
  pauseIgnoringOutput(workspace, first.execution_id);
  harness(workspace, ['next']);
  const retry = await reply(workspace, '다시 실행', ['--intent', 'retry']);
  assert.equal(retry.kind, 'spawn', JSON.stringify(retry));
  assert.equal(retry.stage_id, first.stage_id);
  assert.notEqual(retry.execution_id, first.execution_id);
  assert.match(readFileSync(join(workspace, '.io/runtime/executions', retry.execution_id, 'feedback.json'), 'utf8'), /submitted result could not be recorded/);
});

test('revising the cancelled stage relaunches it instead of restoring the submitted result', async (t) => {
  const { workspace, first, submit } = await running(t);
  await submit();
  pauseIgnoringOutput(workspace, first.execution_id);
  harness(workspace, ['next']);
  const revised = await reply(workspace, '삭제 대상을 댓글까지로 바꿔줘', ['--intent', 'revise', '--revise-stage', first.stage_id]);
  assert.equal(revised.kind, 'spawn', JSON.stringify(revised));
  assert.equal(revised.stage_id, first.stage_id);
  assert.notEqual(revised.execution_id, first.execution_id);
  assert.notEqual(stateOf(workspace).stages[first.stage_id].status, 'completed');
});

test('the Stop hook says next records a submitted result and drops the cancel hint', async (t) => {
  const { workspace, submit } = await running(t);
  const transcript = join(workspace, '.io/transcript');
  writeFileSync(transcript, '');
  const event = (turn) => ({ hook_event_name: 'Stop', cwd: workspace, session_id: stateOf(workspace).orchestrator_session_id, turn_id: turn, transcript_path: transcript });
  await submit();
  const blocked = continuation(event('turn-2'));
  assert.equal(blocked?.decision, 'block', JSON.stringify(blocked));
  assert.match(blocked.reason, /records the result/);
  assert.match(blocked.reason, /next --pause instead: it records the submitted result and starts nothing/);
  assert.doesNotMatch(blocked.reason, /If the user asked to stop, run/);
});
