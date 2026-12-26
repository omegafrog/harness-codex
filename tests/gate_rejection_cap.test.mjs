import test from 'node:test';
import assert from 'node:assert/strict';
import { gateErrorResult } from '../.harness/src/workflow/stage-cli.mjs';
import { MAX_WORKER_REPAIRS } from '../.harness/src/workflow/claude-stage-dispatch.mjs';

const base = { gate: 'g', executionId: 'e1', stage: 's', instruction: 'x'.repeat(2000), outputPath: '/o', feedbackPath: '/f.json', retryInput: { feedback_path: '/f.json' } };

test('gate rejections past the repair cap end in repair_exhausted', () => {
  const out = gateErrorResult({ ...base, errors: ['bad'], rejectionCount: MAX_WORKER_REPAIRS + 1 });
  assert.equal(out.status, 'repair_exhausted');
  assert.equal(out.execution_id, 'e1');
  assert.equal(out.retry_input, undefined);
  // ADR-016 D10: next relaunches with the feedback; the envelope keeps the feedback path for it.
  assert.match(out.next, /harness\.mjs next: it relaunches the stage/);
  assert.equal(out.feedback_path, '/f.json');
});
