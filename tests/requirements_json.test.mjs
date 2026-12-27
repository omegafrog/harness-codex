import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { validate, render, passesWriteError, parseBizMarkdown, syncBizMarkdown, bizItems, bizMarkdownMismatch, migrateRequirementsJson, renderRequirementsMarkdown } from '../.harness/src/workflow/requirements-json.mjs';
import { checkDesignFreeze } from '../.harness/src/workflow/design-freeze-gate.mjs';
import { readFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { bizBlocks, checkRequirementsDocument, evaluateRequirementsDocumentGate } from '../.harness/src/workflow/requirements-document-gate.mjs';
import { GATE_ERROR_CODES } from '../.harness/src/workflow/gate-error.mjs';
import { writeStructureError } from '../.harness/src/workflow/write-structure.mjs';
import { isStageDocumentTarget } from '../.harness/src/workflow/stage-documents.mjs';
import { joinRequirements, readFullRequirements, splitRequirements, writeSplitRequirements } from '../.harness/src/workflow/requirements-review.mjs';
import { writeGuardDecision } from '../.harness/scripts/harness-write-guard.mjs';

const item = (n, extra = {}) => ({ id: `BIZ-0${n}`, context: '게시판', actor: '회원: 글을 쓸 수 있다', trigger: '회원이 글을 제출한다', response: '글이 저장된다', exceptions: [`EX-0${n} 제목이 비면 거절된다`], done_when: [`AC-0${n} 저장된 글이 목록에 보인다`], passes: false, ...extra });
const doc = (items = [item(1), item(2)]) => ({ schema_version: 1, plan_set_id: 'ps-1', items });
const PATH = 'docs/specs/ps-1/requirements.json';

test('validate accepts a well-formed document and reports each defect with code, why and fix', () => {
  assert.deepEqual(validate(doc()), []);
  assert.deepEqual(validate(doc([item(1, { exceptions: ['없음 — 조회만 한다'] })])), []);
  const errors = validate(doc([item(1, { id: 'X', passes: 'no', done_when: [] }), item(2, { actor: '', extra: 1 }), item(3, { exceptions: ['EX-01 중복'] })]));
  assert.ok(errors.length >= 5);
  for (const error of errors) {
    assert.equal(error.code, 'REQUIREMENTS_JSON_INVALID');
    assert.ok(error.why && error.fix, JSON.stringify(error));
  }
  assert.ok(GATE_ERROR_CODES.REQUIREMENTS_JSON_INVALID && GATE_ERROR_CODES.REQUIREMENTS_FIELD_LOCKED);
  assert.equal(validate([])[0].code, 'REQUIREMENTS_JSON_INVALID');
});

test('render is deterministic and the requirements gate parses back the same ids and actors', () => {
  const json = doc();
  const markdown = render(json);
  assert.equal(markdown, render(structuredClone(json)));
  const blocks = bizBlocks(markdown.split('\n'));
  assert.deepEqual(blocks.map((block) => block.id), ['BIZ-01', 'BIZ-02']);
  for (const block of blocks) {
    const actor = [...block.fields.entries()].find(([key]) => key === '업무 주체');
    assert.ok(actor, 'actor field parsed');
  }
  assert.match(markdown, /^- 업무 주체: 회원: /m);
  const errors = checkRequirementsDocument({ requirements: `# 요구사항\n\n## 2. 업무\n\n${markdown}`, stage: 'requirements-fix' }) ?? [];
  assert.equal((Array.isArray(errors) ? errors : errors.errors ?? []).filter((error) => error.code === 'DUPLICATE_FIELD').length, 0);
});

test('a requirements.json write is checked against the schema, other JSON only for syntax', () => {
  assert.equal(writeStructureError(PATH, JSON.stringify(doc())), null);
  assert.equal(writeStructureError(PATH, JSON.stringify(doc([item(1, { done_when: [] })]))).code, 'REQUIREMENTS_JSON_INVALID');
  assert.equal(writeStructureError(PATH, '{').code, 'WRITE_JSON_INVALID');
  assert.equal(writeStructureError('docs/specs/ps-1/other.json', '{"a":1}'), null);
});

test('requirements.json is owned by the requirements.md owners and by tactical-code and e2e-test', () => {
  assert.equal(isStageDocumentTarget('requirements', 'ps-1', PATH), true);
  assert.equal(isStageDocumentTarget('tactical-code', 'ps-1', PATH), true);
  assert.equal(isStageDocumentTarget('e2e-test', 'ps-1', PATH), true);
  assert.equal(isStageDocumentTarget('tactical-code', 'ps-1', 'docs/specs/ps-1/requirements.md'), false);
  assert.equal(isStageDocumentTarget('to-ticket', 'ps-1', PATH), false);
});

test('the passes guard compares old and new content structurally', () => {
  const before = JSON.stringify(doc());
  const flip = JSON.stringify(doc([item(1, { passes: true }), item(2)]));
  assert.equal(passesWriteError({ skills: ['requirements-fix'], before, after: flip }).code, 'REQUIREMENTS_PASSES_FORBIDDEN');
  assert.equal(passesWriteError({ skills: ['requirements-fix'], before: undefined, after: flip }).code, 'REQUIREMENTS_PASSES_FORBIDDEN');
  assert.equal(passesWriteError({ skills: ['requirements-fix'], before, after: JSON.stringify(doc([item(1, { actor: '관리자: 쓴다' }), item(2), item(3)])) }), null);
  assert.equal(passesWriteError({ skills: ['tactical-code'], before, after: flip }), null);
  assert.equal(passesWriteError({ skills: ['e2e-test'], before, after: JSON.stringify(doc([item(1, { passes: true, response: '다름' }), item(2)])) }).code, 'REQUIREMENTS_FIELD_LOCKED');
  assert.equal(passesWriteError({ skills: ['tactical-code'], before, after: JSON.stringify(doc([item(1), item(2), item(3)])) }).code, 'REQUIREMENTS_FIELD_LOCKED');
  assert.equal(passesWriteError({ skills: ['tactical-code'], before, after: JSON.stringify(doc([item(1)])) }).code, 'REQUIREMENTS_ITEM_REMOVED');
  for (const error of [passesWriteError({ skills: ['requirements-fix'], before, after: JSON.stringify(doc([item(2)])) })]) {
    assert.equal(error.code, 'REQUIREMENTS_ITEM_REMOVED');
    assert.ok(error.why && error.fix);
  }
});

test('the write guard refuses a running stage worker that sets passes it does not own', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'requirements-json-guard-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, '.io/runtime/orchestrator'), { recursive: true });
  await mkdir(join(root, 'docs/specs/ps-1'), { recursive: true });
  await writeFile(join(root, '.io/worktree.json'), JSON.stringify({ schema_version: 1, state: 'active', plan_set_id: 'ps-1', workspace: root }));
  await writeFile(join(root, PATH), JSON.stringify(doc()));
  const decide = (skill, content) => writeGuardDecision({ hook_event_name: 'PreToolUse', session_id: 's', cwd: root, tool_name: 'Write', agent_id: 'agent-1', agent_type: 'workflow_stage', tool_input: { file_path: join(root, PATH), content } }, {});
  const state = (skill) => writeFile(join(root, '.io/runtime/orchestrator/state.json'), JSON.stringify({ stages: { s: { status: 'running', native_managed: true, execution_id: 'e1', skill } } }));
  const flip = JSON.stringify(doc([item(1, { passes: true }), item(2)]));
  await state('requirements');
  const refusal = decide('requirements', flip) ?? '';
  assert.match(refusal, /REQUIREMENTS_PASSES_FORBIDDEN/);
  const reason = JSON.parse(refusal.replace(/^Harness: /, ''));
  assert.ok(reason.why && reason.fix);
  await state('tactical-code');
  assert.equal(decide('tactical-code', flip), null);
  assert.match(decide('tactical-code', JSON.stringify(doc([item(1)]))) ?? '', /REQUIREMENTS_ITEM_REMOVED/);
});

