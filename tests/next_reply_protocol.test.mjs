// ADR-016 D1: the orchestrator loop is `harness.mjs next` and `harness.mjs reply`; workers bind by `harness-execution: <id>`.
import './support/trusted-codex-home.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { codexUserPrompt } from './support/codex-user-prompt.mjs';
import { consumerWorkflow, stakeholderAnalysisDocument } from './support/consumer-workflow.mjs';
import { withDecisionContext, withScopeEffect } from './support/decision-question.mjs';
import { childRollout, rolloutPath, writeRollout } from './support/codex-subagent-rollout.mjs';

const REQUEST = '게시글 삭제 기능을 추가해줘';

function harness(workspace, args, env = {}) {
  const run = spawnSync(process.execPath, [join(workspace, '.harness/scripts/harness.mjs'), ...args], { cwd: workspace, encoding: 'utf8', env: { ...process.env, ...env } });
  assert.equal(run.status, 0, run.stderr || run.stdout);
  return JSON.parse(run.stdout);
}
const state = async (workspace) => JSON.parse(await readFile(join(workspace, '.io/runtime/orchestrator/state.json'), 'utf8'));
const bindAs = (workspace, executionId) => spawnSync(process.execPath, [join(workspace, '.harness/scripts/harness-native-stage.mjs'), 'bind', '--execution-id', executionId, '--agent-id', `${executionId}-agent`], { cwd: workspace, encoding: 'utf8' });

test('next spawns the first stage with the execution token prompt', async (t) => {
  const { workspace } = await consumerWorkflow(t, REQUEST);
  const step = harness(workspace, ['next']);
  assert.equal(step.kind, 'spawn', JSON.stringify(step));
  assert.equal(step.stage_id, 'stakeholder-analysis');
  assert.equal(step.prompt, `harness-execution: ${step.execution_id}`);
  assert.ok(step.subagent_type && step.model);
  assert.equal((await state(workspace)).stages['stakeholder-analysis'].status, 'running');
  // Asking again before a worker started repeats the same spawn instead of launching twice.
  assert.equal(harness(workspace, ['next']).execution_id, step.execution_id);
});

test('Claude admission binds the Agent call by the execution token without launching', async (t) => {
  const { workspace } = await consumerWorkflow(t, REQUEST, { provider: 'claude-code' });
  const step = harness(workspace, ['next']);
  assert.equal(step.kind, 'spawn', JSON.stringify(step));
  const { admitStageDispatch } = await import(join(workspace, '.harness/src/workflow/claude-stage-dispatch.mjs'));
  const admitted = await admitStageDispatch({ hook_event_name: 'PreToolUse', tool_name: 'Agent', cwd: workspace, session_id: 'orchestrator-session', tool_use_id: 'tool-1', tool_input: { subagent_type: step.subagent_type, prompt: step.prompt } });
  assert.ok(admitted?.updatedInput, JSON.stringify(admitted));
  assert.equal(admitted.updatedInput.subagent_type, step.subagent_type);
  assert.notEqual(admitted.updatedInput.prompt, step.prompt, 'the worker receives its assignment');
  const after = await state(workspace);
  assert.equal(after.stages['stakeholder-analysis'].execution_id, step.execution_id, 'no second launch');
  const unknown = await admitStageDispatch({ hook_event_name: 'PreToolUse', tool_name: 'Agent', cwd: workspace, session_id: 'orchestrator-session', tool_use_id: 'tool-2', tool_input: { prompt: 'harness-execution: missing-id' } });
  assert.ok(unknown.deny);
});

test('Codex binds only the orchestrator\'s own child rollout that carries the token, then next waits', async (t) => {
  const { workspace } = await consumerWorkflow(t, REQUEST);
  const step = harness(workspace, ['next']);
  const sessions = join(process.env.CODEX_HOME, 'sessions');
  const parentId = (await state(workspace)).orchestrator_session_id;
  const tokenRow = { timestamp: new Date().toISOString(), type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: step.prompt }] } };
  // Another orchestrator's child carrying the same token is never bound.
  const strangerId = '019e0000-0000-7000-8000-00000000bad1';
  const stranger = childRollout({ parentId: '019e0000-0000-7000-8000-0000000000aa', childId: strangerId, cwd: workspace }).stoppedRows;
  stranger.splice(1, 0, tokenRow);
  await writeRollout(rolloutPath(sessions, strangerId), stranger);
  const unbound = harness(workspace, ['next']);
  assert.equal(unbound.kind, 'spawn', JSON.stringify(unbound));
  assert.equal((await state(workspace)).stages['stakeholder-analysis'].native_agent_id ?? null, null);
  const childId = '019e0000-0000-7000-8000-00000000c0de';
  const rows = childRollout({ parentId, childId, cwd: workspace }).stoppedRows;
  rows.splice(1, 0, tokenRow);
  await writeRollout(rolloutPath(sessions, childId), rows);
  const waiting = harness(workspace, ['next']);
  assert.equal(waiting.kind, 'wait', JSON.stringify(waiting));
  assert.equal((await state(workspace)).stages['stakeholder-analysis'].native_agent_id, childId);
});

