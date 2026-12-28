import assert from 'node:assert/strict';
import test from 'node:test';
import { reviewStartText } from '../.harness/src/workflow/review-start-line.mjs';

test('rule check and contract review start together with exact counts', () => {
  const text = reviewStartText({ ruleCheckPending: 2, shardsToStart: [1, 3, 4] });
  assert.match(text, /^Start exactly 2 design_consistency_reviewers and exactly 3 tactical_contract_reviewers \(review shards 1, 3, 4;/);
  assert.match(text, /together as one review round and start no more\. Wait until all of them stop/);
});

test('single reviewer is singular and nothing needed says submit again', () => {
  assert.match(reviewStartText({ ruleCheckPending: 0, shardsToStart: [2] }), /^Start exactly 1 tactical_contract_reviewer \(review shard 2;.*in parallel and start no more/);
  assert.match(reviewStartText({ ruleCheckPending: 0, shardsToStart: [] }), /No reviewer is needed; submit/);
});
