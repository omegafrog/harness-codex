import './support/trusted-codex-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { addendumDue, addendumGate, addendumScopedReview, existingTicketsUnchanged, readAddendum, reopenForAddendum, ticketSnapshot, isAddendumRetry, countAddendumRetry } from '../.harness/src/workflow/e2e-addendum.mjs';
import { publicationDone, publicationApproved } from '../.harness/src/workflow/runner-publication.mjs';

const tickets = { schema_version: 1, tickets: [{ id: 'T-1', depends_on: [] }, { id: 'T-2', depends_on: ['T-1'] }] };
const doneState = { status: 'completed', stages: { 'to-ticket': { execution_id: 'tt1', publication: { status: 'completed', to_ticket_execution_id: 'tt1' } } } };

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'addendum-'));
  const git = (...a) => execFileSync('git', a, { cwd: root, encoding: 'utf8' });
  git('init', '-q'); git('config', 'user.email', 'a@b'); git('config', 'user.name', 'a');
  await mkdir(join(root, 'docs/plans/ps'), { recursive: true });
  await mkdir(join(root, '.io/runtime/orchestrator'), { recursive: true });
  await writeFile(join(root, 'docs/plans/ps/T-1.md'), 'one\n');
  await writeFile(join(root, 'docs/plans/ps/T-2.md'), 'two\n');
  await writeFile(join(root, 'docs/plans/ps/tickets.json'), JSON.stringify(tickets));
  git('add', '-A'); git('commit', '-qm', 'x');
  return { root, git, baseRef: git('rev-parse', 'HEAD').trim() };
}

test('addendum is due only when every ticket is done, no scenarios file and no e2e ticket exist', async () => {
  const f = await fixture();
  assert.equal(addendumDue({ root: f.root, state: doneState, planSetId: 'ps' }), true);
  assert.equal(addendumDue({ root: f.root, state: { ...doneState, status: 'running' }, planSetId: 'ps', nextReady: () => 'T-2' }), false);
  await writeFile(join(f.root, 'docs/plans/ps/e2e-scenarios.json'), '{}');
  assert.equal(addendumDue({ root: f.root, state: doneState, planSetId: 'ps' }), false);
});

test('existing ticket docs or entries changing fails the check; adding e2e passes', async () => {
  const f = await fixture();
  const args = { root: f.root, planSetId: 'ps', marker: { plan_set_id: 'ps', existing_ticket_ids: ['T-1', 'T-2'], snapshot: ticketSnapshot({ root: f.root, planSetId: 'ps' }) } };
  await writeFile(join(f.root, 'docs/plans/ps/e2e.md'), 'e2e\n');
  await writeFile(join(f.root, 'docs/plans/ps/tickets.json'), JSON.stringify({ ...tickets, tickets: [...tickets.tickets, { id: 'e2e', depends_on: ['T-1', 'T-2'] }] }));
  assert.deepEqual(existingTicketsUnchanged(args), []);
  await writeFile(join(f.root, 'docs/plans/ps/T-1.md'), 'changed\n');
  const bad = existingTicketsUnchanged(args);
  assert.ok(bad.length > 0);
});

test('gate is inert without the marker; scoped review is inert without it', async () => {
  const f = await fixture();
  assert.equal(addendumGate({ root: f.root, planSetId: 'ps' }), null);
  assert.equal(await addendumScopedReview({ root: f.root, planSetId: 'ps' }), null);
});

test('addendum publication state is done and approved without relaunching old tickets', () => {
  const stages = { 'to-ticket': { execution_id: 'tt2', publication: { status: 'completed', to_ticket_execution_id: 'tt1', addendum: { status: 'completed', to_ticket_execution_id: 'tt2' } } } };
  assert.equal(publicationDone(stages), true);
  assert.equal(publicationDone({ 'to-ticket': { execution_id: 'tt2', publication: { status: 'completed', to_ticket_execution_id: 'tt1' } } }), false);
  assert.equal(publicationApproved({ 'to-ticket': { ...stages['to-ticket'], publication: { ...stages['to-ticket'].publication, addendum: { status: 'approved', to_ticket_execution_id: 'tt2' } } } }), true);
});

