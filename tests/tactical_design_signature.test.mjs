import test from 'node:test';
import assert from 'node:assert/strict';
import { designSignatureMismatches } from '../.harness/src/workflow/signature-check.mjs';
import { ruleResultTemplate } from '../.harness/src/workflow/design-rule-check.mjs';

const doc = (call) => ({ 'tactical-design.md': `| method | step |\n| --- | --- |\n| \`Scores.results(runId: RunId, caseId: CaseId) → Score\` | read |\n| flow | \`${call}\` |\n` });

test('a call with more arguments than the only declaration is reported; an abbreviated mention is not', () => {
  assert.ok(designSignatureMismatches(doc('Scores.results(runId, caseId, evidence)')).length > 0);
  assert.deepEqual(designSignatureMismatches(doc('Scores.results(runId)')), []);
  assert.deepEqual(designSignatureMismatches(doc('Scores.results(...)')), []);
});

test('the rule result template has a slot for every rule and statement key', () => {
  const template = JSON.parse(ruleResultTemplate({ rule_ids: ['INV-01'], rule_statements: { 'INV-01': ['D3', 'D9'] } }));
  assert.equal(template.rules[0].id, 'INV-01');
  assert.deepEqual(Object.keys(template.rules[0].says), ['D3', 'D9']);
});
