import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { ticketChecklist, evaluateChecklist, ticketDecision, checklistRejection } from '../.harness/src/workflow/ticket-checklist.mjs';

const TICKET = `# T1\n\n## 소유 규칙과 검증\n\n| 규칙 | 검증 테스트 |\n|---|---|\n| INV-1 | \`tests/a.test.mjs\` — runsA |\n\nAS-7 와 AS-8 를 구현한다.\n`;

function fixture({ tickets = null, withTest = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'checklist-'));
  spawnSync('git', ['init', '-q'], { cwd: root });
  mkdirSync(join(root, 'docs/plans/ps'), { recursive: true });
  mkdirSync(join(root, 'tests'), { recursive: true });
  writeFileSync(join(root, 'docs/plans/ps/T1.md'), TICKET);
  if (tickets) writeFileSync(join(root, 'docs/plans/ps/tickets.json'), JSON.stringify({ tickets }));
  if (withTest) writeFileSync(join(root, 'tests/a.test.mjs'), "test('runsA', () => {});\n");
  return root;
}
const base = (root) => ({ root, planSetId: 'ps', planId: 'T1' });

test('checklist uses tickets.json application_services and done_when', async () => {
  const root = fixture({ tickets: [{ id: 'T1', application_services: ['AS-1'], done_when: ['x', 'y'] }] });
  const { items } = await ticketChecklist(base(root));
  assert.deepEqual(items.map((i) => i.id), ['test:tests/a.test.mjs', 'as:AS-1', 'done_when:1', 'done_when:2']);
});

test('checklist falls back to AS ids of the ticket text for old plan sets', async () => {
  const { items } = await ticketChecklist(base(fixture()));
  assert.deepEqual(items.filter((i) => i.kind === 'as').map((i) => i.id), ['as:AS-7', 'as:AS-8']);
});

test('as items need reported files that changed inside own modules; done_when follows', async () => {
  const root = fixture({ tickets: [{ id: 'T1', application_services: ['AS-1'], done_when: ['x'] }] });
  const run = (progress, changedPaths, ownModules) => evaluateChecklist({ ...base(root), progress, changedPaths, ownModules });
  const state = (items) => Object.fromEntries(items.map((i) => [i.id, i.state]));
  // Without a ticket_progress report the ticket's own changed files are the evidence; with none, the item stays remaining.
  assert.deepEqual(state(await run([], ['src/a.mjs'], ['src'])), { 'test:tests/a.test.mjs': 'done', 'as:AS-1': 'done', 'done_when:1': 'done' });
  assert.deepEqual(state(await run([], ['lib/b.mjs'], ['src'])), { 'test:tests/a.test.mjs': 'done', 'as:AS-1': 'remaining', 'done_when:1': 'remaining' });
  const partial = await evaluateChecklist({ ...base(root), progress: [], changedPaths: ['src/a.mjs'], ownModules: ['src'], claimed: false });
  assert.equal(partial.find((i) => i.id === 'as:AS-1').state, 'remaining');
  assert.deepEqual(state(await run([], [], null)),{ 'test:tests/a.test.mjs': 'done', 'as:AS-1': 'remaining', 'done_when:1': 'remaining' });
  const ok = { ticket: 'T1', item: 'as:AS-1', state: 'done', files: ['src/a.mjs'] };
  const done = await run([ok], ['src/a.mjs'], ['src']);
  assert.deepEqual(state(done), { 'test:tests/a.test.mjs': 'done', 'as:AS-1': 'done', 'done_when:1': 'done' });
  assert.equal(done.at(-1).review, true);
  assert.equal((await run([ok], [], ['src'])).find((i) => i.id === 'as:AS-1').state, 'remaining');
  assert.equal((await run([ok], ['src/a.mjs'], ['lib'])).find((i) => i.id === 'as:AS-1').state, 'remaining');
});

test('a missing test file leaves the test item remaining', async () => {
  const root = fixture({ withTest: false, tickets: [{ id: 'T1', application_services: [], done_when: [] }] });
  const [item] = await evaluateChecklist({ ...base(root) });
  assert.equal(item.state, 'remaining');
  assert.match(item.missing, /does not exist/);
});

test('ticketDecision: completed with all items, deferred with blocker, otherwise rejected', () => {
  const done = [{ id: 'a', state: 'done' }];
  const left = [{ id: 'as:AS-1', state: 'remaining', missing: 'no files' }];
  assert.equal(ticketDecision({ ticket: 'T', completed: true, items: done }).ok, true);
  assert.equal(ticketDecision({ ticket: 'T', completed: true, items: left }).ok, false);
  assert.equal(ticketDecision({ ticket: 'T', completed: false, items: [], deferred: { ticket: 'T', owner_ticket: 'T0' } }).ok, true);
  assert.equal(ticketDecision({ ticket: 'T', completed: false, items: [], deferred: { ticket: 'T', dependency_gap: ' ' } }).ok, false);
  const dropped = ticketDecision({ ticket: 'T', completed: false, items: [] });
  assert.equal(dropped.ok, false);
  const { message } = checklistRejection([dropped, ticketDecision({ ticket: 'U', completed: true, items: left })]);
  assert.match(message, /T: not in completed_plan_ids/);
  assert.match(message, /U: as:AS-1 \(no files\)/);
});
