import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { composeFeedbackChain } from '../.harness/src/workflow/feedback-chain.mjs';
import { stageExecutionPaths } from '../.harness/src/workflow/session-output.mjs';

const root = mkdtempSync(join(tmpdir(), 'chain-'));
const store = (id, body) => { const p = stageExecutionPaths(root, id).files.feedback; mkdirSync(join(p, '..'), { recursive: true }); writeFileSync(p, JSON.stringify(body)); };

test('a chain blocked, failed, new attempt carries both earlier reasons and the union scope', async () => {
  store('s-1', { feedback: 'requirements judgment: INV-100 call wiring', inbound: 'requirements judgment: INV-100 call wiring', reopen_scope: { ids: ['INV-100'], reason: 'r' } });
  store('s-2', { feedback: 'rejected by the Harness gate: INV-100 must name a method', inbound: 'rejected by the Harness gate: INV-100 must name a method' });
  const entry = { execution_id: 's-2', status: 'failed', code: 'EXECUTION_ERROR', attempts: [{ execution_id: 's-1', status: 'blocked', code: 'DEPENDENCY_INCOMPLETE' }] };
  const out = await composeFeedbackChain({ root, entry, feedback: 'EX-46 summary', scope: { ids: ['EX-46'], reason: 'r' } });
  assert.match(out.feedback, /^EX-46 summary/);
  assert.match(out.feedback, /INV-100 call wiring/);
  assert.match(out.feedback, /INV-100 must name a method/);
  assert.deepEqual(out.scope.ids.sort(), ['EX-46', 'INV-100']);
});

test('a completed attempt resets the chain; duplicates are dropped; older text is trimmed with its path', async () => {
  const done = { execution_id: 's-1', status: 'completed', code: 'OK' };
  const entry = { execution_id: 's-2', status: 'failed', attempts: [done] };
  const reset = await composeFeedbackChain({ root, entry: { ...entry, attempts: [done, { execution_id: 's-3', status: 'blocked' }, done] , execution_id: 's-1', status: 'completed', code: 'OK' }, feedback: 'x', scope: null });
  assert.equal(reset.feedback, 'x');
  store('s-long', { feedback: 'L'.repeat(2000) });
  store('s-new', { feedback: 'new reason' });
  const out = await composeFeedbackChain({ root, feedback: 'x', scope: null, entry: { execution_id: 's-new', status: 'failed', attempts: [done, { execution_id: 's-long', status: 'failed' }, { execution_id: 's-dup', status: 'failed' }] } });
  assert.match(out.feedback, /new reason/);
  assert.match(out.feedback, /trimmed; full text in .*s-long\/feedback\.json/);
  assert.equal(out.scope, null);
});
