import test from 'node:test';
import assert from 'node:assert/strict';
import { ruleResultTemplate } from '../.harness/src/workflow/design-rule-check.mjs';

test('the rule result template has a slot for every rule and statement key', () => {
  const template = JSON.parse(ruleResultTemplate({ rule_ids: ['INV-01'], rule_statements: { 'INV-01': ['D3', 'D9'] } }));
  assert.equal(template.rules[0].id, 'INV-01');
  assert.deepEqual(Object.keys(template.rules[0].says), ['D3', 'D9']);
});
