import './support/trusted-codex-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { countE2ERound, e2eDecisionFeedback, finalE2ERoute, markE2EFix, markE2ERetry } from '../.harness/src/workflow/final-e2e-route.mjs';

const doc = { schema_version: 1, environment: { profile_id: 'p1', services: ['web'] }, scenarios: [
  { id: 'E2E-1', title: 't', actor: 'a', requirement_ids: ['REQ-1'], budget: { timeout_ms: 1000 } },
  { id: 'E2E-2', title: 't', actor: 'a', requirement_ids: ['REQ-2'], budget: { timeout_ms: 2000 } }] };

async function fixture({ scenarios = doc, profile = { purpose: 'e2e', timeout_ms: 3000, services: ['web'] }, e2e = null } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'final-e2e-'));
  const git = (...a) => execFileSync('git', a, { cwd: root, encoding: 'utf8' });
  git('init', '-q'); git('config', 'user.email', 'a@b'); git('config', 'user.name', 'a');
  await mkdir(join(root, 'docs/plans/ps'), { recursive: true });
  await mkdir(join(root, '.harness/agents'), { recursive: true });
  await mkdir(join(root, '.io/runtime/orchestrator'), { recursive: true });
  await writeFile(join(root, '.harness/agents/execution.json'), JSON.stringify({ schema_version: 1, profiles: { p1: profile } }));
  if (scenarios) await writeFile(join(root, 'docs/plans/ps/e2e-scenarios.json'), JSON.stringify(scenarios));
  await writeFile(join(root, 'docs/plans/ps/T-1.md'), '## 소유 규칙과 검증\nREQ-1\n');
  await writeFile(join(root, 'docs/plans/ps/T-2.md'), '## 소유 규칙과 검증\nREQ-2\n');
  git('add', '-A'); git('commit', '-qm', 'x');
  const state = { current_stage: 'tactical-code', stages: { 'tactical-code': { status: 'completed', code: 'OK', execution_id: 'x1', completion_approval: { status: 'approved', execution_id: 'x1' } },
    'to-ticket': { publication: { status: 'approved', approval_answer: '승인합니다' } }, ...(e2e ? { 'e2e-test': e2e } : {}) } };
  return { root, state, git, route: (s = state, deps = {}) => finalE2ERoute({ root, state: s, planSetId: 'ps', deps: { nextReady: () => '', readyFrontend: () => [], ...deps } }) };
}
const onE2E = (state, e2e) => ({ ...state, current_stage: 'e2e-test', stages: { ...state.stages, 'e2e-test': e2e } });
const fail = async (root, body) => { await mkdir(join(root, '.io/runtime/e2e/r1'), { recursive: true }); await writeFile(join(root, '.io/runtime/e2e/r1/failure.json'), JSON.stringify(body)); };

test('scenarios without a receipt launch e2e-test with a request built from the plan approval', async () => {
  const f = await fixture();
  const out = await f.route();
  assert.equal(out.kind, 'launch'); assert.equal(out.stage, 'e2e-test');
  const req = JSON.parse(await readFile(join(f.root, '.io', out.args[1]), 'utf8'));
  assert.deepEqual([req.scenarios, req.use_cases, req.timeout_ms, req.approval_answer, req.approval_basis, req.profile_id], [['E2E-1', 'E2E-2'], ['REQ-1', 'REQ-2'], 3000, '승인합니다', 'plan', 'p1']);
  assert.equal(req.target_commit, f.git('rev-parse', 'HEAD').trim());
  assert.equal(req.manifest_path, '.harness/agents/execution.json');
});

test('a passing e2e-test proceeds to completion', async () => {
  const f = await fixture();
  await f.route();
  assert.deepEqual(await f.route(onE2E(f.state, { status: 'completed', code: 'OK' })), { kind: 'proceed' });
});

test('a failure relaunches the owner tickets with feedback; rounds count only started corrections; the 4th asks', async () => {
  const f = await fixture();
  await f.route();
  await fail(f.root, { failures: [{ scenario_id: 'E2E-2', status: 'fail', detail: 'boom' }] });
  const s = onE2E(f.state, { status: 'completed', code: 'FAILED' });
  const out = await f.route(s);
  assert.equal(out.stage, 'tactical-code'); assert.deepEqual(out.args.slice(0, 2), ['--plan', 'T-2']);
  assert.match(out.args[3], /boom[\s\S]*runtime\/e2e\/r1\/failure\.json/);
  assert.equal(out.round, true);
  // Evaluating again without a started correction must not use up a round.
  assert.equal((await f.route(s)).kind, 'launch');
  for (let i = 0; i < 3; i += 1) countE2ERound(f.root, 'ps');
  const fourth = await f.route(s);
  assert.equal(fourth.kind, 'ask'); assert.deepEqual(fourth.choices, ['retry', 'stop']);
});

