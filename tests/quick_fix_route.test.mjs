import './support/trusted-codex-home.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { consumerWorkflow } from './support/consumer-workflow.mjs';
import { isQuickFixRequest, quickFixResultErrors } from '../.harness/src/workflow/quick-fix.mjs';

const REQUEST = '빠른 수정: 내부 합계에서 빈 목록일 때 0을 반환해줘';
const stateOf = async (workspace) => JSON.parse(await readFile(join(workspace, '.io/runtime/orchestrator/state.json'), 'utf8'));
async function next(workspace) {
  const session = (await stateOf(workspace)).orchestrator_session_id;
  const run = spawnSync(process.execPath, ['.harness/scripts/harness.mjs', 'next'], {
    cwd: workspace, encoding: 'utf8', env: { ...process.env, CODEX_THREAD_ID: session },
  });
  assert.equal(run.status, 0, run.stderr || run.stdout);
  return JSON.parse(run.stdout);
}
function bind(workspace, launch) {
  const run = spawnSync(process.execPath, ['.harness/scripts/harness-native-stage.mjs', 'bind', '--execution-id', launch.execution_id, '--agent-id', launch.execution_id + '-fixture-worker'], { cwd: workspace, encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr || run.stdout);
}
async function submit(workspace, launch, { status = 'completed', code = 'OK', artifacts = [], commit_request = null, summary = '내부 합계 수정 완료' } = {}) {
  const skill = 'diagnosing-bugs';
  const result = { schema_version: 1, skill, status, code, summary, artifacts, questions: [], review_request: null, owner_stage: null, dependency_gap: null, commit_request };
  await writeFile(join(workspace, '.io/runtime/executions', launch.execution_id, 'output.json'), JSON.stringify({ schema_version: 1, skill, status, code, result }));
}

test('quick route opt-in is explicit and names of material changes stay on the standard path', () => {
  for (const text of [REQUEST, ' QUICK FIX: correct the private summation helper', '빠른수정：내부 메시지를 정리해줘']) assert.equal(isQuickFixRequest(text), true, text);
  for (const text of ['내부 합계 수정', '이전: 빠른 수정: x', '빠른 수정:', '빠른 수정: 권한 검사 추가', 'quick fix: update the database schema', '빠른 수정: 공개 API 응답 수정', 'quick fix: cross-context changes']) assert.equal(isQuickFixRequest(text), false, text);
});

test('installed next/finish executes the quick lane, rejects bad receipt, and records only the verified change', async (t) => {
  const { workspace, treeGit } = await consumerWorkflow(t, REQUEST);
  const launch = await next(workspace);
  assert.equal(launch.kind, 'spawn', JSON.stringify(launch));
  assert.equal(launch.stage_id, 'diagnosing-bugs');
  assert.equal(launch.capabilities.quick_fix.mode, 'quick_fix');
  bind(workspace, launch);
  const initialHead = treeGit('rev-parse', 'HEAD').trim();
  await writeFile(join(workspace, 'app.txt'), '0\n');
  // Run a real focused check in the consumer. The test worker records the observed result the way the guide requires.
  const args = ['-e', "if(require('node:fs').readFileSync('app.txt','utf8').trim()!=='0')process.exit(1);console.log('1 check passed')"];
  const testRun = spawnSync(process.execPath, args, { cwd: workspace, encoding: 'utf8' });
  assert.equal(testRun.status, 0, testRun.stderr);
  const checks = [{ command: ['node', ...args].join(' '), exit_code: testRun.status, observed: testRun.stdout.trim() }];
  const commit_request = { message: 'Fix bounded internal sum', paths: ['app.txt'] };
  async function receipt(execution, checksForRun) {
    const path = 'runtime/executions/' + execution.execution_id + '/quick-fix-tests.json';
    const artifacts = [{ base: 'session', path, kind: 'quick_fix_test_evidence' }];
    await submit(workspace, execution, { artifacts, commit_request });
    await writeFile(join(workspace, '.io', path), JSON.stringify({ schema_version: 1, execution_id: execution.execution_id, checks: checksForRun }));
  }
  await receipt(launch, [{ ...checks[0], exit_code: 1 }]);
  const retry = await next(workspace);
  assert.equal(treeGit('rev-parse', 'HEAD').trim(), initialHead, 'bad evidence must not commit the partial work');
  assert.equal((await stateOf(workspace)).status, 'running');
  assert.ok(['spawn', 'worker_return'].includes(retry.kind), JSON.stringify(retry));
  const current = retry.kind === 'spawn' ? retry : launch;
  if (retry.kind === 'spawn') bind(workspace, current);
  await receipt(current, checks);
  const done = await next(workspace);
  assert.equal(done.kind, 'done', JSON.stringify(done) + await readFile(join(workspace, '.io/runtime/orchestrator/failure-detail.jsonl'), 'utf8').catch(() => ''));
  assert.equal(done.stage_id, 'diagnosing-bugs');
  const state = await stateOf(workspace);
  assert.equal(state.status, 'completed');
  assert.deepEqual(Object.keys(state.stages).sort(), ['diagnosing-bugs', 'workflow-compose']);
  assert.notEqual(treeGit('rev-parse', 'HEAD').trim(), initialHead);
  assert.equal(treeGit('show', '--name-only', '--format=', 'HEAD').trim(), 'app.txt');
  assert.equal(treeGit('status', '--short', '--untracked-files=all'), '');
});

test('an installed quick lane escalates in the same worktree; the full flow keeps discover', async (t) => {
  const { workspace, treeGit } = await consumerWorkflow(t, REQUEST);
  const launch = await next(workspace);
  assert.equal(launch.stage_id, 'diagnosing-bugs', JSON.stringify(launch));
  bind(workspace, launch);
  const initialHead = treeGit('rev-parse', 'HEAD');
  await submit(workspace, launch, { status: 'blocked', code: 'FULL_WORKFLOW_REQUIRED', summary: '응답 계약 변경이 필요함' });
  const full = await next(workspace);
  assert.equal(full.kind, 'spawn', JSON.stringify(full) + await readFile(join(workspace, '.io/runtime/orchestrator/failure-detail.jsonl'), 'utf8').catch(() => ''));
  assert.equal(full.stage_id, 'discover');
  assert.equal(full.capabilities.quick_fix.mode, 'escalated');
  const state = await stateOf(workspace);
  assert.equal(state.stages['diagnosing-bugs'].code, 'FULL_WORKFLOW_REQUIRED');
  assert.equal(treeGit('rev-parse', 'HEAD'), initialHead);
  assert.equal(treeGit('status', '--short', '--untracked-files=all'), '');
});

test('installed next chooses standard discovery for public API changes even with opt-in', async (t) => {
  const { workspace } = await consumerWorkflow(t, '빠른 수정: 공개 API 응답 수정');
  const launch = await next(workspace);
  assert.equal(launch.kind, 'spawn', JSON.stringify(launch));
  assert.equal(launch.stage_id, 'discover');
});

test('workspace guard rejects promoting a partial diff and changing known contract paths', () => {
  const base = { head: 'same', files: {} };
  assert.match(quickFixResultErrors({ baseline: base, current: { head: 'same', files: { 'app.txt': 'new' } }, envelope: { status: 'blocked' } })[0], /preserve/);
  assert.match(quickFixResultErrors({ baseline: base, current: { head: 'same', files: { 'docs/contracts/product.md': 'new' } }, envelope: { status: 'completed' } })[0], /outside/);
  assert.match(quickFixResultErrors({ baseline: base, current: { head: 'same', files: { 'app.txt': 'new' } }, envelope: { status: 'completed' } })[0], /exactly/);
  const other = { head: 'same', files: { 'user.txt': ' M:existing' } };
  const commit_request = { paths: ['app.txt'] };
  const envelope = { status: 'completed', result: { commit_request } };
  assert.deepEqual(quickFixResultErrors({ baseline: other, current: { head: 'same', files: { ...other.files, 'app.txt': ' M:new' } }, envelope }), []);
  assert.match(quickFixResultErrors({ baseline: other, current: { head: 'same', files: { 'user.txt': ' M:overwrite', 'app.txt': ' M:new' } }, envelope })[0], /preexisting/);
  const staged = { head: 'same', files: { 'user.txt': 'M :existing' } };
  assert.match(quickFixResultErrors({ baseline: staged, current: { head: 'same', files: { ...staged.files, 'app.txt': ' M:new' } }, envelope })[0], /already has staged/);

});
