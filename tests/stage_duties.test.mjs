import assert from 'node:assert/strict';
import test from 'node:test';
import { judgeConflictDuties, judgeFindingDuties, stageDuty } from '../.harness/src/workflow/stage-duties.mjs';

const finding = (over = {}) => ({ category: 'blocking', owner_stage: 'tactical-data', summary: 's', evidence: 'e', rationale: 'r', ...over });
const judge = (review) => { const { text, missing } = judgeFindingDuties(JSON.stringify(review)); return { review: JSON.parse(text), missing }; };

test('a duty belongs to the owner stage, also through its former section ids', () => {
  assert.ok(stageDuty('tactical-data', 'storage') && stageDuty('application-service', 'call-flow') && stageDuty('requirements-fix', 'rule-decided'));
  for (const [owner, duty] of [['tactical-data', 'data-kind'], ['tactical-design', 'storage'], ['tactical-design', 'toString'], ['nowhere', 'storage'], ['interface', undefined]]) assert.equal(stageDuty(owner, duty), null);
});

test('a finding with a duty keeps blocking in the shape the gates read; one without it becomes nonblocking', () => {
  const kept = judge({ verdict: 'revise', findings: [finding({ duty: 'storage' })] });
  assert.deepEqual([kept.review.verdict, kept.review.findings[0].category, Object.keys(kept.review.findings[0]).sort().join()], ['revise', 'blocking', 'category,evidence,owner_stage,rationale,summary']);
  const lost = judge({ verdict: 'revise', findings: [finding({ duty: 'field-type' })] });
  assert.deepEqual([lost.review.verdict, lost.review.findings[0].category, lost.missing], ['pass', 'nonblocking', ['s']]);
  assert.equal(judge({ verdict: 'revise', findings: [finding()], answers: [{ id: 'F1', status: 'open' }] }).review.verdict, 'revise');
  assert.deepEqual(judgeFindingDuties('no json'), { text: 'no json', missing: [] });
});

test('conflicts without a duty of the stage that must change are left out', () => {
  const { text, missing } = judgeConflictDuties(JSON.stringify({ conflicts: [{ id: 'c1', owner_stage: 'tactical-api', duty: 'external-contract' }, { id: 'c2' }] }));
  assert.deepEqual([JSON.parse(text).conflicts.map((c) => c.id), missing], [['c1'], ['c2']]);
});