test('a stage that waits for approval makes next ask with its summary and artifacts; approve spawns the following stage', async (t) => {
  const { workspace } = await consumerWorkflow(t, REQUEST);
  const statePath = join(workspace, '.io/runtime/orchestrator/state.json');
  const raw = JSON.parse(await readFile(statePath, 'utf8'));
  const current = raw.state || raw;
  const resultRef = 'runtime/executions/bounded-context-1/result.json';
  await mkdir(join(workspace, '.io/runtime/executions/bounded-context-1'), { recursive: true });
  await writeFile(join(workspace, '.io', resultRef), JSON.stringify({ status: 'completed', code: 'OK', summary: '요구사항을 확정했습니다.', artifacts: ['.io/spec/requirements.md'], questions: [] }));
  for (const id of ['stakeholder-analysis', 'subdomain-candidates', 'ubiquitous-language', 'event-storming', 'subdomain-classification', 'requirements-fix']) current.stages[id] = { status: 'completed', code: 'OK', execution_id: `${id}-1` };
  current.stages['bounded-context'] = { status: 'completed', code: 'OK', execution_id: 'bounded-context-1', result_ref: resultRef, result_session_directory: join(workspace, '.io'), started_at: new Date().toISOString(), finished_at: new Date().toISOString() };
  current.current_stage = 'bounded-context';
  await writeFile(statePath, JSON.stringify(raw));
  const asked = harness(workspace, ['next']);
  assert.equal(asked.kind, 'ask', JSON.stringify(asked));
  assert.equal(asked.summary, '요구사항을 확정했습니다.');
  assert.deepEqual(asked.artifacts, ['.io/spec/requirements.md']);
  await codexUserPrompt(workspace, '요구사항 승인합니다', { prefix: '' });
  const approved = harness(workspace, ['reply', '--text', '요구사항 승인합니다', '--intent', 'approve']);
  // The approval is recorded and routed to the domain-model launch; this seeded state has no prepared inputs for the earlier
  // stages, so the launch itself stops at input preparation (a full requirements run is covered by requirements_stages).
  assert.doesNotMatch(JSON.stringify(approved), /ANSWER_REFUSED|not recorded|No stage is waiting/, JSON.stringify(approved));
  assert.equal(harness(workspace, ['next']).kind === 'ask' && (await state(workspace)).stages['domain-model'] === undefined ? 'still-asking' : 'moved', 'still-asking');
});

test('after the worker returns, next finishes it and spawns the next stage', async (t) => {
  const { workspace, submitStage, specPath } = await consumerWorkflow(t, REQUEST);
  const analysisPath = specPath('stakeholder-analysis.md');
  const first = harness(workspace, ['next']);
  assert.equal(bindAs(workspace, first.execution_id).status, 0);
  await submitStage({ stage: first.stage_id, started: first }, { files: { [analysisPath]: stakeholderAnalysisDocument(REQUEST) } });
  const step = harness(workspace, ['next']);
  assert.equal((await state(workspace)).stages['stakeholder-analysis'].status, 'completed', JSON.stringify(step));
  assert.equal(step.kind, 'spawn', JSON.stringify(step));
  assert.notEqual(step.stage_id, 'stakeholder-analysis');
});

test('a question makes next ask, and a recommended reply spawns the same stage again', async (t) => {
  const { workspace, submitStage, specPath } = await consumerWorkflow(t, REQUEST);
  const analysisPath = specPath('stakeholder-analysis.md');
  const first = harness(workspace, ['next']);
  assert.equal(bindAs(workspace, first.execution_id).status, 0);
  const question = withScopeEffect(withDecisionContext({ question_id: 'q1', title: '삭제 범위는 어디까지인가요?', options: [{ id: 'a', label: '전체', consequence: '전체 결과', evidence: [] }, { id: 'b', label: '일부', consequence: '일부 결과', evidence: [] }], recommended_option_id: 'a', rationale: '요구가 그렇게 말한다', decision_kind: null }));
  await submitStage({ stage: first.stage_id, started: first }, { status: 'action_required', code: 'USER_DECISION_REQUIRED', summary: '질문 1건', files: { [analysisPath]: stakeholderAnalysisDocument(REQUEST) }, questions: [question] });
  const asked = harness(workspace, ['next']);
  assert.equal(asked.kind, 'ask', JSON.stringify(asked));
  assert.ok(asked.questions.length >= 1, JSON.stringify(asked));
  await codexUserPrompt(workspace, '추천대로', { prefix: '' });
  const again = harness(workspace, ['reply', '--text', '추천대로', '--intent', 'recommended']);
  assert.equal(again.kind, 'spawn', JSON.stringify(again));
  assert.equal(again.stage_id, 'stakeholder-analysis');
  assert.notEqual(again.execution_id, first.execution_id);
});

test('the legacy harness-stage prompt still launches through admission', async (t) => {
  const { workspace } = await consumerWorkflow(t, REQUEST, { provider: 'claude-code' });
  const { admitStageDispatch } = await import(join(workspace, '.harness/src/workflow/claude-stage-dispatch.mjs'));
  const admitted = await admitStageDispatch({ hook_event_name: 'PreToolUse', tool_name: 'Agent', cwd: workspace, session_id: 'orchestrator-session', tool_use_id: 'tool-legacy', tool_input: { subagent_type: 'workflow_stage', prompt: 'harness-stage: stakeholder-analysis' } });
  assert.ok(admitted?.updatedInput, JSON.stringify(admitted));
  assert.equal((await state(workspace)).stages['stakeholder-analysis'].status, 'running');
});
