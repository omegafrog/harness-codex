import assert from 'node:assert/strict';
import test from 'node:test';
import { frontendTicketRoute } from '../.harness/src/workflow/frontend-ticket-route.mjs';

const ok = (id) => ({ status: 'completed', code: 'OK', result_ref: 'r', execution_id: id });
const plans = (map) => (stage) => map[stage] ?? null;

test('no ready frontend ticket gives no route', () => {
  assert.equal(frontendTicketRoute({ state: { stages: {} }, readyFrontend: [], planOf: plans({}) }), null);
});

test('frontend ticket goes brief, implementation, visual review, then tactical-code', () => {
  const stages = { 'tactical-code': ok('t') };
  const route = () => frontendTicketRoute({ state: { stages }, readyFrontend: ['T-1', 'T-2'], planOf: plans({ 'frontend-implementation': 'T-1', 'frontend-visual-review': 'T-1' }) });
  assert.equal(route().stageId, 'frontend-design-brief');
  stages['frontend-design-brief'] = ok('b');
  assert.deepEqual(route(), { stageId: 'frontend-implementation', args: ['--plan', 'T-1'], plan: 'T-1' });
  stages['frontend-implementation'] = ok('i');
  assert.deepEqual(route().args, ['--plan', 'T-1']);
  assert.equal(route().stageId, 'frontend-visual-review');
  stages['frontend-visual-review'] = ok('v');
  assert.deepEqual(route(), { stageId: 'tactical-code', args: ['--plan', 'T-1'], plan: 'T-1' });
});

test('stage results of another ticket do not count', () => {
  const stages = { 'frontend-design-brief': ok('b'), 'frontend-implementation': ok('i'), 'frontend-visual-review': ok('v') };
  const route = frontendTicketRoute({ state: { stages }, readyFrontend: ['T-2'], planOf: plans({ 'frontend-implementation': 'T-1', 'frontend-visual-review': 'T-1' }) });
  assert.equal(route.stageId, 'frontend-implementation');
  stages['frontend-visual-review'] = { status: 'failed', code: 'X', result_ref: 'r' };
  assert.equal(frontendTicketRoute({ state: { stages }, readyFrontend: ['T-1'], planOf: plans({ 'frontend-implementation': 'T-1' }) }).stageId, 'frontend-visual-review');
});