// ---- publication, drafts-less old session, trigger and readiness (stubbed gh, no network) ----
import { publishAddendum } from '../.harness/src/tracker/e2e-addendum-publication.mjs';
import { nextReadyTicketForRunner } from '../.harness/src/workflow/tickets-json.mjs';
import { tacticalImplementationOrderViolation } from '../.harness/src/workflow/worktree-stages.mjs';
import { ADDENDUM_MARKER } from '../.harness/src/workflow/e2e-addendum.mjs';

const REPO = 'o/r';
const scenarios = { schema_version: 1, plan_set_id: 'ps', environment: { profile_id: 'p1', services: ['web'] }, uncovered: [], scenarios: [{ id: 'E2E-1', title: 't', actor: 'a', requirement_ids: ['AC-1'], preconditions: [], steps: [{ action: 'open', target: 'web' }], budget: { timeout_ms: 1000 }, trials: 1, oracles: [{ id: 'o1', kind: 'deterministic', check: 'c', expect: 'e' }], pass_rule: { invariants: 'all_trials', deterministic: 'all_trials' } }] };

async function publicationFixture() {
  const root = await mkdtemp(join(tmpdir(), 'addendum-pub-'));
  const git = (...a) => execFileSync('git', a, { cwd: root, encoding: 'utf8' });
  git('init', '-q', '-b', 'main'); git('config', 'user.email', 'a@b'); git('config', 'user.name', 'a');
  const ids = Array.from({ length: 16 }, (_, i) => `T-${i + 1}`);
  await mkdir(join(root, 'docs/plans/ps'), { recursive: true });
  await mkdir(join(root, 'docs/specs/ps'), { recursive: true });
  await mkdir(join(root, '.harness'), { recursive: true });
  await mkdir(join(root, '.io/runtime/to-ticket/drafts'), { recursive: true });
  await mkdir(join(root, '.io/runtime/orchestrator'), { recursive: true });
  await writeFile(join(root, '.harness/harness.yaml'), `tracker:\n  mode: github\n  github:\n    repository: ${REPO}\n    project_number: 1\n    project_owner: o\n`);
  await writeFile(join(root, 'docs/specs/ps/tactical-design.md'), '# design\n');
  await writeFile(join(root, 'docs/plans/ps/plans.md'), '# plans\n');
  for (const id of ids) await writeFile(join(root, `docs/plans/ps/${id}.md`), `# ${id}\n`);
  await writeFile(join(root, 'docs/plans/ps/tickets.json'), JSON.stringify({ schema_version: 1, tickets: ids.map((id) => ({ id, depends_on: [] })) }));
  git('add', '-A'); git('commit', '-qm', 'base');
  const worktree = { schema_version: 1, worktree_id: '11111111-1111-4111-8111-111111111111', state: 'active', workspace: root, common: join(root, '.git'), return_root: root, session_directory: join(root, '.io'), branch: 'main', plan_set_id: 'ps' };
  await writeFile(join(root, '.io/worktree.json'), JSON.stringify(worktree));
  // The old session has NO drafts for the existing tickets: only the receipt of the earlier publication.
  const receipt = { repository: REPO, tickets: [{ plan_id: '@parent', ticket_ref: `${REPO}#1` }, ...ids.map((id, i) => ({ plan_id: id, ticket_ref: `${REPO}#${i + 2}` }))],
    issues: [{ plan_id: '@parent', url: `https://github.com/${REPO}/issues/1` }, ...ids.map((id, i) => ({ plan_id: id, url: `https://github.com/${REPO}/issues/${i + 2}` }))] };
  await writeFile(join(root, '.io/runtime/to-ticket/ps-issues.json'), JSON.stringify(receipt));
  const baseRef = git('rev-parse', 'HEAD').trim();
  // The addendum worker's output.
  await writeFile(join(root, 'docs/plans/ps/e2e.md'), '# e2e\n');
  await writeFile(join(root, 'docs/plans/ps/e2e-scenarios.json'), JSON.stringify(scenarios));
  await writeFile(join(root, 'docs/plans/ps/tickets.json'), JSON.stringify({ schema_version: 1, tickets: [...ids.map((id) => ({ id, depends_on: [] })), { id: 'e2e', depends_on: ids }] }));
  await writeFile(join(root, '.io/runtime/to-ticket/drafts/e2e.md'), '## e2e body\n');
  await writeFile(join(root, ADDENDUM_MARKER), JSON.stringify({ plan_set_id: 'ps', base_ref: baseRef, existing_ticket_ids: ids }));
  const existing = [{ number: 1, body: 'parent' }, ...ids.map((_, i) => ({ number: i + 2, body: `old ${i}` }))].map((i) => ({ ...i, html_url: `https://github.com/${REPO}/issues/${i.number}` }));
  const issues = [...existing];
  const calls = [];
  const run = async (args) => {
    calls.push(args);
    const joined = args.join(' ');
    if (args[0] === 'api' && args.includes('--slurp')) return JSON.stringify([issues]);
    if (args[0] === 'api' && /^repos\/o\/r\/issues\/\d+$/.test(args[1])) return JSON.stringify(issues.find((i) => `repos/${REPO}/issues/${i.number}` === args[1]));
    if (args[0] === 'issue' && args[1] === 'create') { const n = issues.length + 1; issues.push({ number: n, body: execFileSync('cat', [args[args.indexOf('--body-file') + 1]], { encoding: 'utf8' }), html_url: `https://github.com/${REPO}/issues/${n}` }); return `https://github.com/${REPO}/issues/${n}\n`; }
    if (args[0] === 'api' && args[1] === 'graphql') {
      const q = args[3]; const m = /issue\(number:(\d+)\)/.exec(q);
      if (m) return JSON.stringify({ data: { repository: { issue: { id: `ID${m[1]}`, subIssues: { nodes: m[1] === '1' ? ids.map((_, i) => ({ id: `ID${i + 2}` })) : [] } } } } });
      return JSON.stringify({ data: {} });
    }
    return '[]';
  };
  return { root, git, ids, calls, run, issues };
}