test('a test-code defect goes to the e2e ticket', async () => {
  const f = await fixture();
  await f.route();
  await fail(f.root, { failures: [{ scenario_id: 'E2E-1', status: 'fail', test_defect: true }] });
  assert.deepEqual((await f.route(onE2E(f.state, { status: 'completed', code: 'FAILED' }))).args.slice(0, 2), ['--plan', 'e2e']);
});

test('an environment failure asks without a loop', async () => {
  const f = await fixture();
  await f.route();
  await fail(f.root, { classification: 'environment', failures: [] });
  assert.equal((await f.route(onE2E(f.state, { status: 'blocked', code: 'BLOCKED' }))).code, 'E2E_BLOCKED');
});

test('a user retry after an environment block launches a fresh e2e-test run once', async () => {
  const f = await fixture();
  await f.route();
  await fail(f.root, { classification: 'environment', failures: [] });
  const blocked = onE2E(f.state, { status: 'blocked', code: 'BLOCKED' });
  assert.equal((await f.route(blocked)).code, 'E2E_BLOCKED');
  assert.match((await f.route(blocked)).instruction, /harness\.mjs reply --text .* --intent <chosen option>.* retry, fix, stop/, 'the ask names the exact reply command');
  markE2ERetry(f.root, 'ps');
  const out = await f.route(blocked);
  assert.equal(out.kind, 'launch'); assert.equal(out.stage, 'e2e-test');
  assert.equal(out.args[0], '--e2e-request'); assert.equal(out.args[2], '--feedback'); assert.match(out.args[3], /retry/);
  assert.equal((await f.route(blocked)).code, 'E2E_BLOCKED', 'the retry is consumed by the launch');
});

test('services differing from the execution profile ask first', async () => {
  const f = await fixture({ profile: { purpose: 'e2e', timeout_ms: 3000, services: ['web', 'db'] } });
  const out = await f.route();
  assert.equal(out.code, 'E2E_CONFIRM'); assert.deepEqual(out.choices, ['run', 'stop']);
});

test('scenarios changed after the plan approval ask first', async () => {
  const f = await fixture();
  assert.equal((await f.route(f.state, { scenariosChanged: () => true })).code, 'E2E_CONFIRM');
});

test('missing scenarios stop with a recover instead of completing', async () => {
  const f = await fixture({ scenarios: null });
  const out = await f.route();
  assert.equal(out.kind, 'recover'); assert.equal(out.code, 'E2E_SCENARIOS_MISSING');
});

async function commitTickets(f, files) {
  for (const [ids, file] of files) {
    await mkdir(join(f.root, 'src'), { recursive: true });
    await writeFile(join(f.root, file), `${ids}\n`);
    f.git('add', '-A'); f.git('commit', '-qm', `tactical-code: ps/${ids}`);
  }
}
async function failRoute(f, failure) {
  await f.route();
  await fail(f.root, { failures: [failure] });
  return f.route(onE2E(f.state, { status: 'completed', code: 'FAILED' }));
}

test('owners come from the tickets whose commits touched the files named in the observation', async () => {
  const f = await fixture();
  await commitTickets(f, [['T-1', 'src/FooConfig.java'], ['T-2', 'src/BarConfig.java'], ['T-3', 'src/Other.java'], ['T-4', 'src/More.java']]);
  const out = await failRoute(f, { scenario_id: 'E2E-1', status: 'fail', observed: 'duplicate bean FooConfig and BarConfig' });
  assert.deepEqual(out.args[1].split(',').sort(), ['T-1', 'T-2']);
});

test('suspect_paths take precedence and the owners are capped', async () => {
  const f = await fixture();
  await commitTickets(f, [['T-1', 'src/FooConfig.java'], ['T-2', 'src/BarConfig.java'], ['T-3', 'src/Other.java']]);
  const out = await failRoute(f, { scenario_id: 'E2E-1', status: 'fail', observed: 'Other', suspect_paths: ['src/FooConfig.java'] });
  assert.equal(out.args[1], 'T-1');
});

test('requirement-mapped owners are capped at the batch limit, most recent first', async () => {
  const many = { ...doc, scenarios: [{ ...doc.scenarios[0], requirement_ids: ['REQ-1'] }] };
  const f = await fixture({ scenarios: many });
  for (const n of [3, 4, 5, 6, 7]) await writeFile(join(f.root, `docs/plans/ps/T-${n}.md`), '## 소유 규칙과 검증\nREQ-1\n');
  await commitTickets(f, [['T-1', 'src/a.txt'], ['T-3', 'src/b.txt'], ['T-4', 'src/c.txt'], ['T-5', 'src/d.txt'], ['T-6', 'src/e.txt']]);
  const out = await failRoute(f, { scenario_id: 'E2E-1', status: 'fail', observed: 'app down' });
  assert.deepEqual(out.args[1].split(','), ['T-6', 'T-5', 'T-4']);
});

