import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { FRESH_AGENT_TYPES, HELPER_SKILLS } from '../.harness/scripts/harness-fresh-agent.mjs';
import { interfaceSectionAssignment, interfaceSectionAssignmentText, sectionReplyCheck } from '../.harness/src/workflow/interface-section-assignment.mjs';
import { referenceBlocks } from '../.harness/src/workflow/stage-references.mjs';

const url = (p) => new URL(`../${p}`, import.meta.url);

test('interface_section_writer is wired as a fresh high-performance helper', () => {
  assert.ok(FRESH_AGENT_TYPES.includes('interface_section_writer'));
  assert.equal(HELPER_SKILLS.interface_section_writer, 'interface-section-writer');
  assert.match(readFileSync(url('.harness/internal-skills/interface-section-writer/GUIDE.md'), 'utf8'), /model_tier: high_performance/);
  assert.ok(existsSync(url('.codex/agents/interface_section_writer.toml')));
  assert.match(readFileSync(url('.claude/harness/scripts/harness-agent-admission.mjs'), 'utf8'), /interface_section_writer: 'interface-section-writer'/);
  assert.match(readFileSync(url('.harness/src/doctor/doctor.mjs'), 'utf8'), /agents\/interface_section_writer\.toml/);
  assert.match(readFileSync(url('.harness/src/workflow/execution-audit.mjs'), 'utf8'), /interface_section_writer/);
});

test('the injected assignment carries documents, feedback and earlier summaries; replies are validated', () => {
  const events = [{ event: 'SubagentStop', agent_type: 'interface_section_writer', section_result: { section: 'tactical-technology', document: 'docs/implementation/p1/technology.md', summary: 'stack fixed' } }];
  const a = interfaceSectionAssignment({ planSetId: 'p1', executionId: 'e1', input: { feedback_path: 'runtime/executions/e1/feedback.json', context: { document_draft_root: '/d' } }, events });
  const text = interfaceSectionAssignmentText(a);
  assert.match(text, /tactical-api: GUIDE .*tactical-api\/GUIDE\.md.*docs\/implementation\/p1\/api\.md; draft \/d\/docs\/implementation\/p1\/api\.md/);
  assert.match(text, /feedback.json/);
  assert.match(text, /tactical-technology: docs\/implementation\/p1\/technology\.md - stack fixed/);
  assert.equal(sectionReplyCheck('{"section":"tactical-data","status":"done","document":"docs/implementation/p1/data.md","summary":"s"}').section_reply_ok, true);
  // ui.md belongs to frontend design: interface has no UI section.
  assert.equal(sectionReplyCheck('{"section":"tactical-ui","status":"done","document":"docs/implementation/p1/ui.md","summary":"s"}').section_reply_ok, false);
  assert.equal(sectionReplyCheck('{"section":"update","status":"done","document":"docs/implementation/p1/api.md","summary":"s"}').section_reply_ok, true);
  const located = interfaceSectionAssignmentText(interfaceSectionAssignment({ planSetId: 'p1', executionId: 'e1', root: '/w', input: { context: {} } }));
  const [, script] = /`node (\S+) --workspace-root \/w --execution-id e1`/.exec(located);
  assert.ok(existsSync(url(script)), 'the design-freeze command names a real script');
  assert.equal(sectionReplyCheck('not json').section_reply_ok, false);
  assert.equal(sectionReplyCheck('{"section":"other","status":"done","document":"x"}').section_reply_ok, false);
});

test('the coordinator no longer gets the section templates inlined', async () => {
  const blocks = await referenceBlocks(new URL('..', import.meta.url).pathname, 'interface');
  assert.doesNotMatch(JSON.stringify(blocks), /tactical-api\/references\/template/);
});