test('publishAddendum creates one e2e issue, links it once, and touches no existing issue; works without old drafts', async () => {
  const f = await publicationFixture();
  const out = await publishAddendum({ root: f.root, planSetId: 'ps', run: f.run });
  assert.equal(out.plan_id, 'e2e'); assert.equal(out.number, 18);
  assert.equal(f.issues.length, 18);
  const text = (a) => a.join(' ');
  assert.equal(f.calls.filter((a) => a[0] === 'issue' && a[1] === 'create').length, 1);
  assert.equal(f.calls.filter((a) => text(a).includes('addSubIssue')).length, 1);
  assert.ok(text(f.calls.find((a) => text(a).includes('addSubIssue'))).includes('"ID1"'), 'linked under the parent');
  const writes = f.calls.filter((a) => (a[0] === 'issue' && a[1] !== 'create') || a[0] === 'project');
  for (const a of writes) assert.ok(a.includes('18') || text(a).endsWith('/issues/18'), `write call must target only the e2e issue: ${text(a)}`);
  assert.equal(f.calls.filter((a) => a[0] === 'issue' && a[1] === 'edit' && !a.includes('18') ).length, 0);
  assert.equal(f.calls.filter((a) => text(a).includes('--title') && a[1] === 'edit').length, 0, 'no body/title edits');
  const receipt = JSON.parse(await readFile(join(f.root, '.io/runtime/to-ticket/ps-issues.json'), 'utf8'));
  assert.equal(receipt.tickets.length, 18); assert.ok(receipt.tickets.some((t) => t.plan_id === 'e2e' && t.ticket_ref === `${REPO}#18`));
});

