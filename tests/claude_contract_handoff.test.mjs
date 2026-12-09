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

test('installed Claude hooks hand the existing tactical data draft to review and resume its worker', async (t) => {
  const flow = await consumerWorkflow(t, '계약을 검토한다', { provider: 'claude-code' });
  const { workspace, planSetId } = flow;
  const statePath = join(workspace, '.io/runtime/orchestrator/state.json');
  const state = JSON.parse(await readFile(statePath, 'utf8'));
  for (const stage of [...TACTICAL_DESIGN_STAGES, 'tactical-technology', 'tactical-ui', 'tactical-api']) state.stages[stage] = { status: 'completed', code: 'OK', merged_duties: true, execution_id: `seeded-${stage}` };
  await writeFile(statePath, JSON.stringify(state));
  const started = await flow.beginStage('interface');
  const id = started.prepared.input.execution_id, agent = `${id}-agent`;
  const session = JSON.parse(await readFile(join(workspace, '.io/worktree.json'), 'utf8')).agent_sessions.orchestrator.session_id;
  const draft = join(started.started.document_draft_root, 'docs/implementation', planSetId, 'data.md');
  await mkdir(dirname(draft), { recursive: true });
  await writeFile(draft, '# 데이터 계약\n');
  const dispatch = join(workspace, '.io/runtime/claude-dispatch/toolu_data.json');
  await mkdir(dirname(dispatch), { recursive: true });
  await writeFile(dispatch, JSON.stringify({ schema_version: 1, tool_use_id: 'toolu_data', session_id: session, stage_id: 'interface', execution_id: id, agent_profile: 'workflow_stage', status: 'bound', agent_id: agent, repairs: 0 }));
  await flow.submitStage(started, { status: 'completed', code: 'OK', summary: '계약 초안', artifacts: [{ path: `docs/implementation/${planSetId}/data.md`, kind: 'data_design' }] });
  const result = await readFile(started.started.output_path, 'utf8');
  await writeFile(started.started.output_path, '');
  const hook = (script, event) => spawnSync(process.execPath, [join(workspace, script)], { cwd: workspace, encoding: 'utf8', input: JSON.stringify({ session_id: session, cwd: workspace, ...event }) });
  const stop = hook('.harness/scripts/harness-agent-event.mjs', { hook_event_name: 'SubagentStop', agent_id: agent, agent_type: 'workflow_stage', last_assistant_message: result });
  assert.equal(stop.status, 0, stop.stderr);
  const saved = JSON.parse(await readFile(dispatch, 'utf8'));
  assert.equal(saved.envelope?.status, 'review_dispatch_required', JSON.stringify(saved.envelope));
  const reviewer = 'independent-reviewer';
  for (const event of ['SubagentStart', 'SubagentStop']) {
    const review = hook('.harness/scripts/harness-agent-event.mjs', { hook_event_name: event, agent_id: reviewer, agent_type: 'tactical_contract_reviewer', ...(event === 'SubagentStop' ? { last_assistant_message: JSON.stringify(await reviewLedger(workspace, id, { verdict: 'revise', findings: [{ owner_stage: 'tactical-data', dependency_gap: '저장 매핑 누락' }] })) } : {}) });
    assert.equal(review.status, 0, review.stderr);
  }
  const admission = hook('.claude/harness/scripts/harness-agent-admission.mjs', { hook_event_name: 'PreToolUse', tool_name: 'Agent', tool_use_id: 'toolu_resume', tool_input: { subagent_type: 'workflow_stage', resume: agent, prompt: 'harness-contract-resume' } });
  assert.equal(admission.status, 0, admission.stderr);
  const output = JSON.parse(admission.stdout).hookSpecificOutput;
  assert.equal(output.permissionDecision, 'allow', output.permissionDecisionReason);
  assert.match(output.updatedInput.prompt, /저장 매핑 누락/);
  assert.equal(await readFile(draft, 'utf8'), '# 데이터 계약\n');
  // The resumed worker fixes only its own proposal; the next stop must hand off a fresh review, even if its final JSON is unchanged.
  await writeFile(draft, '# 데이터 계약\n\n저장 매핑을 확정했다.\n');
  const resumedStop = hook('.harness/scripts/harness-agent-event.mjs', { hook_event_name: 'SubagentStop', agent_id: agent, agent_type: 'workflow_stage', last_assistant_message: result });
  assert.equal(resumedStop.status, 0, resumedStop.stderr);
  const resumedRecord = JSON.parse(await readFile(join(workspace, '.io/runtime/claude-dispatch/toolu_resume.json'), 'utf8'));
  assert.equal(resumedRecord.envelope?.status, 'review_dispatch_required', JSON.stringify(resumedRecord.envelope));
  for (const event of ['SubagentStart', 'SubagentStop']) {
    const review = hook('.harness/scripts/harness-agent-event.mjs', { hook_event_name: event, agent_id: 'independent-reviewer-two', agent_type: 'tactical_contract_reviewer', ...(event === 'SubagentStop' ? { last_assistant_message: JSON.stringify(await reviewLedger(workspace, id, { verdict: 'pass', findings: [] })) } : {}) });
    assert.equal(review.status, 0, review.stderr);
  }
  // The design consistency sweep runs after the contract review; a clean sweep lets the draft complete.
  for (const event of ['SubagentStart', 'SubagentStop']) {
    const sweep = hook('.harness/scripts/harness-agent-event.mjs', { hook_event_name: event, agent_id: 'design-sweep-reviewer', agent_type: 'design_consistency_reviewer', ...(event === 'SubagentStop' ? { last_assistant_message: JSON.stringify({ conflicts: [] }) } : {}) });
    assert.equal(sweep.status, 0, sweep.stderr);
  }
  const finished = flow.finishStage(started);
  assert.equal(finished.status, 0, finished.stderr || finished.stdout);
  assert.equal(JSON.parse(finished.stdout).status, 'completed');
  assert.equal(await readFile(join(workspace, 'docs/implementation', planSetId, 'data.md'), 'utf8'), '# 데이터 계약\n\n저장 매핑을 확정했다.\n');
});

