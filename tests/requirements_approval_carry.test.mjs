import './support/trusted-codex-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { execFileSync, spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseBizList, readContextAllocation } from '../.harness/src/workflow/domain-model-gate.mjs';
import { checkRequirementsDocument } from '../.harness/src/workflow/requirements-document-gate.mjs';
import { carryRequirementsApproval, REQUIREMENTS_FINGERPRINT_VERSION, requirementsFingerprint } from '../.harness/src/workflow/requirements-approval-carry.mjs';
import { assertRequirementsApproval } from '../.harness/src/workflow/user-inputs.mjs';
import { writeSplitRequirements } from '../.harness/src/workflow/requirements-review.mjs';
import { carriedRequirementsApproval, finishNext } from '../.harness/src/workflow/stage-cli.mjs';
import { codexTranscript } from './support/codex-user-prompt.mjs';
import { consumerWorkflow } from './support/consumer-workflow.mjs';

const document = ({ allocation = ['BIZ-01, BIZ-02, BIZ-03', 'BIZ-04, BIZ-05, BIZ-06'], inv = '게시글은 작성자만 삭제한다.' } = {}) => `# 요구사항 명세

## 1. 범위

| SD | 이름 | 업무 범위 | 포함 업무 | 핵심 용어 후보 | 분리 이유(가설) | 분류 | 근거 | 상태 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| SD-01 | 게시 | 게시글 | BIZ-01~03 | 게시글 | 분리 | Core | 근거 | 확정 |

### 1.1 바운디드 컨텍스트

| BC | 포함 SD·BIZ | 책임 | 소유 규칙·데이터 | 근거 | 비교한 대안 |
| --- | --- | --- | --- | --- | --- |
| posting | SD-01 ${allocation[0]} | 게시 | INV-01 | 근거 | 없음 |
| moderation | ${allocation[1]} | 검토 | INV-02 | 근거 | 없음 |

## 2. 업무

- INV-01: ${inv}
- INV-02: 신고된 글은 검토한다.
`;

test('one BIZ list parser expands ranges and rejects malformed ones for both gates', () => {
  assert.deepEqual(parseBizList('BIZ-04~06').ids, ['BIZ-04', 'BIZ-05', 'BIZ-06']);
  assert.deepEqual(parseBizList('BIZ-04~BIZ-06').ids, ['BIZ-04', 'BIZ-05', 'BIZ-06']);
  assert.deepEqual(parseBizList('BIZ-04–06, BIZ-09').ids, ['BIZ-04', 'BIZ-05', 'BIZ-06', 'BIZ-09']);
  for (const cell of ['BIZ-06~04', 'BIZ-04~AS-06', 'BIZ-04~6']) assert.equal(parseBizList(cell).errors.length, 1, cell);
  const cells = { good: ['BIZ-01~03', 'BIZ-04~BIZ-06'], bad: ['BIZ-03~01', 'BIZ-04~AS-06'] };
  for (const [kind, allocation] of Object.entries(cells)) {
    const text = document({ allocation });
    const consumer = readContextAllocation(text); // the domain-model gate's allocation path
    const verdict = checkRequirementsDocument({ requirements: text, stage: 'requirements', complete: true });
    assert.deepEqual(verdict.errors.filter((error) => error.code === 'BIZ_ALLOCATION_MALFORMED'), [], 'a malformed range is a format note, not a refusal');
    const producer = verdict.notes.filter((note) => note.code === 'BIZ_ALLOCATION_MALFORMED');
    assert.deepEqual(producer.map((note) => note.id), consumer.errors.map((error) => error.context), kind);
    if (kind === 'good') assert.deepEqual([...consumer.contexts], [['posting', ['BIZ-01', 'BIZ-02', 'BIZ-03']], ['moderation', ['BIZ-04', 'BIZ-05', 'BIZ-06']]]);
    else assert.equal(producer.length, 2);
  }
});