test('with the marker, scoped review ignores unchanged tickets and blocks only on e2e contract findings or changed tickets', async () => {
  const f = await publicationFixture();
  const ok = await addendumScopedReview({ root: f.root, planSetId: 'ps' });
  assert.deepEqual(ok.violations, [], ok.reason); assert.equal(ok.status, 'pass'); assert.equal(ok.carried.length, 16);
  await writeFile(join(f.root, 'docs/plans/ps/e2e-scenarios.json'), JSON.stringify({ ...scenarios, scenarios: [{ ...scenarios.scenarios[0], oracles: [] }] }));
  const bad = await addendumScopedReview({ root: f.root, planSetId: 'ps' });
  assert.equal(bad.status, 'blocked'); assert.ok(bad.violations.every((v) => !/T-\d/.test(v)), 'no finding names an unchanged ticket');
});

test('reopen goes through the projection with reason e2e_addendum and marks nothing stale', async () => {
  const f = await publicationFixture();
  await rm(join(f.root, ADDENDUM_MARKER), { force: true });
  const stage = (id) => ({ status: 'completed', code: 'OK', execution_id: id });
  const state = { status: 'completed', current_stage: 'tactical-code', stages: { 'tactical-code': stage('tc1'), 'to-ticket': { ...stage('tt1'), publication: { status: 'completed', to_ticket_execution_id: 'tt1' } } } };
  for (const n of ['workflow.json', 'state.json']) await writeFile(join(f.root, '.io/runtime/orchestrator', n), JSON.stringify(state));
  await rm(join(f.root, 'docs/plans/ps/e2e.md')); await rm(join(f.root, 'docs/plans/ps/e2e-scenarios.json'));
  f.git('checkout', '-q', 'docs/plans/ps/tickets.json');
  assert.equal(addendumDue({ root: f.root, state, planSetId: 'ps' }), true);
  await reopenForAddendum({ root: f.root, planSetId: 'ps' });
  const after = JSON.parse(await readFile(join(f.root, '.io/runtime/orchestrator/state.json'), 'utf8'));
  const s = after.state ?? after;
  assert.equal(s.status, 'running'); assert.equal(s.current_stage, 'to-ticket');
  assert.equal(s.stages['tactical-code'].stale, undefined); assert.equal(s.stages['to-ticket'].stale, undefined);
  assert.equal(s.stages['to-ticket'].publication.addendum.status, 'pending');
  assert.equal(readAddendum(f.root).existing_ticket_ids.length, 16);
  const events = (await execFileSync('grep', ['-rl', 'e2e_addendum', join(f.root, '.io')], { encoding: 'utf8' }).split('\n')).filter(Boolean);
  assert.ok(events.length > 0, 'reason recorded in the event log');
});

