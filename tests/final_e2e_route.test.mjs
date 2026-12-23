import './support/trusted-codex-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { finalE2ERoute, markE2ERetry } from '../.harness/src/workflow/final-e2e-route.mjs';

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

test('a failure relaunches the owner tickets with feedback and counts the round; the 4th asks', async () => {
  const f = await fixture();
  await f.route();
  await fail(f.root, { failures: [{ scenario_id: 'E2E-2', status: 'fail', detail: 'boom' }] });
  const s = onE2E(f.state, { status: 'completed', code: 'FAILED' });
  const out = await f.route(s);
  assert.equal(out.stage, 'tactical-code'); assert.deepEqual(out.args.slice(0, 2), ['--plan', 'T-2']);
  assert.match(out.args[3], /boom[\s\S]*runtime\/e2e\/r1\/failure\.json/);
  assert.equal(JSON.parse(await readFile(join(f.root, '.io/runtime/orchestrator/e2e-correction-rounds.json'), 'utf8'))['e2e:ps'], 1);
  await f.route(s); await f.route(s);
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
  assert.match((await f.route(blocked)).instruction, /harness\.mjs reply --text .* --intent <chosen option>.* retry, stop/, 'the ask names the exact reply command');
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