const rerun = async (approvedText, text) => {
  const state = { stages: { 'tactical-design': { status: 'completed', code: 'OK', execution_id: 'tactical-design-1', requirements_approval: 'requirements-1', stale: { owner_stage: 'requirements-fix' } } } };
  const entry = { status: 'completed', code: 'OK', execution_id: 'requirements-2', finished_at: '2026-12-01T10:00:00.000Z', attempts: [{ execution_id: 'requirements-1', requirements_fingerprint: requirementsFingerprint(approvedText) }] };
  await carryRequirementsApproval({ state, entry, text, executionId: 'requirements-2', now: entry.finished_at });
  state.stages['requirements'] = entry;
  return state;
};

test('a notation-only rerun carries the approval and continues to tactical-design', async (t) => {
  const { workspace, planSetId, specPath } = await consumerWorkflow(t, '게시글 삭제');
  await mkdir(join(workspace, specPath('requirements.md'), '..'), { recursive: true });
  const text = document({ allocation: ['BIZ-01~03', 'BIZ-04~BIZ-06'] });
  await writeFile(join(workspace, specPath('requirements.md')), text);
  const state = await rerun(document(), text);
  assert.deepEqual({ ...state.requirements_approval_carried, at: undefined }, { from_execution: 'requirements-1', to_execution: 'requirements-2', basis: 'content_unchanged', fingerprint_version: REQUIREMENTS_FINGERPRINT_VERSION, at: undefined });
  await assert.doesNotReject(assertRequirementsApproval({ root: workspace, state, stage: 'tactical-design', planSetId }));
  const next = finishNext({ status: 'completed', code: 'OK', stageId: 'requirements', executionId: 'requirements-2', staleOrder: ['tactical-design'], requirementsApprovalCarried: carriedRequirementsApproval(state) });
  assert.match(next, /^Continue without asking/);
  assert.match(next, /harness\.mjs next/);
  assert.doesNotMatch(next, /--requirements-approved/);
});

test('a changed INV or a BIZ moved between contexts asks for re-approval', async (t) => {
  const { workspace, planSetId, specPath } = await consumerWorkflow(t, '게시글 삭제');
  await mkdir(join(workspace, specPath('requirements.md'), '..'), { recursive: true });
  for (const text of [document({ inv: '게시글은 작성자와 관리자만 삭제한다.' }), document({ allocation: ['BIZ-01, BIZ-02', 'BIZ-03~06'] })]) {
    await writeFile(join(workspace, specPath('requirements.md')), text);
    const state = await rerun(document(), text);
    assert.equal(state.requirements_approval_carried, undefined);
    assert.equal(carriedRequirementsApproval(state), null);
    await assert.rejects(assertRequirementsApproval({ root: workspace, state, stage: 'tactical-design', planSetId }), /Requirements approval answer was not recorded/);
    assert.match(finishNext({ status: 'completed', code: 'OK', stageId: 'requirements', executionId: 'requirements-2', staleOrder: ['tactical-design'], priorApprovalAt: '2026-12-01T09:00:00.000Z' }), /re-approval/);
  }
});

// An approval recorded before fingerprints existed: the approved attempt has none, so the runner reads requirements.md
// from the commit that attempt made (resolved by its run window, never by the commit message).
async function legacyRerun(t, { approvedText, text, commitApproved, legacyFingerprint }) {
  const root = await mkdtemp(join(tmpdir(), 'carry-legacy-'));
  t.after(() => execFileSync('rm', ['-rf', root]));
  const g = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_DATE: '2026-12-01T09:00:30Z', GIT_COMMITTER_DATE: '2026-12-01T09:00:30Z' } });
  g('init', '-q'); g('config', 'user.email', 't@example.invalid'); g('config', 'user.name', 't');
  const path = 'docs/specs/plan-1/requirements.md';
  await mkdir(join(root, 'docs/specs/plan-1'), { recursive: true });
  await writeFile(join(root, 'README.md'), 'x');
  g('add', '.'); g('commit', '-qm', 'unrelated');
  if (commitApproved) { await writeFile(join(root, path), approvedText); g('add', '.'); g('commit', '-qm', 'any message'); }
  const state = { stages: { 'tactical-design': { status: 'completed', code: 'OK', execution_id: 'tactical-design-1', requirements_approval: 'requirements-1' } } };
  const entry = { status: 'completed', code: 'OK', execution_id: 'requirements-2', attempts: [{ execution_id: 'requirements-1', started_at: '2026-12-01T09:00:00.000Z', finished_at: '2026-12-01T09:01:00.000Z', ...(legacyFingerprint ? { requirements_fingerprint: legacyFingerprint } : {}) }] };
  await carryRequirementsApproval({ root, state, entry, text, executionId: 'requirements-2', planSetId: 'plan-1', now: '2026-12-01T10:00:00.000Z' });
  return state;
}

