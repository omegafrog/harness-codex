import assert from 'node:assert/strict';
import test from 'node:test';
import { reviewStartText } from '../.harness/src/workflow/review-start-line.mjs';

test('rule check first, then exact contract reviewer count', () => {
  const text = reviewStartText({ ruleCheckPending: 2, shardsToStart: [1, 3, 4] });
  assert.match(text, /^First start exactly 2 design_consistency_reviewers/);
  assert.match(text, /then start exactly 3 tactical_contract_reviewers in parallel \(review shards 1, 3, 4;/);
  assert.match(text, /start no more\.$/);
});

test('single reviewer is singular and nothing needed says submit again', () => {
  assert.match(reviewStartText({ ruleCheckPending: 0, shardsToStart: [2] }), /^Start exactly 1 tactical_contract_reviewer in parallel \(review shard 2;/);
  assert.match(reviewStartText({ ruleCheckPending: 0, shardsToStart: [] }), /No reviewer is needed; submit/);
});
