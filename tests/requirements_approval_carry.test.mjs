import './support/trusted-codex-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseBizList, readContextAllocation } from '../.harness/src/workflow/domain-model-gate.mjs';
import { checkRequirementsDocument } from '../.harness/src/workflow/requirements-document-gate.mjs';
import { carryRequirementsApproval, requirementsFingerprint } from '../.harness/src/workflow/requirements-approval-carry.mjs';
import { assertRequirementsApproval } from '../.harness/src/workflow/user-inputs.mjs';
import { carriedRequirementsApproval, finishNext } from '../.harness/src/workflow/stage-cli.mjs';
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
    const producer = checkRequirementsDocument({ requirements: text, stage: 'bounded-context', complete: true }).errors.filter((error) => error.code === 'BIZ_ALLOCATION_MALFORMED');
    assert.deepEqual(producer.map((error) => error.id), consumer.errors.map((error) => error.context), kind);
    assert.ok(producer.every((error) => error.owner_stage === 'bounded-context'));
    if (kind === 'good') assert.deepEqual([...consumer.contexts], [['posting', ['BIZ-01', 'BIZ-02', 'BIZ-03']], ['moderation', ['BIZ-04', 'BIZ-05', 'BIZ-06']]]);
    else assert.equal(producer.length, 2);
  }
});

const rerun = async (approvedText, text) => {
  const state = { stages: { 'domain-model': { status: 'completed', code: 'OK', execution_id: 'domain-model-1', requirements_approval: 'bounded-context-1', stale: { owner_stage: 'requirements-fix' } } } };
  const entry = { status: 'completed', code: 'OK', execution_id: 'bounded-context-2', finished_at: '2026-12-01T10:00:00.000Z', attempts: [{ execution_id: 'bounded-context-1', requirements_fingerprint: requirementsFingerprint(approvedText) }] };
  await carryRequirementsApproval({ state, entry, text, executionId: 'bounded-context-2', now: entry.finished_at });
  state.stages['bounded-context'] = entry;
  return state;
};

test('a notation-only rerun carries the approval and continues to domain-model', async (t) => {
  const { workspace, planSetId, specPath } = await consumerWorkflow(t, '게시글 삭제');
  await mkdir(join(workspace, specPath('requirements.md'), '..'), { recursive: true });
  const text = document({ allocation: ['BIZ-01~03', 'BIZ-04~BIZ-06'] });
  await writeFile(join(workspace, specPath('requirements.md')), text);
  const state = await rerun(document(), text);
  assert.deepEqual({ ...state.requirements_approval_carried, at: undefined }, { from_execution: 'bounded-context-1', to_execution: 'bounded-context-2', basis: 'content_unchanged', at: undefined });
  await assert.doesNotReject(assertRequirementsApproval({ root: workspace, state, stage: 'domain-model', planSetId }));
  const next = finishNext({ status: 'completed', code: 'OK', stageId: 'bounded-context', executionId: 'bounded-context-2', staleOrder: ['domain-model'], requirementsApprovalCarried: carriedRequirementsApproval(state) });
  assert.match(next, /^Continue without asking/);
  assert.match(next, /--stage-id domain-model\b/);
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
    await assert.rejects(assertRequirementsApproval({ root: workspace, state, stage: 'domain-model', planSetId }), /Requirements approval answer was not recorded/);
    assert.match(finishNext({ status: 'completed', code: 'OK', stageId: 'bounded-context', executionId: 'bounded-context-2', staleOrder: ['domain-model'], priorApprovalAt: '2026-12-01T09:00:00.000Z' }), /re-approval/);
  }
});

// An approval recorded before fingerprints existed: the approved attempt has none, so the runner reads requirements.md
// from the commit that attempt made (resolved by its run window, never by the commit message).
async function legacyRerun(t, { approvedText, text, commitApproved }) {
  const root = await mkdtemp(join(tmpdir(), 'carry-legacy-'));
  t.after(() => execFileSync('rm', ['-rf', root]));
  const g = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_DATE: '2026-12-01T09:00:30Z', GIT_COMMITTER_DATE: '2026-12-01T09:00:30Z' } });
  g('init', '-q'); g('config', 'user.email', 't@example.invalid'); g('config', 'user.name', 't');
  const path = 'docs/specs/plan-1/requirements.md';
  await mkdir(join(root, 'docs/specs/plan-1'), { recursive: true });
  await writeFile(join(root, 'README.md'), 'x');
  g('add', '.'); g('commit', '-qm', 'unrelated');
  if (commitApproved) { await writeFile(join(root, path), approvedText); g('add', '.'); g('commit', '-qm', 'any message'); }
  const state = { stages: { 'domain-model': { status: 'completed', code: 'OK', execution_id: 'domain-model-1', requirements_approval: 'bounded-context-1' } } };
  const entry = { status: 'completed', code: 'OK', execution_id: 'bounded-context-2', attempts: [{ execution_id: 'bounded-context-1', started_at: '2026-12-01T09:00:00.000Z', finished_at: '2026-12-01T09:01:00.000Z' }] };
  await carryRequirementsApproval({ root, state, entry, text, executionId: 'bounded-context-2', planSetId: 'plan-1', now: '2026-12-01T10:00:00.000Z' });
  return state;
}

test('an approval without a stored fingerprint carries when its committed document normalizes to the same content', async (t) => {
  const state = await legacyRerun(t, { approvedText: document(), text: document({ allocation: ['BIZ-01~03', 'BIZ-04~BIZ-06'] }), commitApproved: true });
  assert.equal(state.requirements_approval_carried?.from_execution, 'bounded-context-1');
  assert.equal(state.requirements_approval_carried?.basis, 'content_unchanged');
});

test('an approval without a stored fingerprint and without a resolvable commit asks for re-approval', async (t) => {
  const state = await legacyRerun(t, { approvedText: document(), text: document(), commitApproved: false });
  assert.equal(state.requirements_approval_carried, undefined);
});

test('the carry wins over the approval request that harness-context also signals (requirementsPresent)', () => {
  const carried = { from_execution: 'bounded-context-1', to_execution: 'bounded-context-2', basis: 'content_unchanged' };
  const next = finishNext({ status: 'completed', code: 'OK', stageId: 'bounded-context', executionId: 'bounded-context-2', staleOrder: ['domain-model'], requirementsPresent: true, requirementsRecheck: { applies: true, ok: true }, priorApprovalAt: '2026-12-01T09:00:00.000Z', requirementsApprovalCarried: carried });
  assert.match(next, /^Continue without asking/);
  const failing = finishNext({ status: 'completed', code: 'OK', stageId: 'bounded-context', executionId: 'bounded-context-2', requirementsPresent: true, requirementsRecheck: { applies: true, ok: false, errors: [{}], notice_ko: 'x' }, requirementsApprovalCarried: carried });
  assert.match(failing, /^Do not ask for the requirements approval yet/);
});