test('an approval without a stored fingerprint carries when its committed document normalizes to the same content', async (t) => {
  const state = await legacyRerun(t, { approvedText: document(), text: document({ allocation: ['BIZ-01~03', 'BIZ-04~BIZ-06'] }), commitApproved: true });
  assert.equal(state.requirements_approval_carried?.from_execution, 'requirements-1');
  assert.equal(state.requirements_approval_carried?.basis, 'content_unchanged');
});

test('an approval without a stored fingerprint and without a resolvable commit asks for re-approval', async (t) => {
  const state = await legacyRerun(t, { approvedText: document(), text: document(), commitApproved: false });
  assert.equal(state.requirements_approval_carried, undefined);
});

test('the carry wins over the approval request that harness-context also signals (requirementsPresent)', () => {
  const carried = { from_execution: 'requirements-1', to_execution: 'requirements-2', basis: 'content_unchanged' };
  const next = finishNext({ status: 'completed', code: 'OK', stageId: 'requirements', executionId: 'requirements-2', staleOrder: ['tactical-design'], requirementsPresent: true, requirementsRecheck: { applies: true, ok: true }, priorApprovalAt: '2026-12-01T09:00:00.000Z', requirementsApprovalCarried: carried });
  assert.match(next, /^Continue without asking/);
  const failing = finishNext({ status: 'completed', code: 'OK', stageId: 'requirements', executionId: 'requirements-2', requirementsPresent: true, requirementsRecheck: { applies: true, ok: false, errors: [{}], notice_ko: 'x' }, requirementsApprovalCarried: carried });
  assert.match(failing, /^Do not ask for the requirements approval yet/);
});

const decision = (condition) => `
## 6. 공통

### 6.3 업무 상태·전이

| 대상 | 상태 | 전이 | 조건·이벤트 |
|---|---|---|---|
| 게시글 | 게시됨 → 삭제됨 | 삭제 | ${condition} |
`;

test('ID-less common transition decisions and all BC ownership cells bind the approval', async () => {
  const approved = document() + decision('작성자만 삭제 가능');
  for (const changed of [
    approved.replace('작성자만 삭제 가능', '운영자도 삭제 가능'),
    approved.replace('| 게시 | INV-01 |', '| 게시 | INV-01 및 읽기 모델 소유 |'),
    approved.replace('| 게시 | INV-01 |', '| 삭제 정책 책임 | INV-01 |'),
    approved.replace('| 근거 | 없음 |', '| 근거 | 별도 운영 컨텍스트 |'),
    approved.replace('SD-01 BIZ-01', 'SD-02 BIZ-01'),
  ]) assert.equal((await rerun(approved, changed)).requirements_approval_carried, undefined);
});

test('template-shaped allocations retain the SD ownership and tolerate only list/range/row notation', async () => {
  const approved = document({ allocation: ['BIZ-01, BIZ-02', 'BIZ-04, BIZ-05, BIZ-06'] })
    .replace('SD-01 BIZ-01, BIZ-02', 'SD-01(BIZ-02, BIZ-01), SD-02(BIZ-03)');
  const reordered = approved.replace('SD-01(BIZ-02, BIZ-01), SD-02(BIZ-03)', 'SD-02(BIZ-03), SD-01(BIZ-01~02)')
    .replace(/(\| posting[^\n]*\n)(\| moderation[^\n]*\n)/, '$2$1')
    .replace('BIZ-04, BIZ-05, BIZ-06', 'BIZ-06, BIZ-05, BIZ-04');
  assert.ok((await rerun(approved, reordered)).requirements_approval_carried);
  assert.equal((await rerun(approved, reordered.replace('SD-02(BIZ-03), SD-01(BIZ-01~02)', 'SD-01(BIZ-03), SD-02(BIZ-01~02)'))).requirements_approval_carried, undefined);
  assert.equal((await rerun(approved, reordered.replace('BIZ-06, BIZ-05, BIZ-04', 'BIZ-06, BIZ-05, BIZ-04 제외'))).requirements_approval_carried, undefined);
});