test('after addendum publication only e2e is ready and tactical order allows tactical-code', async () => {
  const root = await mkdtemp(join(tmpdir(), 'addendum-ready-'));
  await mkdir(join(root, 'docs/plans/ps'), { recursive: true });
  await mkdir(join(root, '.harness'), { recursive: true });
  await writeFile(join(root, '.harness/harness.yaml'), 'tracker:\n  mode: local-markdown\n');
  const doc = (status) => `---\nstatus: ${status}\n---\n# t\n`;
  await writeFile(join(root, 'docs/plans/ps/T-1.md'), doc('completed'));
  await writeFile(join(root, 'docs/plans/ps/T-2.md'), doc('completed'));
  await writeFile(join(root, 'docs/plans/ps/e2e.md'), doc('planned'));
  await writeFile(join(root, 'docs/plans/ps/plans.md'), '# plans\n');
  await writeFile(join(root, 'docs/plans/ps/tickets.json'), JSON.stringify({ schema_version: 1, tickets: [{ id: 'T-1', depends_on: [] }, { id: 'T-2', depends_on: ['T-1'] }, { id: 'e2e', depends_on: ['T-1', 'T-2'] }] }));
  assert.equal(nextReadyTicketForRunner(root, 'ps'), 'e2e');
  const ok = (id) => ({ status: 'completed', code: 'OK', execution_id: id });
  const stages = { requirements: ok('r'), 'to-ticket': { ...ok('tt2'), publication: { status: 'completed', to_ticket_execution_id: 'tt1', addendum: { status: 'completed', to_ticket_execution_id: 'tt2' } } } };
  const violation = tacticalImplementationOrderViolation(stages, 'tactical-code');
  assert.ok(!/cannot start before the plan set is published/.test(violation ?? ''), String(violation));
});

// ---- REAL path: harness.mjs next as a subprocess in a consumer workspace ----
import { spawnSync } from 'node:child_process';
import { TACTICAL_DESIGN_STAGES } from '../.harness/src/workflow/worktree-stages.mjs';
import { consumerWorkflow } from './support/consumer-workflow.mjs';
const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(CLAUDE|CODEX_THREAD_ID|CODEX_SESSION_ID|HARNESS_PROVIDER_ID|HARNESS_STAGE_EXECUTION_ID)/.test(key)));
import { readFileSync } from 'node:fs';
const orchestratorOf = (workspace) => { const raw = JSON.parse(readFileSync(join(workspace, '.io/runtime/orchestrator/state.json'), 'utf8')); return (raw.state || raw).orchestrator_session_id; };
const runNext = (workspace) => {
  const run = spawnSync(process.execPath, [join(workspace, '.harness/scripts/harness.mjs'), 'next'], { cwd: workspace, encoding: 'utf8', env: { ...cleanEnv, CODEX_THREAD_ID: orchestratorOf(workspace) } });
  return { status: run.status, out: run.stdout, err: run.stderr };
};
async function completedConsumer(t) {
  const flow = await consumerWorkflow(t, '게시글 삭제 기능을 추가해줘');
  const { workspace, planSetId, treeGit } = flow;
  const dir = join(workspace, 'docs/plans', planSetId);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'tickets.json'), JSON.stringify(tickets));
  await writeFile(join(dir, 'T-1.md'), 'one\n'); await writeFile(join(dir, 'T-2.md'), 'two\n');
  treeGit('add', '-A'); treeGit('commit', '-qm', 'plans');
  const statePath = join(workspace, '.io/runtime/orchestrator/state.json');
  const raw = JSON.parse(await readFile(statePath, 'utf8'));
  const state = raw.state || raw;
  const done = (id, extra = {}) => ({ status: 'completed', code: 'OK', execution_id: `seeded-${id}`, started_at: new Date(0).toISOString(), finished_at: new Date(1000).toISOString(), result_ref: `runtime/executions/seeded-${id}/result.json`, ...extra });
  for (const id of [...new Set([...Object.keys(state.stages), ...TACTICAL_DESIGN_STAGES, 'workflow-compose', 'interface'])].filter((id) => !['to-ticket', 'tactical-code'].includes(id))) state.stages[id] = state.stages[id]?.status === 'completed' ? state.stages[id] : done(id);
  state.stages['to-ticket'] = done('to-ticket', { started_at: new Date(2000).toISOString(), finished_at: new Date(3000).toISOString(), publication: { status: 'completed', to_ticket_execution_id: 'seeded-to-ticket' } });
  state.stages['tactical-code'] = done('tactical-code', { started_at: new Date(4000).toISOString(), finished_at: new Date(5000).toISOString() });
  for (const entry of Object.values(state.stages)) if (entry?.execution_id?.startsWith('seeded-')) { const out = join(workspace, '.io/runtime/executions', entry.execution_id); await mkdir(out, { recursive: true }); await writeFile(join(out, 'result.json'), JSON.stringify({ artifacts: [], decisions: [], questions: [] }) + '\n'); }
  state.status = 'completed'; state.current_stage = 'tactical-code';
  await writeFile(statePath, JSON.stringify(raw, null, 2) + '\n');
  return { ...flow, statePath, state, raw };
}

