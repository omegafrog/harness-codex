import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { changedSubjects } from '../.harness/src/workflow/plan-ticket-carry.mjs';
import { recordPlanTicketReview, ticketInputs, ticketReviewStatus } from '../.harness/src/workflow/plan-ticket-review.mjs';

const sha = (text) => createHash('sha256').update(text).digest('hex');
const DESIGN = ['# design', '', '공통 문장.', '', '| AS id | method | steps |', '|---|---|---|', '| AS-01 | A.a() | refuse, uses CasePort |', '| AS-02 | B.b() | store |', '',
  '| context | port | calls |', '|---|---|---|', '| quality | CasePort | find |', ''].join('\n');
const PATH = 'docs/specs/demo/tactical-design.md';
const subjects = (from, to) => { const found = changedSubjects(DESIGN, DESIGN.replace(from, to)); return found && [...found].sort(); };

test('a change is about the row it is in and the names it adds or removes', () => {
  assert.deepEqual(subjects('refuse,', 'record the failure,'), ['AS-01']);
  assert.deepEqual(subjects('refuse,', 'refuse per EX-31 through RunPort,'), ['AS-01', 'EX-31', 'RunPort']);
  assert.deepEqual(subjects('| find |', '| findAll |'), ['CasePort']);
  assert.deepEqual(subjects('| AS-02 | B.b() | store |\n', ''), ['AS-02']);
  assert.deepEqual(subjects('| AS-02 | B.b() | store |\n', '| AS-02 | B.b() | store |\n| AS-03 | C.c() | uses CasePort |\n'), ['AS-03', 'CasePort']);
  assert.equal(subjects('공통 문장.', '다른 공통 문장.'), null, 'a line that names nothing concerns every ticket');
});

const setup = async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'ticket-carry-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'docs/specs/demo'), { recursive: true });
  const git = (...args) => execFileSync('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { stdio: 'ignore' });
  git('init', '-q');
  const bodies = { 'T-1': 'implements AS-01', 'T-2': 'implements AS-02, not AS-010', 'T-3': 'calls CasePort' };
  const snapshot = (design, own = bodies) => {
    const plans = Object.entries(own).map(([id, body]) => ({ id, path: `docs/plans/demo/${id}.md`, body, sha256: sha(body) }));
    return { plan_set_id: 'demo', base: 'docs/plans/demo', design_paths: [PATH], plans, inputs: { [PATH]: sha(design), ...Object.fromEntries(plans.map((p) => [p.path, p.sha256])) } };
  };
  const put = async (design, commit) => { await writeFile(join(root, PATH), design); if (commit) { git('add', '-A', 'docs'); git('commit', '-qm', 'x'); } return snapshot(design); };
  const review = (s, tickets, verdict = 'pass') => recordPlanTicketReview({ root, planSetId: 'demo', executionId: 'e', agentId: `r-${tickets}`, start: { tickets, ticket_inputs: Object.fromEntries(tickets.map((id) => [id, ticketInputs(s, id)])) },
    resultText: JSON.stringify({ verdict, findings: verdict === 'pass' ? [] : tickets.map((ticket) => ({ ticket, severity: 'major', description: 'd', evidence: 'e' })) }) });
  return { root, bodies, snapshot, put, review };
};

test('a design change reopens only the passes whose ticket names what changed', async (t) => {
  const { root, bodies, snapshot, put, review } = await setup(t);
  const pending = async (s) => (await ticketReviewStatus({ root, snapshot: s })).pending;
  await review(await put(DESIGN, true), ['T-1', 'T-2', 'T-3']);
  const edited = DESIGN.replace('refuse,', 'record the failure,');
  const s = await put(edited);
  const status = await ticketReviewStatus({ root, snapshot: s });
  assert.deepEqual(status.pending, ['T-1']);
  assert.deepEqual(status.reviewed.map((r) => [r.ticket, r.unrelated_changes]), [['T-2', [PATH]], ['T-3', [PATH]]]);
  // changes add up against the version that was reviewed, not against the previous one
  assert.deepEqual(await pending(await put(edited.replace('| store |', '| keep |'))), ['T-1', 'T-2']);
  assert.deepEqual(await pending(await put(DESIGN.replace('공통 문장.', '다른 문장.'))), ['T-1', 'T-2', 'T-3']);
  // an edited ticket is reviewed again whatever the design did
  await put(edited);
  assert.deepEqual(await pending(snapshot(edited, { ...bodies, 'T-2': 'implements AS-02 now' })), ['T-1', 'T-2']);
});

test('an open finding or a reviewed text that was never committed is not carried', async (t) => {
  const { root, put, review } = await setup(t);
  await review(await put(DESIGN, true), ['T-2'], 'revise');
  await review(await put(`${DESIGN}\nAS-09 draft\n`), ['T-3']);
  const { pending } = await ticketReviewStatus({ root, snapshot: await put(DESIGN.replace('refuse,', 'record,')) });
  assert.deepEqual(pending, ['T-1', 'T-2', 'T-3']);
});