test('prose, fenced examples, and unknown Markdown remain bound literally', async () => {
  const example = '```text\n| SD | 포함 업무 | 분류 | 상태 |\n| --- | --- | --- | --- |\n| SD-01 | BIZ-01, BIZ-02 | core | fixed |\n```';
  const approved = document() + example + '\n';
  assert.equal((await rerun(approved, document() + example.replace('BIZ-01, BIZ-02', 'BIZ-01~02') + '\n')).requirements_approval_carried, undefined);
  assert.ok((await rerun(approved, approved.replaceAll('\n', '\r\n'))).requirements_approval_carried);
});

test('saved legacy fingerprints are never used for equality; use approved committed text or ask again', async (t) => {
  const approvedText = document() + decision('작성자만 삭제 가능');
  const legacyFingerprint = { ids: {}, allocation: {}, sd: [] };
  const changed = await legacyRerun(t, { approvedText, text: approvedText.replace('작성자만 삭제 가능', '운영자도 삭제 가능'), commitApproved: true, legacyFingerprint });
  assert.equal(changed.requirements_approval_carried, undefined);
  const unchanged = await legacyRerun(t, { approvedText, text: approvedText, commitApproved: true, legacyFingerprint });
  assert.equal(unchanged.requirements_approval_carried?.fingerprint_version, REQUIREMENTS_FINGERPRINT_VERSION);
  const unprovable = await legacyRerun(t, { approvedText, text: approvedText, commitApproved: false, legacyFingerprint });
  assert.equal(unprovable.requirements_approval_carried, undefined);
});

test('old pending carries and documents changed after a new comparison cannot unlock approval', async (t) => {
  const { workspace, planSetId, specPath } = await consumerWorkflow(t, '게시글 삭제');
  const path = join(workspace, specPath('requirements.md'));
  const approved = document() + decision('작성자만 삭제 가능');
  await mkdir(join(path, '..'), { recursive: true });
  await writeFile(path, approved);
  const old = await rerun(approved, approved);
  delete old.requirements_approval_carried.fingerprint_version;
  assert.equal(carriedRequirementsApproval(old), null);
  await assert.rejects(assertRequirementsApproval({ root: workspace, state: old, stage: 'tactical-design', planSetId }), /Requirements approval answer was not recorded/);
  const current = await rerun(approved, approved);
  assert.ok(carriedRequirementsApproval(current));
  await writeFile(path, approved.replace('작성자만 삭제 가능', '운영자도 삭제 가능'));
  await assert.rejects(assertRequirementsApproval({ root: workspace, state: current, stage: 'tactical-design', planSetId }), /Fixed requirements document changed/);
});

test('same-execution reuse and explicit approval refuse edits or removal after requirements finish', async (t) => {
  const { workspace, planSetId, specPath, approveRequirements } = await consumerWorkflow(t, '게시글 삭제');
  const path = join(workspace, specPath('requirements.md'));
  const approved = document() + decision('작성자만 삭제 가능');
  await mkdir(join(path, '..'), { recursive: true });
  await writeFile(path, approved);
  const state = await rerun(approved, approved);
  const fixed = state.stages.requirements;
  const design = state.stages['tactical-design'];
  delete design.stale;
  design.requirements_approval = fixed.execution_id;
  const check = (approval) => assertRequirementsApproval({ root: workspace, state, stage: 'tactical-design', planSetId, approval });
  await assert.doesNotReject(check());
  const [, , , answer] = await approveRequirements();
  const approval = { execution_id: fixed.execution_id, answer };
  await assert.doesNotReject(check(approval));
  await writeFile(path, approved.replace('작성자만 삭제 가능', '운영자도 삭제 가능'));
  await assert.rejects(check(), /Fixed requirements document changed/);
  await assert.rejects(check(approval), /Fixed requirements document changed/);
  const stored = fixed.requirements_fingerprint;
  fixed.requirements_fingerprint = { digest: stored.digest };
  await assert.doesNotReject(check());
  fixed.requirements_fingerprint = stored;
  await rm(path);
  await assert.rejects(check(), /Fixed requirements document changed/);
});