test('REAL: next on a completed workflow launches an addendum to-ticket without staling anything', async (t) => {
  const f = await completedConsumer(t);
  const before = JSON.stringify(f.state.stages['tactical-code']);
  const run = runNext(f.workspace);
  const step = JSON.parse(run.out || 'null');
  assert.ok(step, run.err || run.out);
  assert.equal(step.kind, "spawn", run.out.slice(0, 600) + run.err.slice(0, 1500));
  assert.equal(step.stage_id ?? step.stage, 'to-ticket', run.out.slice(0, 600));
  assert.equal(JSON.parse(await readFile(join(f.workspace, '.io/runtime/orchestrator/e2e-addendum.json'), 'utf8')).plan_set_id, f.planSetId);
  const after = JSON.parse(await readFile(f.statePath, 'utf8')); const st = after.state || after;
  assert.equal(JSON.stringify(st.stages['tactical-code']), before);
  assert.ok(Object.values(st.stages).every((entry) => !entry?.stale));
  const inputs = spawnSync('grep', ['-rl', 'e2e_addendum', join(f.workspace, '..', '..')], { encoding: 'utf8' }).stdout;
  assert.match(inputs, /input\.json/, run.out.slice(0, 900));
});

test('REAL: the stuck reopened state launches the addendum to-ticket instead of approving the old result', async (t) => {
  const f = await completedConsumer(t);
  runNext(f.workspace); // reopens and writes the marker
  const raw = JSON.parse(await readFile(f.statePath, 'utf8')); const st = raw.state || raw;
  st.stages['to-ticket'] = { ...f.state.stages['to-ticket'], publication: { ...f.state.stages['to-ticket'].publication, addendum: st.stages['to-ticket'].publication?.addendum } }; st.status = 'running'; st.current_stage = 'to-ticket';
  await writeFile(f.statePath, JSON.stringify(raw, null, 2) + '\n');
  const run = runNext(f.workspace);
  const step = JSON.parse(run.out || 'null');
  assert.ok(step, run.err || run.out);
  assert.equal(step.kind, "spawn", run.out.slice(0, 600) + run.err.slice(0, 1500));
  assert.match(spawnSync('grep', ['-rl', 'e2e_addendum', join(f.workspace, '..', '..'), '--include=input.json'], { encoding: 'utf8' }).stdout, /input\.json/);
  const final = JSON.parse(await readFile(f.statePath, 'utf8')); const fs = final.state || final;
  assert.ok(Object.values(fs.stages).every((entry) => !entry?.stale));
});

// Gitignored plans: git has nothing, the reopen-time snapshot is the baseline.
async function ignoredFixture() {
  const f = await fixture();
  await writeFile(join(f.root, '.gitignore'), 'docs/plans/\n');
  f.git('rm', '-rq', '--cached', 'docs/plans'); f.git('add', '-A'); f.git('commit', '-qm', 'ignore');
  const marker = { plan_set_id: 'ps', existing_ticket_ids: ['T-1', 'T-2'], snapshot: ticketSnapshot({ root: f.root, planSetId: 'ps' }), retries: 0, reopened_at: new Date().toISOString() };
  await writeFile(join(f.root, ADDENDUM_MARKER), JSON.stringify(marker));
  return { ...f, marker };
}
const withE2e = (f) => writeFile(join(f.root, 'docs/plans/ps/tickets.json'), JSON.stringify({ ...tickets, tickets: [...tickets.tickets, { id: 'e2e', depends_on: ['T-1', 'T-2'] }] }));

