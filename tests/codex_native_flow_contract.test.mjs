import './support/trusted-codex-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { consumerWorkflow, writeTicketsJson } from './support/consumer-workflow.mjs';
import { parentRollout, childRollout, writeRollout, rolloutPath } from './support/codex-subagent-rollout.mjs';
import { TACTICAL_DESIGN_STAGES } from '../.harness/src/workflow/worktree-stages.mjs';
import { documentDraftRoot } from '../.harness/src/workflow/stage-documents.mjs';

const WORKER = '11111111-1111-4111-8111-111111111111';
const NESTED = '22222222-2222-4222-8222-222222222222';
const MAIN_REVIEWER = '33333333-3333-4333-8333-333333333333';
const OTHER = '44444444-4444-4444-8444-444444444444';

async function tacticalData(t, provider) {
  const flow = await consumerWorkflow(t, '계약을 검토한다', { provider });
  const { workspace } = flow;
  const statePath = join(workspace, '.io/runtime/orchestrator/state.json');
  const state = JSON.parse(await readFile(statePath, 'utf8'));
  for (const stage of [...TACTICAL_DESIGN_STAGES, 'tactical-technology', 'tactical-ui', 'tactical-api']) state.stages[stage] = { status: 'completed', code: 'OK', merged_duties: true, execution_id: `seeded-${stage}` };
  await writeFile(statePath, JSON.stringify(state));
  const started = await flow.beginStage('tactical-data');
  const id = started.prepared.input.execution_id;
  const patch = async (fn) => {
    for (const name of ['workflow.json', 'state.json']) {
      const path = join(workspace, '.io/runtime/orchestrator', name);
      let value; try { value = JSON.parse(await readFile(path, 'utf8')); } catch { continue; }
      fn(value.state || value);
      await writeFile(path, JSON.stringify(value));
    }
  };
  const read = async () => { const value = JSON.parse(await readFile(statePath, 'utf8')); return value.state || value; };
  const hook = (event) => spawnSync(process.execPath, [join(workspace, '.harness/scripts/harness-agent-event.mjs')], { cwd: workspace, encoding: 'utf8', env: { ...process.env, HARNESS_STAGE_EXECUTION_ID: '' }, input: JSON.stringify({ cwd: workspace, ...event }) });
  const log = async () => { try { return await readFile(join(workspace, '.io/runtime/executions', id, 'subagents.jsonl'), 'utf8'); } catch { return ''; } };
  return { flow, workspace, started, id, patch, read, hook, log };
}

const sessions = () => join(process.env.CODEX_HOME, 'sessions');

test('a Codex tactical-data worker bound by thread UUID records its depth-2 contract reviewer', async (t) => {
  const { workspace, id, patch, read, hook, log } = await tacticalData(t, 'codex');
  const orchestrator = (await read()).orchestrator_session_id;
  await patch((state) => { state.stages['tactical-data'].native_agent_id = WORKER; });
  await writeRollout(rolloutPath(sessions(), orchestrator), parentRollout({ parentId: orchestrator, cwd: workspace, childId: WORKER, agentPath: '/root/worker' }));
  await writeRollout(rolloutPath(sessions(), WORKER), [childRollout({ parentId: orchestrator, childId: WORKER, cwd: workspace, agentPath: '/root/worker' }).stoppedRows[0]].filter(Boolean));
  await writeRollout(rolloutPath(sessions(), NESTED), [childRollout({ parentId: WORKER, childId: NESTED, cwd: workspace, agentPath: '/root/worker/reviewer', agentRole: 'tactical_contract_reviewer', depth: 2 }).stoppedRows[0]].filter(Boolean));
  for (const event of ['SubagentStart', 'SubagentStop']) {
    const out = hook({ session_id: orchestrator, hook_event_name: event, agent_id: NESTED, agent_type: 'tactical_contract_reviewer', ...(event === 'SubagentStop' ? { last_assistant_message: JSON.stringify({ verdict: 'pass', findings: [] }) } : {}) });
    assert.equal(out.status, 0, out.stderr);
  }
  assert.match(await log(), new RegExp(NESTED));
  assert.equal(id, (await read()).stages['tactical-data'].execution_id);
});