// ---- D5b ----
const LEGACY_MD = ['# 요구사항 명세', '', '## 2. 업무', '', '### BIZ-01 게시글 작성 (SD-01)', '', '- 업무 목적: 회원이 글을 남긴다', '- 업무 주체: 회원: 글을 쓸 수 있다', '- 예외 시나리오:', '  - EX-01 제목이 비면 거절된다', '- 완료 조건:', '  - AC-01 저장된 글이 목록에 보인다', '- 출처: 인터뷰', '', '## 3. 용어', ''].join('\n');

test('syncBizMarkdown replaces only the owned BIZ fields, keeps hand-written fields and is idempotent', () => {
  const json = doc([item(1), item(2)]);
  const synced = syncBizMarkdown(LEGACY_MD, json);
  assert.match(synced, /### BIZ-01 게시글 작성 \(SD-01\)\n\n- 컨텍스트: 게시판\n/);
  assert.match(synced, /- 업무 목적: 회원이 글을 남긴다/);
  assert.match(synced, /- 출처: 인터뷰/);
  assert.match(synced, /### BIZ-02\n/);
  assert.ok(synced.indexOf('### BIZ-02') < synced.indexOf('## 3. 용어'));
  assert.equal(syncBizMarkdown(synced, json), synced);
  assert.deepEqual(parseBizMarkdown(synced), json.items);
});

test('bizMarkdownMismatch rejects a hand-edited BIZ field with REQUIREMENTS_MD_STALE and the render command', () => {
  const json = doc([item(1)]);
  const synced = syncBizMarkdown(LEGACY_MD, json);
  assert.equal(bizMarkdownMismatch({ markdown: synced, json, planSetId: 'ps-1' }), null);
  const error = bizMarkdownMismatch({ markdown: synced.replace('- 응답: 글이 저장된다', '- 응답: 손으로 고침'), json, planSetId: 'ps-1' });
  assert.equal(error.code, 'REQUIREMENTS_MD_STALE');
  assert.equal(error.id, 'BIZ-01');
  assert.ok(error.why && error.fix.includes('harness-requirements.mjs render --plan-set-id ps-1'));
  assert.ok(GATE_ERROR_CODES.REQUIREMENTS_MD_STALE);
});

test('migration creates requirements.json once with passes false; bizItems and the gates read JSON and legacy md alike', async () => {
  const root = await mkdtemp(join(tmpdir(), 'req-json-d5b-'));
  try {
    await mkdir(join(root, 'docs/specs/ps-1'), { recursive: true });
    await writeFile(join(root, 'docs/specs/ps-1/requirements.md'), LEGACY_MD);
    const legacy = bizItems(root, 'ps-1');
    assert.equal(legacy[0].actor, '회원: 글을 쓸 수 있다');
    const migrated = migrateRequirementsJson(root, 'ps-1');
    assert.deepEqual(migrated, { path: PATH, items: 1, invalid: 0 });
    assert.equal(migrateRequirementsJson(root, 'ps-1'), null);
    const json = JSON.parse(await readFile(join(root, PATH), 'utf8'));
    assert.equal(json.items[0].passes, false);
    const md = await readFile(join(root, 'docs/specs/ps-1/requirements.md'), 'utf8');
    assert.equal(bizMarkdownMismatch({ markdown: md, json, planSetId: 'ps-1' }), null);
    // Parity: the accessor gives the same items from requirements.json as the parser gave from the legacy md.
    assert.deepEqual(bizItems(root, 'ps-1'), legacy);
    const api = ['| 엔드포인트 | 요구 | 호출 주체 |', '|---|---|---|', '| POST /posts | BIZ-01 | 관리자 |'].join('\n');
    const run = (items) => checkDesignFreeze({ requirements: LEGACY_MD, tacticalDesign: '', documents: { api }, bizItems: items }).errors.filter((e) => e.code === 'CALLER_NOT_BIZ_ACTOR');
    assert.deepEqual(run(bizItems(root, 'ps-1')), run(null));
    // The render command regenerates the md from an edited requirements.json.
    json.items[0].response = '글이 저장되고 알림이 간다';
    await writeFile(join(root, PATH), JSON.stringify(json));
    execFileSync(process.execPath, [join(process.cwd(), '.harness/scripts/harness-requirements.mjs'), 'render', '--plan-set-id', 'ps-1', '--root', root]);
    assert.match(await readFile(join(root, 'docs/specs/ps-1/requirements.md'), 'utf8'), /- 응답: 글이 저장되고 알림이 간다/);
    assert.equal(renderRequirementsMarkdown(root, 'ps-1').changed, false);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('a receive rejects a BIZ edit made only in the draft requirements.md and accepts a json-only change', async () => {
  const root = await mkdtemp(join(tmpdir(), 'biz-hand-edit-'));
  const git = (...args) => execFileSync('git', ['-C', root, '-c', 'user.name=T', '-c', 'user.email=t@example.test', ...args], { encoding: 'utf8' });
  try {
    await mkdir(join(root, 'docs/specs/ps-1'), { recursive: true });
    const md = join(root, 'docs/specs/ps-1/requirements.md');
    const committed = syncBizMarkdown(LEGACY_MD, doc([item(1)]));
    await writeFile(md, committed);
    await writeFile(join(root, PATH), JSON.stringify(doc([item(1)])));
    git('init', '-q'); git('add', '.'); git('commit', '-qm', 'base');
    const run = async () => (await evaluateRequirementsDocumentGate({ root, draftExecutionId: 'exec-1', input: { skill: 'requirements', execution_id: 'exec-1', context: { plan_set_id: 'ps-1' } }, envelope: { status: 'action_required' } }))
      .errors.filter((error) => error.code === 'REQUIREMENTS_MD_HAND_EDIT');
    await writeFile(md, committed.replace('- 응답: 글이 저장된다', '- 응답: 손으로 고침'));
    const [error] = await run();
    assert.match(error.message, /BIZ-01 field response.*requirements\.json/);
    await writeFile(md, committed);
    await writeFile(join(root, PATH), JSON.stringify(doc([item(1, { response: '글이 게시된다' })])));
    assert.deepEqual(await run(), []);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('the review records move to requirements-review.md and join back to the same text', async (t) => {
  const full = ['# 요구사항', '', '## 2. 업무', '', '### BIZ-01 글 등록', '- INV-01: 제목이 있다 — 출처: 사용자 답변', '',
    '## 6. 공통', '', '### 6.5 업무 결정 점검', '', '| BIZ | 축 |', '|---|---|', '| BIZ-01 | 결과 |', '',
    '### 6.6 빈틈 검토', '', '없음', '', '### 6.7 추가', '', '없음', '', '## 7. 출처 기록', '', '| ID | 출처 | 참조 |', '|---|---|---|', '| INV-01 | 사용자 답변 | - |', ''].join('\n');
  const split = splitRequirements(full);
  assert.doesNotMatch(split.requirements, /6\.5|6\.6|출처/);
  assert.match(split.requirements, /6\.7/);
  assert.match(split.review, /6\.5[\s\S]*6\.6[\s\S]*## 7\. 출처 기록[\s\S]*BIZ-01 :: INV-01 :: - :: — 출처: 사용자 답변/);
  assert.equal(joinRequirements(split.requirements, split.review), full);
  assert.equal(splitRequirements(split.requirements, split.review).requirements, split.requirements);

  const elsewhere = '# 요구사항\n\n## 1. 서브도메인 후보\n\n| SD-01 | 근거 — 출처: 요청 원문 | fixed |\n\n### 1.1 바운디드 컨텍스트\n\n| board | 수명이 일치한다. 출처: BIZ-01, CONTEXT-MAP.md | 출처 연결 |\n\n### 1.2 분류\n\n경계를 유지한다 — 출처: 요청 해석\n\n- 범위를 다룬다 — 출처: 요청 원문\n\n| 상태 | 출처 |\n';
  const moved = splitRequirements(elsewhere);
  assert.doesNotMatch(moved.requirements, /출처:/);
  assert.match(moved.requirements, /\| 출처 연결 \|[\s\S]*\| 상태 \| 출처 \|/);
  assert.equal(joinRequirements(moved.requirements, moved.review), elsewhere);
  assert.deepEqual(splitRequirements(moved.requirements, moved.review), moved);

  const root = await mkdtemp(join(tmpdir(), 'review-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'docs/specs/ps-1'), { recursive: true });
  await writeFile(join(root, 'docs/specs/ps-1/requirements.md'), full);
  assert.equal(writeSplitRequirements(root, 'ps-1'), true);
  assert.equal(writeSplitRequirements(root, 'ps-1'), false);
  assert.equal(readFullRequirements(root, 'ps-1'), full);
  assert.equal(isStageDocumentTarget('requirements', 'ps-1', 'docs/specs/ps-1/requirements-review.md'), true);
  assert.equal(isStageDocumentTarget('tactical-code', 'ps-1', 'docs/specs/ps-1/requirements-review.md'), false);
});