test('approval accepts a split unchanged requirements document and refuses a change in either file', async (t) => {
  const { workspace, planSetId, specPath } = await consumerWorkflow(t, '게시글 삭제');
  const path = join(workspace, specPath('requirements.md'));
  const reviewPath = join(workspace, specPath('requirements-review.md'));
  const approved = `${document()}${decision('작성자만 삭제 가능 — 출처: 사용자 답변')}\n## 7. 기록\n\n- 삭제 권한을 확인했다.\n`;
  await mkdir(join(path, '..'), { recursive: true });
  assert.equal(writeSplitRequirements(workspace, planSetId, approved), true);
  const [md, review] = [await readFile(path, 'utf8'), await readFile(reviewPath, 'utf8')];
  assert.doesNotMatch(md, /출처/);
  const state = await rerun(approved, approved);
  state.stages['tactical-design'].requirements_approval = state.stages.requirements.execution_id;
  delete state.stages['tactical-design'].stale;
  const check = () => assertRequirementsApproval({ root: workspace, state, stage: 'tactical-design', planSetId });
  await assert.doesNotReject(check());
  await writeFile(path, md.replace('작성자만 삭제 가능', '운영자도 삭제 가능'));
  await assert.rejects(check(), /Fixed requirements document changed/);
  await writeFile(path, md);
  await writeFile(reviewPath, review.replace('사용자 답변', '추정'));
  await assert.rejects(check(), /Fixed requirements document changed/);
});

test('the installed merged requirements terminal transition carries exact content but not a changed common decision', async (t) => {
  const { workspace, planSetId, specPath } = await consumerWorkflow(t, '게시글 삭제');
  const path = join(workspace, specPath('requirements.md'));
  const statePath = join(workspace, '.io/runtime/orchestrator/state.json');
  const original = JSON.parse(await readFile(statePath, 'utf8'));
  const installed = (name) => import(pathToFileURL(join(workspace, '.harness/src/workflow', name)).href);
  const { recordExecutionState } = await installed('execution-state.mjs');
  const { assertRequirementsApproval: installedAssert } = await installed('user-inputs.mjs');
  const approved = document().replace('# 요구사항 명세', '# 요구사항 명세\n\n- 상태: fixed').replace('## 2. 업무', '## 기존 업무') + decision('작성자만 삭제 가능');
  await mkdir(join(path, '..'), { recursive: true });
  for (const [label, text] of [['same', approved], ['changed', approved.replace('작성자만 삭제 가능', '운영자도 삭제 가능')]]) {
    const state = structuredClone(original);
    state.current_stage = 'requirements';
    state.stages.requirements = { execution_id: 'requirements-2', status: 'running', attempts: [{ execution_id: 'requirements-1', status: 'completed', code: 'OK', requirements_fingerprint: requirementsFingerprint(approved) }] };
    state.stages['tactical-design'] = { execution_id: 'design-1', status: 'completed', code: 'OK', requirements_approval: 'requirements-1', stale: { owner_stage: 'requirements' } };
    await writeFile(statePath, JSON.stringify(state));
    await writeFile(path, text);
    // The stage commits its documents before the runner records it.
    for (const args of [['add', '--', specPath('requirements.md')], ['commit', '-qm', label, '--', specPath('requirements.md')]]) assert.equal(spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: workspace }).status, 0);
    const input = { execution_id: 'requirements-2', skill: 'requirements', session_directory: join(workspace, '.io'), context: { stage_id: 'requirements', plan_set_id: planSetId } };
    await recordExecutionState({ root: workspace, input, binding: { provider: 'codex', model: 'test', reasoning_effort: 'low' }, status: 'completed', code: 'OK' });
    const recorded = JSON.parse(await readFile(statePath, 'utf8'));
    assert.equal(recorded.stages.requirements.requirements_fingerprint.version, REQUIREMENTS_FINGERPRINT_VERSION);
    if (label === 'same') {
      assert.equal(recorded.requirements_approval_carried?.to_execution, 'requirements-2');
      await assert.doesNotReject(installedAssert({ root: workspace, state: recorded, stage: 'tactical-design', planSetId }));
    } else {
      assert.equal(recorded.requirements_approval_carried, undefined);
      await assert.rejects(installedAssert({ root: workspace, state: recorded, stage: 'tactical-design', planSetId }), /Requirements approval answer was not recorded/);
    }
  }
});

