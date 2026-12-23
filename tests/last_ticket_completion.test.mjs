import './support/trusted-codex-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { lastTicketApproved, recordLastTicketApproval, runLastTicketCompletion } from '../.harness/src/workflow/last-ticket-completion.mjs';
import { completeLastTicket } from '../.harness/src/workflow/last-ticket-next.mjs';

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'last-ticket-'));
  const directory = join(root, '.io/runtime/orchestrator');
  await mkdir(directory, { recursive: true });
  const state = { schema_version: 1, current_stage: 'tactical-code', stages: { 'tactical-code': { status: 'completed', code: 'OK', execution_id: 'e1' } } };
  await writeFile(join(directory, 'state.json'), JSON.stringify(state));
  const read = async () => JSON.parse(await readFile(join(directory, 'state.json'), 'utf8'));
  return { root, read };
}
const none = () => '';
const noFrontend = () => [];
const start = () => ({ record: { worktree_id: 'w1' }, base: 'a'.repeat(40) });
const harness = (root, deps, store = { pending: null }) => ({
  root, pending: store.pending, resolveCommandContext: () => ({ plan_set_id: 'ps' }), deps: { nextReady: none, readyFrontend: noFrontend, start, ...deps },
  ask: (p) => { store.pending = { ...p, asked_at: 'x' }; return { kind: 'ask', ...store.pending }; },
  recover: (code, why, next) => ({ kind: 'recover', code, why, next }),
});

test('the approval is recorded in state through the event log with the verbatim answer, and only for that execution', async () => {
  const { root, read } = await fixture();
  assert.equal(lastTicketApproved((await read()).stages['tactical-code']), false);
  await recordLastTicketApproval(root, { answer: '승인합니다' });
  const entry = (await read()).stages['tactical-code'];
  assert.equal(entry.completion_approval.approval_answer, '승인합니다');
  assert.equal(lastTicketApproved(entry), true);
  assert.equal(lastTicketApproved({ ...entry, execution_id: 'e2' }), false);
  assert.match(await readFile(join(root, '.io/runtime/orchestrator/events.jsonl'), 'utf8'), /last_ticket_approved/);
});

test('without a recorded approval the completion check is not due', async () => {
  const { root, read } = await fixture();
  assert.equal(await runLastTicketCompletion({ root, state: await read(), planSetId: 'ps', deps: { nextReady: none, readyFrontend: noFrontend } }), null);
});

test('an approved last ticket runs the completion gate and a pass is done, with no re-ask', async () => {
  const { root, read } = await fixture();
  await recordLastTicketApproval(root, { answer: 'ok' });
  const calls = [];
  const out = await completeLastTicket(harness(root, { completeWorkflow: async (o) => { calls.push(o); return { verdict: { status: 'pass' }, evidence_path: '/e.jsonl' }; } }) && { ...harness(root, { completeWorkflow: async (o) => { calls.push(o); return { verdict: { status: 'pass' }, evidence_path: '/e.jsonl' }; } }), state: await read() });
  assert.equal(out.kind, 'done');
  assert.equal(out.completion, '/e.jsonl');
  assert.deepEqual([calls[0].workflow_id, calls[0].worktree_id, calls[0].final_workflow, calls[0].base_ref], ['tactical-to-code', 'w1', true, 'a'.repeat(40)]);
});

test('a failed gate asks with the failed checks and the next call returns the same ask without rerunning', async () => {
  const { root, read } = await fixture();
  await recordLastTicketApproval(root, { answer: 'ok' });
  let runs = 0;
  const store = { pending: null };
  const completeWorkflow = async () => { runs += 1; return { verdict: { status: 'fail', checks: [{ id: 'tests', status: 'fail', reason: 'e2e missing' }, { id: 'tracker_sync', status: 'pass' }] }, evidence_path: '/e.jsonl' }; };
  const first = await completeLastTicket({ ...harness(root, { completeWorkflow }, store), state: await read() });
  assert.equal(first.kind, 'ask');
  assert.match(first.summary, /tests: e2e missing/);
  assert.doesNotMatch(first.summary, /tracker_sync/);
  const second = await completeLastTicket({ ...harness(root, { completeWorkflow }, store), state: await read() });
  assert.equal(second.kind, 'ask');
  assert.equal(second.asked_at, first.asked_at);
  assert.equal(runs, 1);
  store.pending = null; // a reply clears the ask: the check is retried
  await completeLastTicket({ ...harness(root, { completeWorkflow }, store), state: await read() });
  assert.equal(runs, 2);
});

test('a thrown error recovers and is never done', async () => {
  const { root, read } = await fixture();
  await recordLastTicketApproval(root, { answer: 'ok' });
  const out = await completeLastTicket({ ...harness(root, { completeWorkflow: async () => { throw new Error('boom'); } }), state: await read() });
  assert.equal(out.kind, 'recover');
  assert.match(out.why, /boom/);
});

test('a ready ticket still left means no completion check', async () => {
  const { root, read } = await fixture();
  await recordLastTicketApproval(root, { answer: 'ok' });
  assert.equal(await completeLastTicket({ ...harness(root, { nextReady: () => 'p1' }), state: await read() }), null);
});
