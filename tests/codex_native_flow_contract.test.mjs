import './support/trusted-codex-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { consumerWorkflow } from './support/consumer-workflow.mjs';
import { parentRollout, childRollout, writeRollout, rolloutPath } from './support/codex-subagent-rollout.mjs';
import { TACTICAL_DESIGN_STAGES } from '../.harness/src/workflow/worktree-stages.mjs';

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
    await patch((state) => Object.assign(state.stages['tactical-data'], { status: 'waiting', code: 'REVIEW_REQUIRED' }));
    const { nativeHookContext } = await import(`file://${join(workspace, '.harness/src/workflow/native-context.mjs')}`);
    if (provider === 'codex') {
      await writeRollout(rolloutPath(sessions(), MAIN_REVIEWER), [childRollout({ parentId: orchestrator, childId: MAIN_REVIEWER, cwd: workspace, agentPath: '/root/reviewer', agentRole: 'tactical_contract_reviewer' }).stoppedRows[0]].filter(Boolean));
      await writeRollout(rolloutPath(sessions(), OTHER), [childRollout({ parentId: orchestrator, childId: OTHER, cwd: workspace, agentPath: '/root/other', agentRole: 'plan_reviewer' }).stoppedRows[0]].filter(Boolean));
    }
    const reviewerId = provider === 'codex' ? MAIN_REVIEWER : 'claude-reviewer';
    const bound = await nativeHookContext(workspace, [orchestrator], { childId: reviewerId, agentType: 'tactical_contract_reviewer', mainSession: true });
    assert.equal(bound?.executionId, id);
    assert.equal(await nativeHookContext(workspace, [orchestrator], { childId: provider === 'codex' ? OTHER : 'other', agentType: 'plan_reviewer', mainSession: true }), null);
    assert.equal(await nativeHookContext(workspace, ['not-the-orchestrator'], { childId: 'x', agentType: 'tactical_contract_reviewer', mainSession: true }), null);
    await patch((state) => { state.stages['tactical-data'].code = 'QUESTION_REQUIRED'; });
    assert.equal(await nativeHookContext(workspace, [orchestrator], { childId: reviewerId, agentType: 'tactical_contract_reviewer', mainSession: true }), null);
  });
}
