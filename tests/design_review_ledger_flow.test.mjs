// The tactical-design review loop through the real subagent hook and the submission gate: one parallel round, one fix, one recheck.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { writeExecutionInput } from '../.harness/src/workflow/execution-input.mjs';
import { tacticalSubmissionGate } from '../.harness/src/workflow/tactical-submission-gate.mjs';
import { RULE_SHARD_RULES } from '../.harness/src/workflow/design-rule-check.mjs';
import { reviewStartPlan } from '../.harness/src/workflow/review-start-line.mjs';
import { reviewLedger } from './support/consumer-workflow.mjs';

const HOOK = join(process.cwd(), '.harness/scripts/harness-agent-event.mjs');
const DESIGN = 'docs/specs/set/tactical-design.md';
const context = { plan_set_id: 'set', tactical_design_review_required: true, tactical_contract_review_ledger: true };
const RULE = 'design_consistency_reviewer'; const CONTRACT = 'tactical_contract_reviewer';

async function setup() {
  const root = mkdtempSync(join(tmpdir(), 'design-flow-'));
  execFileSync('git', ['init', '-q', root]);
  for (const d of ['docs/specs/set', '.harness/internal-skills/tactical-contract-review/references']) mkdirSync(join(root, d), { recursive: true });
  writeFileSync(join(root, 'CONTEXT.md'), '# C\n');
  writeFileSync(join(root, 'docs/specs/set/requirements.md'), '# R\n\n## BIZ-01\n\n- BIZ-01 orders\n- INV-01 an order is saved once\n- INV-02 a failed order is kept\n');
  writeFileSync(join(root, DESIGN), '# D\n<!-- tactical-design: context-components-v1 -->\n## BC alpha\n\n| AS | 메서드 | 업무 | 호출 순서 | 트랜잭션 경계 | 사용 인터페이스 |\n| --- | --- | --- | --- | --- | --- |\n| AS-01 | OrderService.save | BIZ-01 | saves twice (INV-01). keeps a failed order (INV-02). logs the call. | t | - |\n');
  const hook = (id, name, agent, type, message) => {
    const out = spawnSync(process.execPath, [HOOK], { cwd: root, encoding: 'utf8', input: JSON.stringify({ hook_event_name: name, session_id: 's', agent_id: agent.id, agent_type: type, agent_transcript_path: agent.transcript, cwd: root, ...(message ? { last_assistant_message: message } : {}) }),
      env: { ...process.env, HARNESS_SESSION_DIR: join(root, '.io'), HARNESS_STAGE_EXECUTION_ID: id } });
    assert.equal(out.status, 0, out.stderr);
    return out.stdout ? JSON.parse(out.stdout) : null;
  };
  const records = (id) => readFileSync(join(root, `.io/runtime/executions/${id}/subagents.jsonl`), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  const f = {
    root, records,
    edit: (a, b) => { const t = readFileSync(join(root, DESIGN), 'utf8'); assert.ok(t.includes(a), a); writeFileSync(join(root, DESIGN), t.replace(a, b)); },
    execution: async (id) => { await writeExecutionInput(root, { execution_id: id, skill: 'tactical-design', context }, 'set'); mkdirSync(join(root, `.io/runtime/executions/${id}`), { recursive: true }); },
    start: (id, type) => {
      const agent = { id: randomUUID(), type }; const sessions = join(process.env.CODEX_HOME, 'sessions'); mkdirSync(sessions, { recursive: true });
      agent.transcript = join(sessions, `rollout-flow-${agent.id}.jsonl`);
      writeFileSync(agent.transcript, `${JSON.stringify({ type: 'session_meta', payload: { id: agent.id, cwd: root, parent_thread_id: 'p', source: { subagent: { thread_spawn: { parent_thread_id: 'p', depth: 2, agent_role: type } } } } })}\n`);
      agent.text = hook(id, 'SubagentStart', agent, type).hookSpecificOutput.additionalContext;
      agent.record = records(id).find((e) => e.agent_id === agent.id && e.event === 'SubagentStart');
      if (agent.record.range_bundle_path) {
        agent.bundle = readFileSync(agent.record.range_bundle_path, 'utf8');
        writeFileSync(agent.transcript, `${readFileSync(agent.transcript, 'utf8')}${JSON.stringify({ type: 'response_item', payload: { type: 'function_call', name: 'shell', arguments: JSON.stringify({ cmd: `cat ${agent.record.range_bundle_path}` }) } })}\n`);
      }
      return agent;
    },
    stop: (id, agent, reply) => { const out = hook(id, 'SubagentStop', agent, agent.type, JSON.stringify(reply)); assert.notEqual(out?.decision, 'block', out?.reason); },
    rules: (id, agent, conflict) => f.stop(id, agent, {
      rules: Object.entries(agent.record.rule_statements).map(([rule, keys]) => ({ id: rule, says: Object.fromEntries(keys.map((key) => [key, 'noted'])), differs: rule === conflict ? ['R/D: once vs twice'] : [], verdict: rule === conflict ? 'conflict' : 'same' })),
      conflicts: conflict ? [{ id: conflict, kind: 'contradiction', statements: [{ path: 'docs/specs/set/requirements.md', owner_stage: 'requirements', ref: 'R', quote: 'an order is saved once' }, { path: DESIGN, owner_stage: 'tactical-design', ref: agent.record.rule_statements[conflict][1], quote: 'saves twice' }] }] : [] }),
    contract: async (id, agent, findings = []) => f.stop(id, agent, await reviewLedger(root, id, { verdict: findings.length ? 'revise' : 'pass', findings })),
    recheck: (id, statuses) => {
      const agent = f.start(id, CONTRACT); assert.match(agent.text, /This is a recheck/);
      f.stop(id, agent, { verdict: Object.values(statuses).includes('open') ? 'revise' : 'pass', findings: [], answers: Object.entries(statuses).map(([key, status]) => ({ id: key, status, reason: 'r', evidence: `${DESIGN}:7` })) });
      return agent;
    },
    gate: async (id, raw = { status: 'completed', code: 'OK' }) => {
      for (const phase of ['early', 'review']) { const { rejection } = await tacticalSubmissionGate({ root, session: join(root, '.io'), planSetId: 'set', executionId: id, input: { skill: 'tactical-design', context }, raw, phase }); if (rejection) return rejection; }
      return null;
    },
    plan: (id) => reviewStartPlan({ root, planSetId: 'set', executionId: id, mode: 'design' }),
    done: () => rmSync(root, { recursive: true, force: true }),
  };
  await f.execution('E1');
  return f;
}
const finding = (owner_stage) => ({ category: 'blocking', owner_stage, summary: 'AS-01 has no failure result', evidence: `${DESIGN}:7`, rationale: 'AS-01 names no failure' });

test('both reviews run side by side; one fix and one recheck close a rule conflict and a contract finding together', async () => {
  const f = await setup();
  try {
    const rule = f.start('E1', RULE); const contract = f.start('E1', CONTRACT);
    assert.notEqual(rule.record.denied, true); assert.notEqual(contract.record.denied, true);
    f.rules('E1', rule, 'INV-01');
    await f.contract('E1', contract, [finding('application-service')]);
    // The fix is made without asking the gate first.
    f.edit('saves twice (INV-01).', 'saves once (INV-01), else returns SaveFailure.');
    assert.equal(f.start('E1', RULE).record.denied, true, 'no second rule check');
    assert.deepEqual((await f.plan('E1')).shardsToStart, [1]);
    const agent = f.recheck('E1', { F1: 'resolved', F2: 'resolved' });
    assert.match(agent.bundle, /requirement docs\/specs\/set\/requirements\.md:6: - INV-01/);
    assert.match(agent.bundle, /after .*saves once/);
    assert.doesNotMatch(agent.bundle, /requirement .*INV-02/, 'an untouched sentence of the same row is not judged again');
    assert.equal(await f.gate('E1'), null);
    assert.equal(f.start('E1', CONTRACT).record.denied, true);
  } finally { f.done(); }
});

test('nothing runs on unchanged findings; still open after one fix and recheck stops the loop', async () => {
  const f = await setup();
  try {
    f.rules('E1', f.start('E1', RULE), 'INV-01');
    await f.contract('E1', f.start('E1', CONTRACT));
    assert.match((await f.gate('E1')).errors[0].message, /RULE INV-01/);
    assert.equal(f.start('E1', CONTRACT).record.denied, true);
    f.edit('saves twice', 'saves again');
    f.recheck('E1', { F1: 'open' });
    assert.match((await f.gate('E1')).errors[0].message, /no third round[\s\S]*USER_DECISION_REQUIRED/);
    assert.equal(f.start('E1', CONTRACT).record.denied, true);
    assert.equal(await f.gate('E1', { status: 'action_required', code: 'USER_DECISION_REQUIRED' }), null);
  } finally { f.done(); }
});

test('a requirements finding ends the round as blocked; the next execution reviews only what no longer fits', async () => {
  const f = await setup();
  try {
    f.rules('E1', f.start('E1', RULE));
    await f.contract('E1', f.start('E1', CONTRACT), [finding('requirements')]);
    assert.match((await f.gate('E1')).errors[0].message, /upstream stage/);
    assert.equal(f.start('E1', CONTRACT).record.denied, true);
    assert.equal(await f.gate('E1', { status: 'blocked', code: 'DEPENDENCY_INCOMPLETE' }), null);
    await f.execution('E2');
    const plan = await f.plan('E2');
    assert.equal(plan.ruleCheckPending, 0, 'judged rules are kept');
    assert.deepEqual(plan.shardsToStart, [1]);
  } finally { f.done(); }
});

test('a disputed finding gets one recheck without an edit', async () => {
  const f = await setup();
  try {
    f.rules('E1', f.start('E1', RULE));
    await f.contract('E1', f.start('E1', CONTRACT), [finding('requirements')]);
    const command = /review-ledger\.mjs (dispute .*?) --finding/.exec((await f.gate('E1')).errors[0].message)[1].split(' ');
    const out = spawnSync(process.execPath, [join(process.cwd(), '.harness/src/workflow/review-ledger.mjs'), ...command, '--finding', 'F1', '--reason', 'the user decided it', '--evidence', `${DESIGN}:7`], { cwd: f.root, encoding: 'utf8' });
    assert.equal(out.status, 0, out.stderr);
    assert.match(f.recheck('E1', { F1: 'resolved' }).bundle, /disputed by the coordinator: the user decided it/);
    assert.equal(await f.gate('E1'), null);
  } finally { f.done(); }
});

test('rules the first round left unjudged do not cost a second full review: each is judged once and joins the ledger', async () => {
  const f = await setup();
  try {
    // The draft touches more rules than one reviewer takes, the worker was told to start one rule reviewer.
    const more = Array.from({ length: RULE_SHARD_RULES + 1 }, (_, n) => `INV-${n + 10}`);
    const requirements = join(f.root, 'docs/specs/set/requirements.md');
    writeFileSync(requirements, `${readFileSync(requirements, 'utf8')}${more.map((id) => `- ${id} rule ${id} holds\n`).join('')}`);
    f.edit('logs the call.', `logs the call. ${more.map((id) => `keeps ${id}.`).join(' ')}`);
    const contract = f.start('E1', CONTRACT); const rule = f.start('E1', RULE);
    assert.ok(Object.keys(rule.record.rule_statements).length <= RULE_SHARD_RULES);
    f.rules('E1', rule);
    await f.contract('E1', contract, [finding('application-service')]);
    const plan = await f.plan('E1');
    assert.deepEqual([plan.ruleCheckPending, plan.shardsToStart], [1, []]);
    assert.match((await f.gate('E1')).errors[0].message, /Rules not judged yet: .*INV-\d+/);
    // The worker fixes first and starts both kinds: the contract reviewer gets the changed lines, the rule reviewer only the rest.
    f.edit('saves twice (INV-01).', 'saves once (INV-01), else returns SaveFailure.');
    const rest = f.start('E1', RULE);
    assert.ok(!rest.record.denied);
    assert.deepEqual(Object.keys(rest.record.rule_statements).filter((id) => rule.record.rule_statements[id]), []);
    f.recheck('E1', { F1: 'resolved' });
    f.rules('E1', rest);
    assert.equal(await f.gate('E1'), null);
    assert.equal(f.start('E1', RULE).record.denied, true, 'every rule was judged once');
  } finally { f.done(); }
});

test('a contract review that ends before the rule check opens the ledger; a later rule conflict joins it', async () => {
  const f = await setup();
  try {
    const contract = f.start('E1', CONTRACT); const rule = f.start('E1', RULE);
    await f.contract('E1', contract);
    f.rules('E1', rule, 'INV-01');
    assert.match((await f.gate('E1')).errors[0].message, /RULE INV-01/);
    f.edit('saves twice', 'saves once');
    f.recheck('E1', { F1: 'resolved' });
    assert.equal(await f.gate('E1'), null);
  } finally { f.done(); }
});
