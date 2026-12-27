import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { invariantDecisionAssignment, invariantDecisionAssignmentText } from '../.harness/src/workflow/invariant-decision-assignment.mjs';
import { writeExecutionInput } from '../.harness/src/workflow/execution-input.mjs';
import { recordSectionCheck } from '../.harness/src/workflow/section-check-record.mjs';
import { fileURLToPath } from 'node:url';

test('the invariant decider gets the design documents and rule ids from Harness, not only from its caller', async () => {
  const root = await mkdtemp(join(tmpdir(), 'invariant-assignment-'));
  try {
    execFileSync('git', ['init', '-q', root]);
    await mkdir(join(root, 'docs/specs/set'), { recursive: true });
    await writeFile(join(root, 'docs/specs/set/requirements.md'), '# req\n- BIZ-01 ...\n- INV-10 x\n- INV-2 y\n- EX-03 z\n- BIZ-01 again\n');
    await writeFile(join(root, 'docs/specs/set/tactical-design.md'), '# design');
    await writeExecutionInput(root, { execution_id: 'td', skill: 'tactical-design', context: { plan_set_id: 'set' } }, 'set');
    const assignment = await invariantDecisionAssignment({ root, planSetId: 'set', executionId: 'td' });
    assert.deepEqual(assignment.rule_ids, ['EX-03', 'INV-2', 'INV-10']);
    assert.deepEqual(assignment.biz_ids, ['BIZ-01']);
    assert.equal(assignment.shard_count, 1);
    assert.ok(assignment.documents['docs/specs/set/requirements.md']);
    assert.ok(assignment.documents['docs/specs/set/tactical-design.md']);
    const text = invariantDecisionAssignmentText(assignment);
    assert.match(text, /not a gap/);
    assert.match(text, /INV-10/);
    assert.ok(assignment.locations.some((d) => d.path.endsWith('requirements.md') && d.ranges.some((r) => r.ids.includes('INV-10'))));
    assert.match(text, /Read only these line ranges/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

import { decisionShardCount, claimDecisionShard, decisionResultCheck, invariantDecisionCoverage, reusableDecisions, reusedDecisionsRef, ruleDigests, DECISION_SHARD_SIZE } from '../.harness/src/workflow/invariant-decision-assignment.mjs';
import { splitRequirements } from '../.harness/src/workflow/requirements-review.mjs';
const mk = mkdtemp; const mkd = mkdir; const wf = writeFile;
const j = join; const nt = test; const as = assert;

const ids = Array.from({ length: 45 }, (_, i) => `INV-${i + 1}`).concat(['BIZ-1', 'BIZ-2']);
nt('decision shard count ignores BIZ ids and is at least 1', () => {
  as.equal(DECISION_SHARD_SIZE, 20);
  as.equal(decisionShardCount(ids), 3);
  as.equal(decisionShardCount(['BIZ-1']), 1);
  as.equal(decisionShardCount(ids.slice(0, 20)), 1);
});
nt('parallel decider starts claim distinct shards, then re-claim an unfinished one', async () => {
  const session = await mk(j(tmpdir(), 'dec-'));
  const got = await Promise.all(['a', 'b', 'c'].map((agentId) => claimDecisionShard({ session, executionId: 'e', agentId, shardCount: 3 })));
  as.deepEqual([...got].sort(), [1, 2, 3]);
  const events = [1, 2, 3].map((k) => ({ agent_type: 'invariant_boundary_decider', event: 'SubagentStart', agent_id: `s${k}`, decision_shard: k }))
    .concat([{ agent_type: 'invariant_boundary_decider', event: 'SubagentStop', agent_id: 's1', decision_complete: true }, { agent_type: 'invariant_boundary_decider', event: 'SubagentStop', agent_id: 's3', decision_complete: false }]);
  as.equal(await claimDecisionShard({ session, executionId: 'e', agentId: 'd', shardCount: 3, events }), 3);
});
nt('decisionResultCheck', () => {
  const share = { rule_ids: ['INV-1', 'INV-2'], biz_ids: ['BIZ-1'] };
  const bad = JSON.stringify({ decisions: [], gaps: [{ rule_id: 'assessment_incomplete', owner_stage: 'tactical-design' }] });
  as.deepEqual(decisionResultCheck(bad, share), { complete: false, undecided: ['INV-1', 'INV-2'] });
  const ok = '```json\n' + JSON.stringify({ decisions: [{ rule_id: 'INV-1' }], gaps: [{ rule_id: 'INV-2', owner_stage: 'requirements' }] }) + '\n```';
  as.deepEqual(decisionResultCheck(ok, share), { complete: true, undecided: [] });
  as.equal(decisionResultCheck('not json', share).complete, false);
});
nt('invariantDecisionCoverage reads the latest start and complete stops', async () => {
  const session = await mk(j(tmpdir(), 'cov-'));
  await mkd(j(session, 'runtime/executions/e'), { recursive: true });
  const d = (o) => ({ agent_type: 'invariant_boundary_decider', ...o });
  const lines = [d({ event: 'SubagentStart', agent_id: 'a', decision_shard: 1, decision_shard_count: 2 }), d({ event: 'SubagentStart', agent_id: 'b', decision_shard: 2, decision_shard_count: 2 }),
    d({ event: 'SubagentStop', agent_id: 'a', decision_complete: true, undecided: [] }), d({ event: 'SubagentStop', agent_id: 'b', decision_complete: false, undecided: ['INV-30'] })];
  await wf(j(session, 'runtime/executions/e/subagents.jsonl'), lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  as.deepEqual(await invariantDecisionCoverage({ session, executionId: 'e' }), { started: true, shard_count: 2, missing: [2], undecided: { 2: ['INV-30'] } });
  as.equal((await invariantDecisionCoverage({ session, executionId: 'none' })).started, false);
});

nt('a changed acceptance criterion outdates only the rules it names; other rules keep their decisions', async () => {
  const root = await mk(j(tmpdir(), 'rule-reuse-'));
  execFileSync('git', ['init', '-q', root]);
  await mkd(j(root, 'docs/specs/set'), { recursive: true });
  const requirements = (criterion, history) => `# req\n### BIZ-01 chat\n- 업무 목적: chat\n- 업무 규칙:\n  - INV-01 one\n  - INV-02 two\n- 예외 시나리오:\n  - EX-01 retry\n- 완료 조건:\n  - AC-01 [INV-02]: ${criterion}\n- 출처·변경 이력:\n  - ${history}\n`;
  await wf(j(root, 'docs/specs/set/requirements.md'), requirements('old', 'first'));
  await writeExecutionInput(root, { execution_id: 'one', skill: 'tactical-design', context: { plan_set_id: 'set' } }, 'set');
  const before = await invariantDecisionAssignment({ root, planSetId: 'set', executionId: 'one' });
  const session = j(root, '.io');
  const d = (o) => ({ agent_type: 'invariant_boundary_decider', agent_id: 'a', ...o });
  await mkd(j(session, 'runtime/executions/one'), { recursive: true });
  await wf(j(session, 'runtime/executions/one/subagents.jsonl'), [
    d({ event: 'SubagentStart', decision_shard: 1, decision_shard_count: 1, decision_input_hash: before.input_hash, decision_rule_digests: before.digests }),
    d({ event: 'SubagentStop', decision_complete: true, recorded_at: '1', result: JSON.stringify({ decisions: [{ rule_id: 'INV-01' }, { rule_id: 'INV-02' }], gaps: [{ rule_id: 'EX-01', owner_stage: 'requirements' }] }) }),
  ].map((l) => JSON.stringify(l)).join('\n') + '\n');

  await wf(j(root, 'docs/specs/set/requirements.md'), requirements('new', 'second'));
  await writeExecutionInput(root, { execution_id: 'two', skill: 'tactical-design', context: { plan_set_id: 'set' } }, 'set');
  const next = await invariantDecisionAssignment({ root, planSetId: 'set', executionId: 'two' });
  const found = await reusableDecisions({ root, executionId: 'two', inputHash: next.input_hash, digests: next.digests });
  as.deepEqual(found.reused_rule_ids, ['EX-01', 'INV-01']);
  as.deepEqual(found.decisions, [{ rule_id: 'INV-01' }]);
  as.deepEqual(found.gaps.map((g) => g.rule_id), ['EX-01']);
  await mkd(j(session, 'runtime/executions/two'), { recursive: true });
  await wf(j(session, reusedDecisionsRef('two')), JSON.stringify(found));
  as.deepEqual((await invariantDecisionAssignment({ root, planSetId: 'set', executionId: 'two' })).rule_ids, ['INV-02']);
  // The worker then names a reused rule in domain-model: it is decided again.
  await wf(j(root, 'docs/specs/set/domain-model.md'), '| Chat | INV-01 |\n');
  as.deepEqual((await invariantDecisionAssignment({ root, planSetId: 'set', executionId: 'two' })).rule_ids, ['INV-01', 'INV-02']);
});

nt('a decider started before the domain-model self-check passes gets no rule', async () => {
  const root = await mk(join(tmpdir(), 'invariant-early-'));
  try {
    execFileSync('git', ['init', '-q', root]);
    await mkd(j(root, 'docs/specs/set'), { recursive: true });
    await wf(j(root, 'docs/specs/set/requirements.md'), '# req\n- INV-1 x\n');
    await wf(j(root, 'docs/specs/set/tactical-design.md'), '# design');
    await writeExecutionInput(root, { execution_id: 'td', skill: 'tactical-design', context: { plan_set_id: 'set' } }, 'set');
    const session = j(root, '.io');
    await mkd(session, { recursive: true });
    const hook = fileURLToPath(new URL('../.harness/scripts/harness-agent-event.mjs', import.meta.url));
    const start = (agentId) => execFileSync(process.execPath, [hook], {
      cwd: root, encoding: 'utf8', env: { ...process.env, HARNESS_STAGE_EXECUTION_ID: 'td', HARNESS_SESSION_DIR: session },
      input: JSON.stringify({ hook_event_name: 'SubagentStart', agent_id: agentId, agent_type: 'invariant_boundary_decider', session_id: 's', cwd: root }),
    });
    as.match(start('early'), /No rule is assigned to you/);
    await recordSectionCheck(root, 'td', 'domain-model');
    const late = start('late');
    as.doesNotMatch(late, /No rule is assigned to you/);
    as.match(late, /INV-1/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

nt('rule digests ignore review records and layout, but follow the rule text', () => {
  const combined = ({ rule = 'one', source = '질문 1', gap = '없음' } = {}) => `# req\n### BIZ-01 chat\n- 업무 목적: chat — 출처: ${source}\n- 업무 규칙:\n  - INV-01 ${rule} — 출처: ${source}\n  - INV-02 two\n\n| ID | 내용 |\n| --- | --- |\n| EX-01 | retry — 출처: ${source} |\n\n## 6. 점검\n### 6.5 업무 결정 점검\n- INV-01 확인\n### 6.6 빈틈 검토\n| INV-01 | ${gap} |\n## 7. 출처 기록\n| ID | 출처 |\n| --- | --- |\n| INV-01 | ${source} |\n`;
  const digests = (requirements) => ruleDigests({ requirements, domain: '', ids: ['INV-01', 'INV-02', 'EX-01'] });
  const before = digests(combined());
  const split = splitRequirements(combined()).requirements;
  as.doesNotMatch(split, /출처|6\.6/);
  as.deepEqual(digests(split), before);
  as.deepEqual(digests(combined().replace(/\n/g, '\r\n')), before);
  as.deepEqual(digests(combined({ source: '질문 9', gap: '새 빈틈 INV-02 EX-01' })), before);
  const changed = digests(combined({ rule: 'changed' }));
  as.notEqual(changed['INV-01'], before['INV-01']);
});
