import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { ticketChecklist, evaluateChecklist, ticketDecision, checklistRejection } from '../.harness/src/workflow/ticket-checklist.mjs';
import { handbackFindings, settledFindings } from '../.harness/src/workflow/handback-gaps.mjs';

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
  // Without an exact entry Harness derives the evidence from the ticket's changed files inside its modules.
  assert.deepEqual(state(await run([], ['src/a.mjs'], ['src'])), { 'test:tests/a.test.mjs': 'done', 'as:AS-1': 'done', 'done_when:1': 'done' });
  assert.equal((await run([], ['lib/a.mjs'], ['src'])).find((i) => i.id === 'as:AS-1').state, 'remaining');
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

test('what the worker reports as remaining stays remaining, also for an item the checklist does not hold', async () => {
  const root = fixture({ tickets: [{ id: 'T1', application_services: ['AS-1'], done_when: ['x'] }] });
  const items = await evaluateChecklist({ ...base(root), changedPaths: ['src/a.mjs'], progress: [
    { ticket: 'T1', item: 'as:AS-1', state: 'done', files: ['src/a.mjs'] },
    { ticket: 'T1', item: 'test:tests/other.test.py', state: 'remaining', files: [], notes: 'pytest missing' },
    { ticket: 'T2', item: 'as:AS-9', state: 'remaining', files: [] }] });
  assert.deepEqual(items.filter((i) => i.state === 'remaining').map((i) => i.id), ['test:tests/other.test.py', 'done_when:1']);
  assert.match(items.find((i) => i.kind === 'reported').missing, /pytest missing/);
});

test('files of an earlier commit of the ticket, or existing code explained in notes, are evidence', async () => {
  const root = fixture({ tickets: [{ id: 'T1', application_services: ['AS-1'], done_when: [] }] });
  mkdirSync(join(root, 'src'));
  writeFileSync(join(root, 'src/other.mjs'), '');
  spawnSync('git', ['add', '-A'], { cwd: root });
  spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'x'], { cwd: root });
  const as = async (file, extra) => (await evaluateChecklist({ ...base(root), progress: [{ ticket: 'T1', item: 'as:AS-1', state: 'done', files: [file], ...extra.entry }], earlierPaths: extra.earlier || [] })).find((i) => i.id === 'as:AS-1').state;
  assert.equal(await as('src/old.mjs', { earlier: ['src/old.mjs'] }), 'done');
  assert.equal(await as('src/other.mjs', {}), 'remaining');
  assert.equal(await as('src/other.mjs', { entry: { notes: 'T0 already implements it' } }), 'done');
  assert.equal(await as('src/none.mjs', { entry: { notes: 'x' } }), 'remaining');
});

test('a method the ticket names must exist in the code, or be reported under its real name', async () => {
  const root = fixture({ tickets: [{ id: 'T1', application_services: [], done_when: [] }] });
  writeFileSync(join(root, 'docs/plans/ps/T1.md'), `${TICKET}\nSourcePort에 readPages(input.id)와 SourcePort.readOriginal을 추가한다.\n`);
  mkdirSync(join(root, 'src'));
  writeFileSync(join(root, 'src/a.mjs'), 'readOriginal();\n');
  const missing = async (progress = [], claimed = true) => (await evaluateChecklist({ ...base(root), progress, claimed })).filter((i) => i.kind === 'name').map((i) => i.id);
  assert.deepEqual(await missing(), ['name:readPages']);
  assert.deepEqual(await missing([], false), []);
  assert.deepEqual(await missing([{ ticket: 'T1', item: 'name:readPages', state: 'done', files: ['src/a.mjs'], notes: 'loadPages' }]), ['name:readPages'], 'the named file does not hold that name');
  writeFileSync(join(root, 'src/a.mjs'), 'readOriginal(); loadPages();\n');
  const report = (notes, files = ['src/a.mjs']) => [{ ticket: 'T1', item: 'name:readPages', state: 'done', files, notes }];
  assert.deepEqual(await missing(report('loadPages로 구현했다')), []);
  assert.deepEqual(await missing(report('다음 실행에서 구현한다')), ['name:readPages']);
  writeFileSync(join(root, 'docs/plans/ps/rag-later.md'), 'SourcePort.readPages를 추가한다.\n');
  assert.deepEqual(await missing(report('rag-later가 구현한다', [])), []);
  writeFileSync(join(root, 'src/b.mjs'), 'readPages();\n');
  assert.deepEqual(await missing(), []);
});

