import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { assertTicketReviews, claimPlanTicketShard, pendingTicketsMessage, planTicketShards, recordPlanTicketReview, ticketInputs, ticketReviewStatus } from '../.harness/src/workflow/plan-ticket-review.mjs';
import { sessionOutputPath } from '../.harness/src/workflow/session-output.mjs';

const plan = (id, size = 100, sha = id) => ({ id, path: `docs/plans/demo/${id}.md`, body: 'x'.repeat(size), sha256: sha });
const snap = (plans, design = 'd1') => ({
  plan_set_id: 'demo', base: 'docs/plans/demo', design_paths: ['docs/specs/demo/requirements.md'], plans,
  inputs: { 'docs/plans/demo/plans.md': 'p', 'docs/specs/demo/requirements.md': design, ...Object.fromEntries(plans.map((p) => [p.path, p.sha256])) },
});

test('shards pack tickets by bytes and count, deterministically', () => {
  const s = snap([plan('T-1', 15000), plan('T-2', 15000), plan('T-3', 15000), plan('T-4', 100), plan('T-5', 100), plan('T-6', 100), plan('T-7', 100), plan('T-8', 50000)]);
  const ids = s.plans.map((p) => p.id);
  const shards = planTicketShards(s, ids);
  assert.deepEqual(shards, [['T-1', 'T-2'], ['T-3', 'T-4', 'T-5', 'T-6'], ['T-7'], ['T-8']]);
  assert.deepEqual(planTicketShards(s, [...ids].reverse()), shards);
  assert.deepEqual(planTicketShards(s, ['T-8']), [['T-8']]);
});

test('claims give distinct shards, then re-claim the first still pending', async () => {
  const session = await mkdtemp(join(tmpdir(), 'pts-'));
  const shards = [['T-1'], ['T-2']];
  assert.equal(await claimPlanTicketShard({ session, executionId: 'e', agentId: 'a', shards, key: 'k' }), 1);
  assert.equal(await claimPlanTicketShard({ session, executionId: 'e', agentId: 'b', shards, key: 'k' }), 2);
  assert.equal(await claimPlanTicketShard({ session, executionId: 'e', agentId: 'c', shards, key: 'k', stillPending: ['T-2'] }), 2);
});

test('results are valid per ticket inputs and stop handling splits findings', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ptr-'));
  const s = snap([plan('T-1'), plan('T-2')]);
  const start = { tickets: ['T-1', 'T-2'], ticket_inputs: { 'T-1': ticketInputs(s, 'T-1'), 'T-2': ticketInputs(s, 'T-2') } };
  assert.deepEqual((await ticketReviewStatus({ root, snapshot: s })).pending, ['T-1', 'T-2']);
  const text = JSON.stringify({ verdict: 'revise', findings: [{ ticket: 'T-2', severity: 'major', description: 'd', evidence: 'e' }, { ticket: 'T-1', severity: 'minor', description: 'm', evidence: 'e' }] });
  assert.equal(await recordPlanTicketReview({ root, planSetId: 'demo', executionId: 'e', start, resultText: text, agentId: 'a' }), true);
  let status = await ticketReviewStatus({ root, snapshot: s });
  assert.deepEqual(status.reviewed.map((r) => [r.ticket, r.verdict]), [['T-1', 'pass'], ['T-2', 'revise']]);
  // a plans.md change invalidates nothing
  const noPlans = snap([plan('T-1'), plan('T-2')]); noPlans.inputs['docs/plans/demo/plans.md'] = 'changed';
  assert.deepEqual((await ticketReviewStatus({ root, snapshot: noPlans })).pending, []);
  // a ticket change invalidates only that ticket
  assert.deepEqual((await ticketReviewStatus({ root, snapshot: snap([plan('T-1'), plan('T-2', 100, 'new')]) })).pending, ['T-2']);
  // a design change invalidates all
  assert.deepEqual((await ticketReviewStatus({ root, snapshot: snap([plan('T-1'), plan('T-2')], 'd2') })).pending, ['T-1', 'T-2']);
  // incomplete counts up without validating
  const s2 = snap([plan('T-1', 100, 'z')]);
  const start2 = { tickets: ['T-1'], ticket_inputs: { 'T-1': ticketInputs(s2, 'T-1') } };
  for (let i = 0; i < 2; i += 1) assert.equal(await recordPlanTicketReview({ root, planSetId: 'demo', executionId: 'e', start: start2, resultText: 'not json', agentId: 'a' }), false);
  const file = JSON.parse(await readFile(sessionOutputPath(root, 'runtime/reviews/plan-demo-tickets/T-1.json', { create: false }), 'utf8'));
  assert.equal(file.incomplete_count, 2);
  status = await ticketReviewStatus({ root, snapshot: s2 });
  assert.deepEqual(status.pending, ['T-1']);
  await assert.rejects(assertTicketReviews({ root, snapshot: s2 }), (e) => /Start 1 plan_ticket_reviewer helpers in parallel/.test(e.message) && /Pending tickets: T-1\./.test(e.message) && /could not finish twice/.test(e.message));
});

test('pending message lists reviewed tickets', () => {
  assert.match(pendingTicketsMessage({ reviewed: [{ ticket: 'T-1' }], pending: ['T-2'], incomplete: {} }, 1), /unchanged inputs: T-1\)/);
});