test('Claude completion sends the worker of an unreviewed interface draft back to dispatch its own fresh reviewer (E2E finding 25)', async () => {
  const parent = join(tmpdir(), 'harness-claude-contract');
  await mkdir(parent, { recursive: true });
  const root = await mkdtemp(join(parent, 'claude-contract-dispatch-'));
  const put = async (path, value) => { await mkdir(dirname(path), { recursive: true }); await writeFile(path, value); };
  try {
    const id = 'tactical-data-one';
    await put(join(root, '.harness/harness.yaml'), 'agents:\n  provider: claude-code\n  claude-code:\n    high_performance_model: opus\n    high_performance_reasoning_effort: high\n');
    await put(join(root, '.harness/internal-skills/tactical-contract-review/GUIDE.md'), '---\nmodel_tier: high_performance\n---\n# review\n');
    await put(join(root, '.io/set/interface', id, 'input.json'), JSON.stringify({ execution_id: id, skill: 'interface', context: { plan_set_id: 'set' } }));
    const record = { tool_use_id: 'toolu_first', session_id: 'session', stage_id: 'interface', execution_id: id, agent_profile: 'workflow_stage', status: 'bound', agent_id: 'worker-1', repairs: 0 };
    await put(join(root, '.io/runtime/claude-dispatch/toolu_first.json'), JSON.stringify(record));
    const stub = `const action = process.argv[2];\nif (action === 'receive') console.log(JSON.stringify({status:'received'}));\nelse { console.log(JSON.stringify({status:'gate_error',gate:'tactical_contract_review',errors:[{reason:'MISSING'}]})); process.exitCode = 1; }\n`;
    await put(join(root, '.harness/scripts/harness-native-stage.mjs'), stub);
    const event = { hook_event_name: 'SubagentStop', cwd: root, session_id: 'session', agent_id: 'worker-1', last_assistant_message: '{"status":"completed"}' };
    const result = await finishStageWorker(event);
    // The D9 tool lock forbids the orchestrator this spawn, so the live worker runs the reviewer and submits again.
    assert.equal(result.recorded, undefined, JSON.stringify(result));
    assert.match(result.block, /Dispatch a fresh tactical_contract_reviewer subagent yourself/);
    assert.match(result.block, new RegExp(id));
    const saved = JSON.parse(await readFile(join(root, '.io/runtime/claude-dispatch/toolu_first.json')));
    assert.equal(saved.status, 'bound');
    assert.equal(saved.review_dispatches, 1);
    assert.equal(saved.repairs, 0);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('a tactical-design worker without a design review is sent back with the design output contract, counted as a review dispatch and exhausted after the cap', async () => {
  const parent = join(tmpdir(), 'harness-claude-contract');
  await mkdir(parent, { recursive: true });
  const root = await mkdtemp(join(parent, 'claude-design-dispatch-'));
  const put = async (path, value) => { await mkdir(dirname(path), { recursive: true }); await writeFile(path, value); };
  try {
    const id = 'tactical-design-one';
    await put(join(root, '.harness/harness.yaml'), 'agents:\n  provider: claude-code\n  claude-code:\n    high_performance_model: opus\n    high_performance_reasoning_effort: high\n');
    await put(join(root, '.harness/internal-skills/tactical-contract-review/GUIDE.md'), '---\nmodel_tier: high_performance\n---\n# review\n');
    await put(join(root, 'docs/specs/set/tactical-design.md'), '# d\n');
    await put(join(root, '.io/set/tactical-design', id, 'input.json'), JSON.stringify({ execution_id: id, skill: 'tactical-design', context: { plan_set_id: 'set', tactical_design_review_required: true, tactical_contract_review_ledger: true } }));
    const recordPath = join(root, '.io/runtime/claude-dispatch/toolu_first.json');
    const base = { tool_use_id: 'toolu_first', session_id: 'session', stage_id: 'tactical-design', execution_id: id, agent_profile: 'workflow_stage', status: 'bound', agent_id: 'worker-1', repairs: 0, review_dispatches: 0 };
    await put(recordPath, JSON.stringify(base));
    const stub = `const action = process.argv[2];\nif (action === 'receive') console.log(JSON.stringify({status:'received'}));\nelse { console.log(JSON.stringify({status:'gate_error',gate:'tactical_design_review',errors:[{reason:'MISSING'}]})); process.exitCode = 1; }\n`;
    await put(join(root, '.harness/scripts/harness-native-stage.mjs'), stub);
    const event = { hook_event_name: 'SubagentStop', cwd: root, session_id: 'session', agent_id: 'worker-1', last_assistant_message: '{"status":"completed"}' };
    const result = await finishStageWorker(event);
    assert.equal(result.recorded, undefined, JSON.stringify(result));
    assert.match(result.block, /Dispatch a fresh tactical_contract_reviewer subagent yourself/);
    assert.match(result.block, /design review/);
    assert.match(result.block, new RegExp(id));
    const saved = JSON.parse(await readFile(recordPath, 'utf8'));
    assert.equal(saved.status, 'bound');
    assert.equal(saved.review_dispatches, 1);
    assert.equal(saved.repairs, 0, 'a review re-dispatch does not use the worker repair budget');
    await writeFile(recordPath, JSON.stringify({ ...base, repairs: 2, review_dispatches: MAX_REVIEW_DISPATCHES }));
    const exhausted = await finishStageWorker(event);
    assert.ok(exhausted.recorded, JSON.stringify(exhausted));
    assert.equal(JSON.parse(await readFile(recordPath, 'utf8')).status, 'repair_exhausted');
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
