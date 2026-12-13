import test from 'node:test';
import assert from 'node:assert/strict';
import { canRetryLegacyPreflight } from '../.harness/src/workflow/preflight-recovery.mjs';

test('only the affected implementation block can retry after a successful preflight, once', () => {
  const base = {
    stageId: 'tactical-code', entry: { status: 'blocked', code: 'ENVIRONMENT_UNAVAILABLE' },
    pending: { stage_id: 'tactical-code', unblock: true, questions: [], summary: 'project_preparation_required: .harness/agents/execution.json' },
    input: { context: { plan_id: 'rag-index', plan_set_id: 'rag-set' } }, alreadyRetried: false,
    probeStatus: 0, probe: { valid: true, project_readiness: { status: 'pass' } },
  };
  assert.equal(canRetryLegacyPreflight(base), true);
  for (const changed of [
    { alreadyRetried: true }, { probeStatus: 1 }, { probe: { valid: false } },
    { pending: { ...base.pending, questions: [{ title: 'Decision' }] } },
    { pending: { ...base.pending, summary: 'database is unavailable' } },
    { stageId: 'interface' }, { input: { context: { plan_id: '../outside', plan_set_id: 'rag-set' } } },
  ]) assert.equal(canRetryLegacyPreflight({ ...base, ...changed }), false);
});