test('without a feedback_path in the input, the execution feedback file is found under the session directory', async () => {
  const { mkdtempSync, mkdirSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const root = mkdtempSync(join(tmpdir(), 'isw-'));
  mkdirSync(join(root, '.io/runtime/executions/interface-e2'), { recursive: true });
  writeFileSync(join(root, '.io/runtime/executions/interface-e2/feedback.json'), '{"feedback":"x"}');
  const a = interfaceSectionAssignment({ planSetId: 'p1', executionId: 'interface-e2', root, input: { workspace_root: root, context: {} } });
  assert.equal(a.feedback_path, join(root, '.io/runtime/executions/interface-e2/feedback.json'));
  assert.equal(interfaceSectionAssignment({ planSetId: 'p1', executionId: 'interface-e3', root, input: { context: {} } }).feedback_path, null);
});

test('a technology.md in the old per-component form is converted once by the writer that owns it', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'old-technology-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, 'docs/implementation/p1/technology.md');
  mkdirSync(dirname(file), { recursive: true });
  const text = () => interfaceSectionAssignmentText(interfaceSectionAssignment({ planSetId: 'p1', executionId: 'interface-e9', root, input: { context: {} } }));
  assert.doesNotMatch(text(), /old form/);
  writeFileSync(file, '# 구현 기술 결정\n\n## 구성요소별 결정\n');
  assert.match(text(), /old form[\s\S]*사용 기술[\s\S]*tactical-design finding/);
  writeFileSync(file, '# 구현 기술 결정\n\n## 사용 기술\n');
  assert.doesNotMatch(text(), /old form/);
  const data = join(root, 'docs/implementation/p1/data.md');
  writeFileSync(data, '# 저장 상태와 데이터 아키텍처\n\n## 인프라 바인딩\n');
  assert.match(text(), /data\.md still has its old form[\s\S]*데이터 아키텍처[\s\S]*보존·일관성 제약[\s\S]*tactical-design finding/);
  assert.doesNotMatch(text(), /technology\.md still has its old form/);
  writeFileSync(data, '# 저장 상태와 데이터 아키텍처\n\n## 보존·일관성 제약\n');
  assert.doesNotMatch(text(), /old form/);
});

test('the data.md writer gets every rule, interface and Application Service of the design in one extracted file', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'harness-data-input-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const put = (path, text) => { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), text); };
  const assignment = () => interfaceSectionAssignment({ planSetId: 'p1', executionId: 'interface-e9', root, input: { context: {} } });
  assert.equal(assignment().data_input, null, 'without a design the writer reads the workspace itself');
  put('docs/specs/p1/requirements.md', '# 요구\n\n### BIZ-01 주문\n\n  - INV-01 [SC-01] 취소된 주문은 지우지 않는다\n  - EX-02 저장이 실패하면 거절한다\n  - AC-01 화면에 보인다\n');
  put('docs/specs/p1/tactical-design.md', '# 전술 설계\n\n## BC order\n\n| 모델 | 필드·구성 값 |\n|---|---|\n| Order | 긴 필드 설명 |\n\n| AS | 메서드 | 업무 | 호출 순서 | 트랜잭션 경계 | 사용 인터페이스 |\n|---|---|---|---|---|---|\n| AS-01 | place | BIZ-01 | 1. 저장한다 | T1: 주문 | OrderRepository |\n\n| 인터페이스 | 시그니처 | 소유 위치 | 사용 메서드 | 실패 계약 |\n|---|---|---|---|---|\n| OrderRepository | save(a) | order | AS-01.place | 긴 실패 계약 |\n');
  put('docs/implementation/p1/data.md', '# 저장\n\n## 저장 상태\n\n옛 상태\n\n## 인프라 바인딩\n\n| 컨텍스트 | 인터페이스 | 구현체 | 트랜잭션 공유 |\n|---|---|---|---|\n| order | OrderRepository | JpaOrder | 행 잠금 |\n');
  const old = assignment();
  const text = readFileSync(old.data_input.path, 'utf8');
  for (const needle of ['INV-01 [SC-01] 취소된 주문은 지우지 않는다', 'EX-02 저장이 실패하면', '- OrderRepository — AS-01.place', '- 트랜잭션 경계: T1: 주문', '- 호출 순서: 1. 저장한다', '옛 상태', '- OrderRepository: 행 잠금']) assert.ok(text.includes(needle), needle);
  assert.doesNotMatch(text, /AC-01|긴 필드|긴 실패 계약|JpaOrder/);
  assert.ok(interfaceSectionAssignmentText(old).includes(old.data_input.path));
  put('docs/implementation/p1/data.md', '# 저장\n\n## 저장 상태\n\n새 상태\n');
  assert.doesNotMatch(readFileSync(assignment().data_input.path, 'utf8'), /새 상태|옛 data\.md/);
});
