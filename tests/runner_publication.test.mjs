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
