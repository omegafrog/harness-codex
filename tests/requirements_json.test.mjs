import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { validate, render, passesWriteError } from '../.harness/src/workflow/requirements-json.mjs';
import { bizBlocks, checkRequirementsDocument } from '../.harness/src/workflow/requirements-document-gate.mjs';
import { GATE_ERROR_CODES } from '../.harness/src/workflow/gate-error.mjs';
import { writeStructureError } from '../.harness/src/workflow/write-structure.mjs';
import { isStageDocumentTarget } from '../.harness/src/workflow/stage-documents.mjs';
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
  assert.equal(isStageDocumentTarget('requirements-fix', 'ps-1', PATH), true);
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
  await state('requirements-fix');
  const refusal = decide('requirements-fix', flip) ?? '';
  assert.match(refusal, /REQUIREMENTS_PASSES_FORBIDDEN/);
  const reason = JSON.parse(refusal.replace(/^Harness: /, ''));
  assert.ok(reason.why && reason.fix);
  await state('tactical-code');
  assert.equal(decide('tactical-code', flip), null);
  assert.match(decide('tactical-code', JSON.stringify(doc([item(1)]))) ?? '', /REQUIREMENTS_ITEM_REMOVED/);
});