test('handed-back findings come from the blocked result: its own gap, or the entries naming this owner', () => {
  const blocked = { result: { owner_ticket: 'idx', dependency_gap: 'idx: Service.prepare rejects a draft. The version is a number.\n- No failure reason is stored.', other_dependency_gaps: [{ owner_ticket: 'other', gap: 'not mine' }] } };
  assert.deepEqual(handbackFindings(blocked, 'idx'), [
    { id: 'gap:1', text: 'Service.prepare rejects a draft.' },
    { id: 'gap:2', text: 'The version is a number.' },
    { id: 'gap:3', text: 'No failure reason is stored.' },
  ]);
  assert.deepEqual(handbackFindings(blocked, 'other'), [{ id: 'gap:1', text: 'not mine' }]);
  assert.deepEqual(handbackFindings(blocked, 'nobody'), []);
  assert.deepEqual(handbackFindings(null, 'idx'), []);
});

test('a handed-back finding needs its own report with a test this run changed', async () => {
  const root = fixture({ tickets: [{ id: 'T1', application_services: [], done_when: [] }] });
  const findings = [{ id: 'gap:1', text: 'prepare rejects a draft' }];
  const gap = async (report, thisRunPaths) => (await evaluateChecklist({ ...base(root), findings, progress: report ? [{ ticket: 'T1', item: 'gap:1', ...report }] : [], changedPaths: ['src/a.mjs', 'tests/a.test.mjs'], thisRunPaths })).filter((i) => i.id === 'gap:1');
  const both = { state: 'done', files: ['src/a.mjs', 'tests/a.test.mjs'] };
  assert.equal((await gap(both, ['src/a.mjs', 'tests/a.test.mjs']))[0].state, 'done');
  assert.match((await gap(null, []))[0].missing, /prepare rejects a draft — not reported/);
  assert.equal((await gap({ ...both, notes: 'already implemented' }, []))[0].state, 'remaining', 'files of an earlier run prove nothing');
  assert.equal((await gap({ state: 'done', files: ['src/a.mjs'] }, ['src/a.mjs']))[0].state, 'remaining', 'no test');
  // A run that settled some findings is continued: the ledger keeps them, for the same handback only.
  const { updateLedger, readLedger } = await import('../.harness/src/workflow/ticket-ledger.mjs');
  const sourced = [{ ...findings[0], source: 'executions/e1/result.json' }];
  const evaluate = async (list, progress, thisRunPaths) => evaluateChecklist({ ...base(root), findings: list, progress, changedPaths: thisRunPaths, thisRunPaths });
  updateLedger({ root, planSetId: 'ps', ticketId: 'T1', items: await evaluate(sourced, [{ ticket: 'T1', item: 'gap:1', ...both }], both.files) });
  const ledger = readLedger({ root, planSetId: 'ps', ticketId: 'T1' });
  assert.equal((await evaluate(settledFindings(sourced, ledger), [], [])).find((i) => i.id === 'gap:1').state, 'done');
  assert.equal((await evaluate(settledFindings([{ ...sourced[0], source: 'executions/e2/result.json' }], ledger), [], [])).find((i) => i.id === 'gap:1').state, 'remaining');
  const open = await gap({ state: 'remaining', files: [], notes: 'no time' }, []);
  assert.equal(open.length, 1);
  assert.match(open[0].missing, /no time/);
});
