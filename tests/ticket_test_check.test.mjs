import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { missingTicketTests, namedTests } from '../.harness/src/workflow/ticket-test-check.mjs';

const table = (rows) => `# t\n\n## 소유 규칙과 검증\n\n| 요구 | 내용 | 강제 위치 | 검증 테스트(파일 — 테스트 이름) |\n|---|---|---|---|\n${rows}\n\n## 컨텍스트 경계\n`;
const setup = (tickets, files = {}) => {
  const root = mkdtempSync(join(tmpdir(), 'ttc-'));
  mkdirSync(join(root, 'docs/plans/ps'), { recursive: true });
  for (const [id, text] of Object.entries(tickets)) writeFileSync(join(root, 'docs/plans/ps', `${id}.md`), text);
  for (const [file, text] of Object.entries(files)) { mkdirSync(join(root, file, '..'), { recursive: true }); writeFileSync(join(root, file), text); }
  return root;
};
const row = '| INV-01 | x | y | `test/a.test.mjs` — `rejectsLongBody` |';

test('missing test file is reported', () => {
  const root = setup({ a: table(row) });
  assert.deepEqual(missingTicketTests({ root, planSetId: 'ps', planId: 'a' }), ['test/a.test.mjs (test file does not exist)']);
});
test('missing test name is reported, present name accepted', () => {
  const root = setup({ a: table(row) }, { 'test/a.test.mjs': "test('other', () => {});" });
  assert.match(missingTicketTests({ root, planSetId: 'ps', planId: 'a' })[0], /rejectsLongBody/);
  writeFileSync(join(root, 'test/a.test.mjs'), 'void rejectsLongBody();');
  assert.deepEqual(missingTicketTests({ root, planSetId: 'ps', planId: 'a' }), []);
});
test('prose test names only require the file; unparseable tables are skipped', () => {
  const prose = setup({ a: table('| AC-01 | x | y | `test/a.test.mjs` — 1001자 본문은 거부한다 |') }, { 'test/a.test.mjs': '' });
  assert.deepEqual(missingTicketTests({ root: prose, planSetId: 'ps', planId: 'a' }), []);
  for (const text of ['no table', table('| AC-01 | x | y | Java 단위 테스트로 확인한다 |'), table('| none |'), table('| AC | x | y | `test/*.mjs` — foo |')]) {
    assert.deepEqual(namedTests(text), text.includes('*') ? [] : [], text);
  }
  assert.deepEqual(namedTests('frontend: true\n' + table(row)), []);
});
test('each ticket of a batch is checked on its own', () => {
  const root = setup({ a: table(row), b: table('| INV-02 | x | y | `test/b.test.mjs` — `okB` |') }, { 'test/a.test.mjs': 'rejectsLongBody' });
  assert.deepEqual(missingTicketTests({ root, planSetId: 'ps', planId: 'a' }), []);
  assert.equal(missingTicketTests({ root, planSetId: 'ps', planId: 'b' }).length, 1);
});
test('the gate and GUIDE carry the rule', () => {
  assert.match(readFileSync('.harness/scripts/harness-native-stage.mjs', 'utf8'), /ticket_checklist_check/);
  const guide = readFileSync('.harness/internal-skills/tactical-code/GUIDE.md', 'utf8');
  assert.match(guide, /design-granularity\.md/);
  assert.match(guide, /DEFERRED/);
  assert.match(guide, /ticket_checklist_check/);
});
