import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { reopenFeedback } from '../.harness/src/workflow/stage-reopen.mjs';

test('owner rerun feedback tells the owner to keep uncommitted partial changes', () => {
  const text = reopenFeedback({ ownerStage: 'tactical-code', blockedStage: 'tactical-code', blockedExecutionId: 'e1', gap: 'g', rerunOrder: ['tactical-code'] });
  assert.match(text, /uncommitted partial changes already in the workspace, keep them and complete the missing parts/);
});

test('retryFailedResult adds the handback hint for tactical-code only', () => {
  const src = readFileSync(new URL('../.harness/scripts/harness.mjs', import.meta.url), 'utf8');
  assert.match(src, /retryHint = \(stageId\) => canonicalStageId\(stageId\) === 'tactical-code' \? TACTICAL_RETRY_HINT : ''/);
  assert.match(src, /repair the cause before returning\.\$\{retryHint\(stageId\)\}/);
});