test('gitignored plans: only the e2e entry and doc added passes the gate; an edited existing doc fails', async () => {
  const f = await ignoredFixture();
  await writeFile(join(f.root, 'docs/plans/ps/e2e.md'), 'e2e\n'); await withE2e(f);
  assert.equal(addendumGate({ root: f.root, planSetId: 'ps' }).ok, true);
  await writeFile(join(f.root, 'docs/plans/ps/T-2.md'), 'edited\n');
  const bad = addendumGate({ root: f.root, planSetId: 'ps' });
  assert.equal(bad.ok, false); assert.match(JSON.stringify(bad.errors), /T-2\.md/);
});

test('old-format marker without a snapshot checks only ids against the current tickets.json', async () => {
  const f = await ignoredFixture();
  await writeFile(join(f.root, ADDENDUM_MARKER), JSON.stringify({ plan_set_id: 'ps', base_ref: 'deadbeef', existing_ticket_ids: ['T-1', 'T-2'] }));
  await writeFile(join(f.root, 'docs/plans/ps/T-1.md'), 'edited\n'); await withE2e(f);
  assert.equal(addendumGate({ root: f.root, planSetId: 'ps' }).ok, true);
  await writeFile(join(f.root, 'docs/plans/ps/tickets.json'), JSON.stringify({ ...tickets, tickets: [tickets.tickets[0], { id: 'e2e', depends_on: [] }] }));
  assert.equal(addendumGate({ root: f.root, planSetId: 'ps' }).ok, false);
  await writeFile(join(f.root, 'docs/plans/ps/tickets.json'), JSON.stringify({ ...tickets, tickets: [...tickets.tickets, { id: 'e2e' }, { id: 'X' }] }));
  assert.equal(addendumGate({ root: f.root, planSetId: 'ps' }).ok, false);
});

test('failed addendum to-ticket is retried as the addendum at most twice, then asks E2E_ADDENDUM_FAILED', async () => {
  const f = await ignoredFixture();
  const state = { status: 'running', current_stage: 'to-ticket', stages: { 'to-ticket': { status: 'failed', code: 'EXECUTION_ERROR' } } };
  assert.equal(isAddendumRetry({ root: f.root, state, stageId: 'to-ticket' }), true);
  assert.equal(isAddendumRetry({ root: f.root, state, stageId: 'interface' }), false);
  countAddendumRetry(f.root); countAddendumRetry(f.root);
  assert.equal(readAddendum(f.root).retries, 2);
});

test('REAL: failed addendum to-ticket relaunches the addendum (never interface), then asks after the bound', async (t) => {
  const f = await completedConsumer(t);
  runNext(f.workspace); // reopens and launches the addendum
  const failState = async () => {
    const raw = JSON.parse(await readFile(f.statePath, 'utf8')); const st = raw.state || raw;
    st.stages['to-ticket'] = { ...st.stages['to-ticket'], status: 'failed', code: 'EXECUTION_ERROR', reason: 'gate failed' };
    st.status = 'running'; st.current_stage = 'to-ticket';
    await writeFile(f.statePath, JSON.stringify(raw, null, 2) + '\n');
  };
  const markerPath = join(f.workspace, ADDENDUM_MARKER);
  await failState();
  const run = runNext(f.workspace); const step = JSON.parse(run.out || 'null');
  assert.ok(step, run.err || run.out);
  assert.notEqual(step.stage_id ?? step.stage, 'interface', run.out.slice(0, 600));
  const marker = JSON.parse(await readFile(markerPath, 'utf8'));
  await writeFile(markerPath, JSON.stringify({ ...marker, retries: 2 }));
  await failState();
  const ask = JSON.parse(runNext(f.workspace).out);
  assert.equal(ask.kind, 'ask'); assert.equal(ask.code, 'E2E_ADDENDUM_FAILED');
});
