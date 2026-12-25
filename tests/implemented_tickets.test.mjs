import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { createdText, implementedTicketFacts, implementedTicketsNote, omittedTicketsNote, scopeImplementedTickets } from '../.harness/src/workflow/implemented-tickets.mjs';
import { ownersIndex, planTicketAssignment, planTicketAssignmentText, ticketDiff } from '../.harness/src/workflow/plan-ticket-review.mjs';

test('implemented ticket facts reach the reviewer assignment', async () => {
  const root = mkdtempSync(join(tmpdir(), 'impl-'));
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' });
  const put = (path, text = 'x') => { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), text); };
  git('init', '-q'); git('config', 'user.email', 'a@b.c'); git('config', 'user.name', 'a');
  put('a.sql'); put('b.sql'); put('gone.sql'); git('add', '.'); git('commit', '-qm', 'tactical-code: demo/T-1');
  put('c.java'); put('src/d/e.java'); put('a.sql', 'changed'); git('add', '.'); git('commit', '-qm', 'tactical-code: demo/T-1,T-2');
  rmSync(join(root, 'gone.sql'));
  put('l.java'); put('.io/runtime/tickets/demo/T-3.json', JSON.stringify({ ticket: 'T-3', status: 'completed', landed_paths: ['l.java', 'missing.java'] }));
  const facts = implementedTicketFacts({ root, planSetId: 'demo' });
  assert.deepEqual(facts.map((f) => f.ticket), ['T-1', 'T-2'], 'a ledger alone names no created file');
  assert.deepEqual(facts[0].created, { './': ['a.sql', 'b.sql', 'c.java'], 'src/d/': ['e.java'] }, 'created files only, deleted ones dropped');
  assert.equal(facts[0].commits.length, 2);
  assert.deepEqual(facts[1].created, { './': ['c.java'], 'src/d/': ['e.java'] });
  assert.equal(createdText(facts[1].created), './{c.java}; src/d/{e.java}');
  assert.deepEqual(implementedTicketFacts({ root, planSetId: 'demo', ticketIds: ['T-9'] }), []);
  assert.match(implementedTicketsNote, /never as new files/);
  const snapshot = { plan_set_id: 'demo', design_paths: [], plans: ['T-1', 'T-4'].map((id) => ({ id, path: `docs/plans/demo/${id}.md`, body: 'body' })) };
  const assignment = await planTicketAssignment({ root, snapshot, shard: { ids: ['T-1', 'T-4'], number: 1, count: 1 } });
  const text = planTicketAssignmentText(assignment, '/tmp/x');
  assert.equal(text.match(/Already implemented in this workflow/g).length, 1);
  assert.ok(text.includes(`(commits ${facts[0].commits.join(', ')}), which created: ./{a.sql, b.sql, c.java}; src/d/{e.java}. These files exist because of that implementation`), text);
});

test('a reopen scope keeps only implemented tickets that name a scope id or name', () => {
  const root = mkdtempSync(join(tmpdir(), 'impl-scope-'));
  const put = (path, text) => { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), text); };
  put('docs/plans/demo/T-1.md', 'uses AS-12 and SessionRepository');
  put('docs/plans/demo/T-2.md', 'mentions AS-123 only');
  const facts = ['T-1', 'T-2', 'T-3'].map((ticket) => ({ ticket, commits: ['abc'], created: { './': [`${ticket}.java`] } }));
  const scoped = scopeImplementedTickets({ root, planSetId: 'demo', facts, scope: { ids: ['AS-12'] } });
  assert.deepEqual(scoped.tickets.map((f) => f.ticket), ['T-1']);
  assert.equal(scoped.omitted, 2);
  assert.match(omittedTicketsNote(2, 'demo'), /tactical-code: demo\//);
  const none = scopeImplementedTickets({ root, planSetId: 'demo', facts, scope: { ids: ['ZZ-9'] } });
  assert.deepEqual([none.tickets.length, none.omitted], [0, 3]);
  const all = scopeImplementedTickets({ root, planSetId: 'demo', facts, scope: null });
  assert.deepEqual([all.tickets.length, all.omitted], [3, 0]);
});

test('a follow-up plan ticket assignment carries the previous findings and the ticket diff', async () => {
  const root = mkdtempSync(join(tmpdir(), 'follow-up-'));
  const git = (...args) => execFileSync('git', ['-C', root, ...args], { stdio: 'ignore' });
  const path = 'docs/plans/demo/T-1.md';
  const old = '# T-1\nline one\nline two\nline three\n';
  mkdirSync(join(root, 'docs/plans/demo'), { recursive: true });
  writeFileSync(join(root, path), old);
  git('init', '-q'); git('config', 'user.email', 'a@b.c'); git('config', 'user.name', 'a'); git('add', '.'); git('commit', '-qm', 'old');
  const digest = createHash('sha256').update(old).digest('hex');
  const result = join(root, '.io/runtime/reviews/plan-demo-tickets/T-1.json');
  mkdirSync(dirname(result), { recursive: true });
  writeFileSync(result, JSON.stringify({ verdict: 'revise', inputs: { [path]: digest }, findings: [{ ticket: 'T-1', severity: 'major', description: 'missing owner of X', evidence: 'e' }] }));
  const body = '# T-1\nline one\nline TWO changed\nline three\n';
  const snapshot = { plan_set_id: 'demo', design_paths: [], plans: [{ id: 'T-1', path, body }, { id: 'T-2', path: 'docs/plans/demo/T-2.md', body: 'x' }] };
  const text = planTicketAssignmentText({ ...(await planTicketAssignment({ root, snapshot, shard: { ids: ['T-1', 'T-2'], number: 1, count: 1 } })), owners_path: '/tmp/owners.json' }, '/tmp/x');
  assert.match(text, /This is a follow-up review\. Check whether each previous finding is resolved/);
  assert.match(text, /missing owner of X/);
  assert.match(text, /- line two\n\+ line TWO changed/);
  assert.match(text, /search \/tmp\/owners\.json for that key/);
  assert.equal(text.match(/follow-up review of/gi).length, 1, 'only T-1 is a follow-up');
  assert.match(ticketDiff('a\n' + 'x\n'.repeat(20000), 'b\n' + 'y\n'.repeat(20000)), /diff cut at 12000 bytes/);
});

test('the owners index maps paths, names, endpoints and ids to their tickets', () => {
  const plans = [
    { id: 'T-1', body: '## 읽기 범위\n- 소유: `src/a/Foo.java`; `src/a/Bar.java`\n## 설계\nSessionRepository.save and POST /api/sessions\n## 소유 규칙과 검증\n| AS-1 | INV-2 |\n' },
    { id: 'T-2', body: '## 설계\nCallsSessionRepository only; GET /api/sessions/{id}\n' },
  ];
  const index = ownersIndex(plans);
  assert.deepEqual(index.paths['src/a/Foo.java'], ['T-1']);
  assert.deepEqual(index.names['SessionRepository.save'], ['T-1']);
  assert.deepEqual(index.endpoints['POST /api/sessions'], ['T-1']);
  assert.deepEqual(index.endpoints['GET /api/sessions/{id}'], ['T-2']);
  assert.deepEqual(index.ids['INV-2'], ['T-1']);
  const many = ownersIndex(Array.from({ length: 9 }, (_, i) => ({ id: `T-${i}`, body: 'GenericService' })));
  assert.equal(many.names.GenericService, undefined);
});
