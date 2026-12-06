import test from 'node:test';
import assert from 'node:assert/strict';
import { executionRejectionCount, formatErrorsText } from '../.harness/src/workflow/gate-rejection-clip.mjs';
import { formatErrorResult, gateErrorResult } from '../.harness/src/workflow/stage-cli.mjs';
import { MAX_WORKER_REPAIRS } from '../.harness/src/workflow/claude-stage-dispatch.mjs';
import { STAGE_CONTRACT, STAGE_CONTRACT_MARKER, injectStageContract } from '../.harness/src/installer/stage-contract.mjs';

test('rejections are counted per execution, history stays whole', () => {
  const rejections = [...Array(MAX_WORKER_REPAIRS + 2).fill({ execution_id: 'old' }), { execution_id: 'new' }];
  assert.equal(executionRejectionCount(rejections, 'new'), 1);
  assert.equal(executionRejectionCount(rejections, 'old'), MAX_WORKER_REPAIRS + 2);
  const base = { gate: 'g', executionId: 'new', stage: 's', errors: ['e'], feedbackPath: 'f' };
  assert.notEqual(gateErrorResult({ ...base, rejectionCount: 1 }).status, 'repair_exhausted');
  assert.equal(gateErrorResult({ ...base, rejectionCount: MAX_WORKER_REPAIRS + 1 }).status, 'repair_exhausted');
});

test('format errors share one clip and keep the Claude text shape', () => {
  const errors = Array.from({ length: 20 }, (_, i) => ({ path: `/k${i}`, rule: 'enum', expected: 'x'.repeat(700) }));
  errors[0] = { path: '/a', missing: true, expected: ['p', 'q'] };
  const text = formatErrorsText(errors);
  assert.equal(text.split('; ').length, 15);
  assert.ok(text.startsWith('/a: missing required key (expected ["p","q"]); /k1: enum (expected ' + 'x'.repeat(600) + '…)'));
  const result = formatErrorResult({ executionId: 'e', agentId: 'a', errors, schemaPath: 's', outputPath: 'o', verbose: false });
  assert.equal(result.errors.length, 15);
  assert.equal(result.errors_omitted, 5);
  assert.equal(result.errors_text, text);
});

test('Codex ticket profile drops Questions and documents only', () => {
  const marker = `x\n${STAGE_CONTRACT_MARKER}`;
  const ticket = injectStageContract(marker, { provider: 'codex', profile: 'tactical_implementation_agent' });
  const full = injectStageContract(marker, { provider: 'codex', profile: 'workflow_stage' });
  assert.ok(!ticket.includes('\n- Questions:') && !ticket.includes('- Stage documents:'));
  for (const label of ['Submit: pipe', 'receive_command', 'Read:', 'Status and code', 'Workspace:', 'Code research:', 'Gate rejection retry']) assert.ok(ticket.includes(label), label);
  assert.ok(full.includes('\n- Questions:') && full.includes('- Stage documents:') && full.includes(STAGE_CONTRACT));
  assert.ok(ticket.length < full.length);
});