for (const provider of ['claude-code', 'codex']) {
  test(`${provider}: the orchestrator's named reviewer binds to a tactical-data stage waiting on REVIEW_REQUIRED; others stay refused`, async (t) => {
    const { workspace, id, patch, read } = await tacticalData(t, provider);
    const orchestrator = (await read()).orchestrator_session_id;
    // The handoff each provider records in production: Claude Code's stage dispatch saves a contract_review_handoff record
    // (claude-stage-dispatch.mjs); a Codex stage that returns REVIEW_REQUIRED leaves only its result.json review_request.
    const resultRef = `runtime/executions/${id}/result.json`;
    if (provider === 'claude-code') {
      await mkdir(join(workspace, '.io/runtime/claude-dispatch'), { recursive: true });
      await writeFile(join(workspace, '.io/runtime/claude-dispatch/handoff.json'), JSON.stringify({ schema_version: 1, stage_id: 'tactical-data', execution_id: id, agent_id: 'claude-worker', status: 'contract_review_handoff', envelope: { status: 'review_dispatch_required', code: 'REVIEW_REQUIRED', stage_id: 'tactical-data', execution_id: id, review: { agent_profile: 'tactical_contract_reviewer', execution_id: id } } }));
    } else {
      await mkdir(join(workspace, '.io', dirname(resultRef)), { recursive: true });
      await writeFile(join(workspace, '.io', resultRef), JSON.stringify({ schema_version: 1, execution_id: id, skill: 'tactical-data', status: 'waiting', code: 'REVIEW_REQUIRED', result: { review_request: { agent_profile: 'tactical_contract_reviewer' } } }));
    }
    await patch((state) => Object.assign(state.stages['tactical-data'], { status: 'waiting', code: 'REVIEW_REQUIRED', ...(provider === 'codex' ? { result_ref: resultRef } : {}) }));
    const { nativeHookContext } = await import(`file://${join(workspace, '.harness/src/workflow/native-context.mjs')}`);
    if (provider === 'codex') {
      await writeRollout(rolloutPath(sessions(), MAIN_REVIEWER), [childRollout({ parentId: orchestrator, childId: MAIN_REVIEWER, cwd: workspace, agentPath: '/root/reviewer', agentRole: 'tactical_contract_reviewer' }).stoppedRows[0]].filter(Boolean));
      await writeRollout(rolloutPath(sessions(), OTHER), [childRollout({ parentId: orchestrator, childId: OTHER, cwd: workspace, agentPath: '/root/other', agentRole: 'plan_reviewer' }).stoppedRows[0]].filter(Boolean));
    }
    const reviewerId = provider === 'codex' ? MAIN_REVIEWER : 'claude-reviewer';
    const bound = await nativeHookContext(workspace, [orchestrator], { childId: reviewerId, agentType: 'tactical_contract_reviewer', mainSession: true });
    assert.equal(bound?.executionId, id);
    assert.equal(await nativeHookContext(workspace, [orchestrator], { childId: provider === 'codex' ? OTHER : 'other', agentType: 'plan_reviewer', mainSession: true }), null);
    assert.equal(await nativeHookContext(workspace, [orchestrator], { childId: provider === 'codex' ? OTHER : 'other', agentType: 'design_consistency_reviewer', mainSession: true }), null, 'a reviewer the handoff does not name stays refused');
    assert.equal(await nativeHookContext(workspace, ['not-the-orchestrator'],{ childId: 'x', agentType: 'tactical_contract_reviewer', mainSession: true }), null);
    await patch((state) => { state.stages['tactical-data'].code = 'QUESTION_REQUIRED'; });
    assert.equal(await nativeHookContext(workspace, [orchestrator], { childId: reviewerId, agentType: 'tactical_contract_reviewer', mainSession: true }), null);
  });
}

// A Codex to-ticket stage driven through the native-stage commands and the real write guard, written directly by the worker (ADR-016 D2).

