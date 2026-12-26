import { tmpdir } from 'node:os';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { tacticalContractSnapshot } from '../.harness/src/workflow/tactical-contract-review.mjs';
import { MAX_REVIEW_DISPATCHES, admitContractReviewResume, claimKey, finishStageWorker } from '../.harness/src/workflow/claude-stage-dispatch.mjs';
import { consumerWorkflow, reviewLedger } from './support/consumer-workflow.mjs';
import { TACTICAL_DESIGN_STAGES } from '../.harness/src/workflow/worktree-stages.mjs';

test('Claude contract review resumes only the original worker with current hook-recorded findings', async () => {
  const parent = join(tmpdir(), 'harness-claude-contract');
  await mkdir(parent, { recursive: true });
  const root = await mkdtemp(join(parent, 'claude-contract-handoff-'));
  const put = async (path, value) => { await mkdir(dirname(path), { recursive: true }); await writeFile(path, JSON.stringify(value)); };
  try {
    execFileSync('git', ['init', '-q', root]);
    const id = 'tactical-data-one', planSetId = 'set', agent = 'worker-1';
    const execution = { execution_id: id, skill: 'interface', context: { plan_set_id: planSetId } };
    await put(join(root, '.io/set/interface', id, 'input.json'), execution);
    await put(join(root, '.io/runtime/orchestrator/state.json'), { current_stage: 'interface', stages: { 'interface': { status: 'running', execution_id: id, native_agent_id: agent } } });
    await put(join(root, '.io/runtime/claude-dispatch/toolu_first.json'), { tool_use_id: 'toolu_first', session_id: 'session', stage_id: 'tactical-data', execution_id: id, agent_profile: 'workflow_stage', status: 'contract_review_handoff', agent_id: agent });
    const args = { cwd: root, session_id: 'session', tool_use_id: 'toolu_second', tool_input: { subagent_type: 'workflow_stage', prompt: 'harness-contract-resume', resume: agent } };
    assert.match((await admitContractReviewResume(args)).deny, /current independent review/);
    const source = join(root, 'service.js');
    await writeFile(source, 'original');
    const hash = await tacticalContractSnapshot({ root, planSetId, executionId: id });
    const event = (name, result) => ({ event: name, agent_id: 'reviewer', session_id: 'session', agent_type: 'tactical_contract_reviewer', contract_snapshot: hash, ...(result ? { result: JSON.stringify(result), provenance_verified: true } : {}) });
    const log = join(root, '.io/runtime/executions', id, 'subagents.jsonl');
    await mkdir(dirname(log), { recursive: true });
    await writeFile(log, [event('SubagentStart'), event('SubagentStop', { verdict: 'revise', findings: [{ owner_stage: 'tactical-data', dependency_gap: '저장 매핑 누락' }] })].map(JSON.stringify).join('\n') + '\n');
    assert.match((await admitContractReviewResume({ ...args, tool_input: { ...args.tool_input, resume: 'other' } })).deny, /No matching/);
    await writeFile(source, 'changed');
    assert.match((await admitContractReviewResume(args)).deny, /current independent review/);
    await writeFile(source, 'original');
    const resumed = await admitContractReviewResume(args);
    assert.equal(resumed.updatedInput.resume, agent);
    assert.match(resumed.updatedInput.prompt, /저장 매핑 누락/);
    assert.equal(JSON.parse(await readFile(join(root, '.io/runtime/claude-dispatch/toolu_first.json'))).status, 'continued');
    assert.equal(JSON.parse(await readFile(join(root, '.io/runtime/claude-dispatch/toolu_second.json'))).status, 'bound');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('Claude completion records a stage result the worker delivered through SubagentHandback with no final text', async () => {
  const parent = join(tmpdir(), 'harness-claude-contract');
  await mkdir(parent, { recursive: true });
  const root = await mkdtemp(join(parent, 'claude-handback-'));
  const put = async (path, value) => { await mkdir(dirname(path), { recursive: true }); await writeFile(path, value); };
  try {
    const id = 'plain-one';
    await put(join(root, '.harness/harness.yaml'), 'agents:\n  provider: claude-code\n');
    await put(join(root, '.io/set/plain', id, 'input.json'), JSON.stringify({ execution_id: id, skill: 'plain', context: { plan_set_id: 'set' } }));
    const record = { tool_use_id: 'toolu_first', session_id: 'session', stage_id: 'plain', execution_id: id, agent_profile: 'workflow_stage', status: 'bound', agent_id: 'worker-1', repairs: 0 };
    await put(join(root, '.io/runtime/claude-dispatch/toolu_first.json'), JSON.stringify(record));
    await put(join(root, '.harness/scripts/harness-native-stage.mjs'), `console.log(JSON.stringify({status:'received'}));\n`);
    const transcript = join(root, 'worker.jsonl');
    const row = (role, content) => JSON.stringify({ message: { role, content } });
    await writeFile(transcript, [
      row('assistant', [{ type: 'tool_use', id: 'u1', name: 'SubagentHandback', input: { message: '{"status":"completed"}' } }]),
      row('user', [{ type: 'tool_result', tool_use_id: 'u1', content: '{"success":true}' }])
    ].join('\n') + '\n');
    const result = await finishStageWorker({ hook_event_name: 'SubagentStop', cwd: root, session_id: 'session', agent_id: 'worker-1', agent_transcript_path: transcript });
    assert.equal(result.block, undefined, JSON.stringify(result));
    assert.ok(result.recorded, JSON.stringify(result));
  } finally { await rm(root, { recursive: true, force: true }); }
});