test('a failure.json older than the current e2e run is ignored: blocked run asks E2E_BLOCKED instead of launching a correction', async () => {
  const f = await fixture();
  await f.route();
  await fail(f.root, { failures: [{ id: 'E2E-1', status: 'failed' }] });
  const { utimes } = await import('node:fs/promises');
  const old = new Date(Date.now() - 3600_000);
  await utimes(join(f.root, '.io/runtime/e2e/r1/failure.json'), old, old);
  const out = await f.route(onE2E(f.state, { status: 'blocked', code: 'ENVIRONMENT_UNAVAILABLE', started_at: new Date().toISOString() }));
  assert.equal(out.code, 'E2E_BLOCKED');
});

const blockedRoute = (f) => f.route(onE2E(f.state, { status: 'blocked', code: 'ENVIRONMENT_UNAVAILABLE' }));
const withE2eTicket = (f) => writeFile(join(f.root, 'docs/plans/ps/e2e.md'), '## 소유 규칙과 검증\n');

test('E2E_BLOCKED offers retry, fix and stop', async () => {
  const f = await fixture();
  await f.route();
  const out = await blockedRoute(f);
  assert.equal(out.code, 'E2E_BLOCKED');
  assert.deepEqual(out.choices, ['retry', 'fix', 'stop']);
});

test('a fix marker sends the user words and the blocked evidence to the e2e ticket when nothing maps', async () => {
  const f = await fixture();
  await withE2eTicket(f);
  await f.route();
  markE2EFix(f.root, 'ps', 'redis 서비스를 프로파일에 추가해 주세요');
  const out = await blockedRoute(f);
  assert.deepEqual([out.kind, out.stage, out.round, out.args[1]], ['launch', 'tactical-code', true, 'e2e']);
  assert.match(out.args[3], /redis 서비스/);
  assert.equal(existsSync(join(f.root, '.io/runtime/orchestrator/e2e-fix.json')), false);
});

test('a product failure.json with suspect_paths and no failing scenario corrects instead of asking E2E_BLOCKED', async () => {
  const f = await fixture();
  await commitTickets(f, [['T-1', 'src/FooConfig.java']]);
  await f.route();
  await fail(f.root, { classification: 'product', failures: [], suspect_paths: ['src/FooConfig.java'] });
  const out = await f.route(onE2E(f.state, { status: 'waiting', code: 'IMPLEMENTATION_REVISION_REQUIRED' }));
  assert.deepEqual([out.kind, out.stage, out.args[1]], ['launch', 'tactical-code', 'T-1']);
});

test('an execution.json suspect maps to the e2e ticket', async () => {
  const f = await fixture();
  await withE2eTicket(f);
  await commitTickets(f, [['T-1', 'src/FooConfig.java']]);
  await f.route();
  await fail(f.root, { classification: 'product', failures: [], suspect_paths: ['.harness/agents/execution.json'] });
  const out = await f.route(onE2E(f.state, { status: 'waiting', code: 'IMPLEMENTATION_REVISION_REQUIRED' }));
  assert.equal(out.args[1], 'e2e');
});

test('a runner USER_DECISION_REQUIRED wait without a fix marker is asked as a stage question; with the marker it corrects the e2e ticket with the answer', async () => {
  const f = await fixture();
  await withE2eTicket(f);
  await f.route();
  await fail(f.root, { classification: 'test_defect', failures: [{ scenario_id: 'E2E-1', status: 'fail', test_defect: true }], suspect_paths: ['src/FooTest.java'] });
  const waiting = { status: 'action_required', code: 'USER_DECISION_REQUIRED' };
  assert.equal(await f.route(onE2E(f.state, waiting)), null);
  markE2EFix(f.root, 'ps', e2eDecisionFeedback('fix-api 로 해 주세요', [{ question_id: 'q1', title: 'how', options: [{ id: 'fix-api', label: 'API', consequence: 'api changes' }] }], [{ question_id: 'q1', option_id: 'fix-api' }]));
  const out = await f.route(onE2E(f.state, waiting));
  assert.deepEqual([out.kind, out.stage, out.args[1]], ['launch', 'tactical-code', 'e2e']);
  assert.match(out.args[3], /fix-api \(API\) consequence: api changes/);
});