test('next launches the stage after a carried requirements approval instead of asking again, with or without a pending ask', async (t) => {
  const { workspace } = await consumerWorkflow(t, '게시글 삭제');
  const statePath = join(workspace, '.io/runtime/orchestrator/state.json');
  const pendingPath = join(workspace, '.io/runtime/orchestrator/next-pending.json');
  const original = JSON.parse(await readFile(statePath, 'utf8'));
  const sessionId = JSON.parse(await readFile(join(workspace, '.io/worktree.json'), 'utf8')).agent_sessions.orchestrator.session_id;
  await codexTranscript(workspace, sessionId);
  for (const pending of [false, true]) {
    const state = structuredClone(original);
    state.current_stage = 'requirements';
    state.status = 'waiting';
    for (const id of ['discover', 'grill', 'requirements-grill', 'interface']) state.stages[id] = { ...state.stages[id], execution_id: `${id}-1`, status: 'completed', code: 'OK' };
    await mkdir(join(workspace, '.io/runtime/executions/requirements-2'), { recursive: true });
    await writeFile(join(workspace, '.io/runtime/executions/requirements-2/result.json'), JSON.stringify({ schema_version: 1, skill: 'requirements', status: 'completed', code: 'OK', summary: 'carried summary', artifacts: [], questions: [] }));
    state.stages.requirements = { execution_id: 'requirements-2', status: 'completed', code: 'OK', finished_at: '2026-12-01T10:00:00.000Z', result_ref: 'runtime/executions/requirements-2/result.json' };
    state.stages['tactical-design'] = { execution_id: 'design-1', status: 'blocked', code: 'DEPENDENCY_INCOMPLETE', requirements_approval: 'requirements-1' };
    state.requirements_approval_carried = { from_execution: 'requirements-1', to_execution: 'requirements-2', basis: 'content_unchanged', fingerprint_version: REQUIREMENTS_FINGERPRINT_VERSION, at: '2026-12-01T10:00:00.000Z' };
    await writeFile(statePath, JSON.stringify(state));
    await writeFile(pendingPath, pending ? JSON.stringify({ stage_id: 'requirements', status: 'completed', code: 'OK', questions: [], instruction: 'approval', asked_at: '2026-12-01T10:01:00.000Z' }) : 'null\n');
    const run = spawnSync(process.execPath, [join(workspace, '.harness/scripts/harness.mjs'), 'next'], { cwd: workspace, encoding: 'utf8', env: { ...process.env, CODEX_THREAD_ID: sessionId } });
    const out = JSON.parse(run.stdout);
    // The blocked design-1 has no prepared input in this fixture, so the launch itself stops at INPUT_NOT_FOUND: what is
    // checked is that next went on to tactical-design and did not ask the approval again.
    assert.notEqual(out.kind, 'ask', run.stdout.slice(0, 600));
    assert.equal(out.stage_id, 'tactical-design', run.stdout.slice(0, 600));
    assert.equal(JSON.parse(await readFile(pendingPath, 'utf8')), null);
  }
});