async function ticketStage(t) {
  const flow = await consumerWorkflow(t, '티켓을 나눈다', { provider: 'codex' });
  const { workspace } = flow;
  const statePath = join(workspace, '.io/runtime/orchestrator/state.json');
  const finishedAt = new Date(Date.now() - 60_000).toISOString();
  for (const name of ['workflow.json', 'state.json']) {
    const path = join(workspace, '.io/runtime/orchestrator', name);
    let value; try { value = JSON.parse(await readFile(path, 'utf8')); } catch { continue; }
    for (const stage of [...TACTICAL_DESIGN_STAGES, 'tactical-technology', 'tactical-ui', 'tactical-api', 'tactical-data']) (value.state || value).stages[stage] = { status: 'completed', code: 'OK', merged_duties: true, execution_id: `seeded-${stage}`, finished_at: finishedAt };
    await writeFile(path, JSON.stringify(value));
  }
  const begun = await flow.beginStage('to-ticket');
  const id = begun.prepared.input.execution_id;
  for (const name of ['workflow.json', 'state.json']) {
    const path = join(workspace, '.io/runtime/orchestrator', name);
    let value; try { value = JSON.parse(await readFile(path, 'utf8')); } catch { continue; }
    (value.state || value).stages['to-ticket'].native_agent_id = WORKER;
    await writeFile(path, JSON.stringify(value));
  }
  const orchestrator = JSON.parse(await readFile(statePath, 'utf8')).orchestrator_session_id;
  await writeRollout(rolloutPath(sessions(), orchestrator), parentRollout({ parentId: orchestrator, cwd: workspace, childId: WORKER, agentPath: '/root/worker' }));
  await writeRollout(rolloutPath(sessions(), WORKER), childRollout({ parentId: orchestrator, childId: WORKER, cwd: workspace, agentPath: '/root/worker' }).stoppedRows);
  const ticket = `docs/plans/${flow.planSetId}/T-1.md`;
  await writeTicketsJson(workspace, flow.planSetId, ['T-1']);
  const run = (action, args = [], thread = WORKER) => {
    const result = spawnSync(process.execPath, [join(workspace, '.harness/scripts/harness-native-stage.mjs'), action, ...begun.base, ...args], { cwd: workspace, encoding: 'utf8', env: { ...process.env, CODEX_THREAD_ID: thread } });
    let out = null;
    for (const line of `${result.stdout}\n${result.stderr}`.trim().split('\n').reverse()) { try { out = JSON.parse(line); break; } catch { /* not JSON */ } }
    return { ...result, out };
  };
  // The real write guard, driven with the PreToolUse event Codex sends for the stage worker.
  const guard = (tool_name, tool_input) => {
    const event = { hook_event_name: 'PreToolUse', tool_name, tool_input, cwd: workspace, agent_id: WORKER, agent_type: 'workflow_stage', session_id: WORKER };
    const result = spawnSync(process.execPath, [join(workspace, '.harness/scripts/harness-write-guard.mjs')], { cwd: workspace, input: JSON.stringify(event), encoding: 'utf8', env: { ...process.env, CODEX_THREAD_ID: WORKER } });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim() ? JSON.parse(result.stdout).hookSpecificOutput || {} : {};
  };
  const addFile = (path, lines) => guard('Write', { file_path: join(workspace, path), content: `${lines.join('\n')}\n` });
  const submit = () => flow.submitStage(begun, { artifacts: [{ path: ticket, kind: 'ticket' }] });
  return { flow, workspace, id, begun, ticket, run, guard, addFile, submit, statePath };
}

test('codex to-ticket worker: the real guard admits an owned write and refuses unowned and malformed ones', async (t) => {
  const { flow, addFile, ticket } = await ticketStage(t);
  const owned = addFile(ticket, ['# T-1 티켓', '', '작성됨']);
  assert.notEqual(owned.permissionDecision, 'deny', owned.permissionDecisionReason);
  const unowned = addFile(`docs/specs/${flow.planSetId}/requirements.md`, ['# 요구사항']);
  assert.equal(unowned.permissionDecision, 'deny', JSON.stringify(unowned));
  const malformed = addFile(`docs/plans/${flow.planSetId}/plan.json`, ['{bad']);
  assert.equal(malformed.permissionDecision, 'deny', JSON.stringify(malformed));
});

test('codex to-ticket worker: a direct write finishes with no writer and reaches the document review', async (t) => {
  const { workspace, ticket, run, submit } = await ticketStage(t);
  await mkdir(dirname(join(workspace, ticket)), { recursive: true });
  await writeFile(join(workspace, ticket), '# T-1 티켓\n\n작성됨\n');
  await submit();
  const finished = run('finish');
  // The document passes the submission and ownership checks; the next refusal is the missing independent plan review.
  assert.match(finished.stdout + finished.stderr, /independent plan review/);
  assert.doesNotMatch(finished.stdout + finished.stderr, /stage_document_writer|draft-ready|bind-writer|write-documents/);
});

test('codex to-ticket worker: a pre-D2 draft reaches the review gate without a writer', async (t) => {
  const { workspace, id, ticket, run, submit } = await ticketStage(t);
  const draft = join(documentDraftRoot(workspace, id), ticket);
  await mkdir(dirname(draft), { recursive: true });
  await writeFile(draft, '# T-1 티켓\n\n초안\n');
  await submit();
  const finished = run('finish');
  assert.equal(finished.out?.gate, 'document_review_check', finished.stdout + finished.stderr);
  assert.doesNotMatch(finished.stdout + finished.stderr, /STAGE_DOCUMENT_WRITER|draft-ready/);
});

test('the removed writer commands fail and point at next', async (t) => {
  const { run } = await ticketStage(t);
  for (const action of ['draft-ready', 'bind-writer', 'write-documents']) {
    const result = run(action, ['--agent-id', WORKER]);
    assert.notEqual(result.status, 0, action);
  }
});
