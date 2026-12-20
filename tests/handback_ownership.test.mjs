import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ownFindingHandbackErrors, staleFeedback } from '../.harness/src/workflow/stage-reopen.mjs';
import { writeExecutionInput } from '../.harness/src/workflow/execution-input.mjs';
import { tacticalContractSnapshot } from '../.harness/src/workflow/tactical-contract-review.mjs';
import { execFileSync } from 'node:child_process';

async function fixture(findings) {
  const root = await mkdtemp(join(tmpdir(), 'handback-'));
  execFileSync('git', ['init', '-q', root]);
  await mkdir(join(root, 'docs/specs/set'), { recursive: true });
  await writeFile(join(root, 'docs/specs/set/requirements.md'), 'req');
  execFileSync('git', ['-C', root, 'add', '.']);
  await writeExecutionInput(root, { execution_id: 'data', skill: 'tactical-design', context: { plan_set_id: 'set', tactical_contract_review_required: true, tactical_contract_review_ledger: true } }, 'set');
  const hash = await tacticalContractSnapshot({ root, planSetId: 'set', executionId: 'data' });
  await mkdir(join(root, '.io/runtime/executions/data'), { recursive: true });
  const base = { agent_id: 'a1', session_id: 's', agent_type: 'tactical_contract_reviewer', contract_snapshot: hash };
  const result = { verdict: 'revise', findings, checked: [{ id: 'AS-1', result: 'gap' }], traces: [] };
  const events = [{ ...base, event: 'SubagentStart', scope_mode: 'full', required_ids: ['AS-1'], requirement_ids: [], unchangeable_ids: [], shard: 1, shard_count: 1 }, { ...base, event: 'SubagentStop', provenance_verified: true, result: JSON.stringify(result) }];
  await writeFile(join(root, '.io/runtime/executions/data/subagents.jsonl'), events.map(JSON.stringify).join('\n') + '\n');
  return root;
}
const f = (owner_stage, text) => ({ category: 'blocking', owner_stage, summary: text, dependency_gap: text, evidence: 'e', rationale: 'r' });
const block = (gap, owner = 'requirements') => ({ status: 'blocked', code: 'DEPENDENCY_INCOMPLETE', result: { owner_stage: owner, dependency_gap: gap } });
const input = { execution_id: 'data', skill: 'tactical-design' };

test('refuses a handback of a finding the review assigned to the stage itself', async () => {
  const root = await fixture([f('application-service', 'AS-15 is not defined in tactical-design.md')]);
  const errors = await ownFindingHandbackErrors({ root, input, raw: block('requirements lacks AS-15') });
  assert.equal(errors?.length, 1);
  assert.equal(errors[0].path, '$.result.owner_stage');
  assert.match(errors[0].expected, /AS-15 to application-service/);
  assert.equal(await ownFindingHandbackErrors({ root, input, raw: block('unrelated AS-99') }), null);
  assert.equal(await ownFindingHandbackErrors({ root, input, raw: { ...block('AS-15'), status: 'completed' } }), null);
  assert.equal(await ownFindingHandbackErrors({ root, input, raw: block('AS-15', 'tactical-design') }), null);
});

test('allows the handback when the review also tagged the named owner', async () => {
  const root = await fixture([f('application-service', 'AS-15 missing'), f('requirements', 'AS-15 needs a requirement')]);
  assert.equal(await ownFindingHandbackErrors({ root, input, raw: block('AS-15') }), null);
});

test('staleFeedback carries the owner answer only when given', () => {
  const stale = { owner_stage: 'requirements', blocked_stage: 'tactical-design', reason: 'dependency' };
  const plain = staleFeedback('tactical-design', stale);
  assert.doesNotMatch(plain, /handed this gap back/);
  const withAnswer = staleFeedback('tactical-design', { ...stale, owner_answer: 'AS-15 is yours', handback_gap: 'AS-15 missing' });
  assert.ok(withAnswer.startsWith(plain));
  assert.match(withAnswer, /handed this gap back to requirements: AS-15 missing\nrequirements re-ran[^\n]*\nAS-15 is yours\n/);
});
