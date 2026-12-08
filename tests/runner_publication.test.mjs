import test from 'node:test';
import assert from 'node:assert/strict';
import { publicationDone, publicationApproved, migrateTrackerPublishStage, runPublication } from '../.harness/src/workflow/runner-publication.mjs';

const toTicket = { status: 'completed', code: 'OK', execution_id: 'tt-1' };

test('publication is done only for the current to-ticket execution', () => {
  assert.equal(publicationDone({ 'to-ticket': toTicket }), false);
  assert.equal(publicationDone({ 'to-ticket': { ...toTicket, publication: { status: 'completed', to_ticket_execution_id: 'tt-1' } } }), true);
  assert.equal(publicationDone({ 'to-ticket': { ...toTicket, publication: { status: 'completed', to_ticket_execution_id: 'old' } } }), false);
  assert.equal(publicationApproved({ 'to-ticket': { ...toTicket, publication: { status: 'approved', to_ticket_execution_id: 'tt-1' } } }), true);
});

test('legacy tracker-publish migrates into to-ticket publication', () => {
  const done = migrateTrackerPublishStage({ 'to-ticket': toTicket, 'tracker-publish': { status: 'completed', code: 'OK', published_issues: ['u'] } }, 'T');
  assert.equal(done['tracker-publish'], undefined);
  assert.equal(done['to-ticket'].publication.status, 'completed');
  assert.deepEqual(done['to-ticket'].publication.published_issues, ['u']);
  assert.equal(publicationDone(done), true);
  const pending = migrateTrackerPublishStage({ 'to-ticket': toTicket, 'tracker-publish': { status: 'running' } }, 'T');
  assert.equal(publicationApproved(pending), true);
  assert.equal(publicationDone(pending), false);
});

test('runPublication publishes each draft then activates', async () => {
  const calls = [];
  const out = await runPublication({ root: '/r', planSetId: 'ps', toTicketExecutionId: 'tt-1', now: () => 'T', deps: {
    preparePublicationDrafts: async () => [{ plan_id: '@parent' }, { plan_id: 'p1' }],
    updatePublication: async ({ planId, action }) => { calls.push([planId, action]); return { status: 'published' }; },
    activatePublication: async () => { calls.push(['activate']); return { published_issues: ['x'] }; },
  } });
  assert.equal(out.ok, true);
  assert.deepEqual(calls, [['@parent', 'publish'], ['p1', 'publish'], ['activate']]);
  assert.equal(out.record.status, 'completed');
  assert.equal(out.record.to_ticket_execution_id, 'tt-1');
  assert.ok(out.events.some((event) => event.type === 'publication_completed'));
});

test('runPublication in local-markdown mode records completion without publishing', async () => {
  const out = await runPublication({ root: '/r', planSetId: 'ps', toTicketExecutionId: 'tt-1', deps: {
    preparePublicationDrafts: async () => [],
    updatePublication: async () => { throw new Error('must not publish'); },
    activatePublication: async () => ({ published_issues: [] }),
  } });
  assert.equal(out.ok, true);
  assert.equal(out.record.status, 'completed');
});

test('runPublication failure returns a gate error', async () => {
  const out = await runPublication({ root: '/r', planSetId: 'ps', deps: {
    preparePublicationDrafts: async () => [{ plan_id: 'p1' }],
    updatePublication: async () => { throw new Error('gh auth'); },
  } });
  assert.equal(out.ok, false);
  assert.equal(out.gate_error.code, 'PUBLICATION_FAILED');
  assert.match(out.gate_error.why, /gh auth/);
  assert.ok(out.gate_error.fix);
});

import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveApproval } from '../.harness/src/workflow/answer-text.mjs';
import { legacyMergedStages } from '../.harness/src/workflow/worktree-stages.mjs';
import { recordPublicationApproval, publishAfterApproval } from '../.harness/src/workflow/runner-publication.mjs';

const doneTicket = { ...toTicket, finished_at: '2026-01-01T00:00:00.000Z' };
async function fixture(stages) {
  const root = await mkdtemp(join(tmpdir(), 'runner-pub-'));
  await mkdir(join(root, '.io/runtime/orchestrator'), { recursive: true });
  await writeFile(join(root, '.io/runtime/orchestrator/state.json'), JSON.stringify({ current_stage: 'to-ticket', stages }));
  return root;
}
const stored = async (root) => JSON.parse(await readFile(join(root, '.io/runtime/orchestrator/state.json'), 'utf8'));
const ok = { preparePublicationDrafts: async () => [{ plan_id: 'p1' }], updatePublication: async () => ({ status: 'published' }), activatePublication: async () => ({ published_issues: ['i1'] }) };

test('approval of a completed to-ticket targets publication, not a tracker-publish launch', () => {
  const target = resolveApproval({ current_stage: 'to-ticket', stages: { 'to-ticket': doneTicket } }, '승인');
  assert.equal(target.approval, 'publication');
  assert.equal(target.publication, true);
  assert.equal(target.stageId, 'to-ticket');
  assert.equal(target.since, doneTicket.finished_at);
  assert.equal(target.args, undefined);
});

test('approval reply then next publishes, then next continues', async () => {
  const root = await fixture({ 'to-ticket': doneTicket });
  await recordPublicationApproval(root, { answer: '승인', now: 'T' });
  let state = await stored(root);
  assert.equal(publicationApproved(state.stages), true);
  const first = await publishAfterApproval({ root, state, planSetId: 'ps', deps: ok });
  assert.equal(first.published, true);
  state = await stored(root);
  assert.equal(publicationDone(state.stages), true);
  assert.ok(state.stages['to-ticket'].publication.events.length);
  assert.equal(await publishAfterApproval({ root, state, planSetId: 'ps', deps: ok }), null);
});

test('publication failure becomes an ask carrying PUBLICATION_FAILED', async () => {
  const root = await fixture({ 'to-ticket': { ...doneTicket, publication: { status: 'approved', to_ticket_execution_id: 'tt-1' } } });
  const out = await publishAfterApproval({ root, state: await stored(root), planSetId: 'ps', deps: { ...ok, updatePublication: async () => { throw new Error('gh auth'); } } });
  assert.equal(out.kind, 'ask');
  assert.equal(out.code, 'PUBLICATION_FAILED');
  assert.equal(publicationDone((await stored(root)).stages), false);
});

test('local-markdown publication completes with no drafts', async () => {
  const root = await fixture({ 'to-ticket': { ...doneTicket, publication: { status: 'approved', to_ticket_execution_id: 'tt-1' } } });
  const out = await publishAfterApproval({ root, state: await stored(root), planSetId: 'ps', deps: { ...ok, preparePublicationDrafts: async () => [] } });
  assert.equal(out.published, true);
  assert.equal(publicationDone((await stored(root)).stages), true);
});

test('legacyMergedStages migrates a legacy tracker-publish entry', () => {
  const stages = legacyMergedStages({ 'to-ticket': toTicket, 'tracker-publish': { status: 'completed', code: 'OK' } });
  assert.equal(stages['tracker-publish'], undefined);
  assert.equal(publicationDone(stages), true);
});
