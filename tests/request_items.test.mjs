import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { RERUN_FEEDBACK } from '../.harness/src/workflow/answer-text.mjs';
import { checkWorkspaceTacticalDesign } from '../.harness/src/workflow/domain-model-gate.mjs';
import { requestItemErrors, requestItemsRejection } from '../.harness/src/workflow/request-items.mjs';
import { compactResult } from '../.harness/src/workflow/stage-cli.mjs';

const doc = (rows) => `# D\n<!-- tactical-design: context-components-v1 -->\n## BC alpha\n\n### Application Service\n\n| AS | 호출 순서 |\n|---|---|\n${Object.entries(rows).map(([id, text]) => `| ${id} | ${text} |\n`).join('')}`;
const item = (name, status = 'done', reason = null) => ({ item: name, status, reason });
const codes = (input) => requestItemErrors(input).map((error) => error.code);

test('every row the request names is listed, and a row said to be done has changed', () => {
  const before = doc({ 'AS-01': 'long', 'AS-02': 'long', 'AS-020': 'long' }), after = doc({ 'AS-01': 'short', 'AS-02': 'long', 'AS-020': 'long' });
  const request = 'AS-01, AS-02를 줄인다';
  assert.deepEqual(codes({ request, items: [], before, after }), ['REQUEST_ITEMS_MISSING']);
  assert.deepEqual(codes({ request, items: [item('AS-01')], before, after }), ['REQUEST_ITEM_UNLISTED']);
  assert.deepEqual(codes({ request, items: [item('AS-01'), item('AS-02')], before, after }), ['REQUEST_ITEM_UNCHANGED']);
  assert.deepEqual(codes({ request, items: [item('AS-01'), item('AS-02', 'not_done', '못 함')], before, after }), ['REQUEST_ITEM_NOT_DONE']);
  assert.deepEqual(codes({ request, items: [item('AS-01'), item('AS-02', 'already_met', '이미 짧다')], before, after }), []);
  assert.deepEqual(codes({ request, items: [item('AS-01'), item('AS-02', 'already_met')], before, after }), ['REQUEST_ITEM_REASON_MISSING']);
  assert.deepEqual(codes({ request: '이전 문서로 되돌린다', items: [item('복원')], before, after }), [], 'a request without row names is judged by its own list');
  assert.deepEqual(codes({ request: 'AS-02를 지운다', items: [item('AS-02 삭제')], before, after: doc({ 'AS-01': 'long' }) }), [], 'a removed row changed');
});

test('only a completed result of a real user request is judged, against the last commit', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'request-items-')); t.after(() => rmSync(root, { recursive: true, force: true }));
  const put = (path, text) => { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), text); };
  const session = join(root, '.io'), at = '.io/runtime/executions/run/';
  put('docs/specs/set/tactical-design.md', doc({ 'AS-01': 'long' }));
  execFileSync('git', ['init', '-q'], { cwd: root }); execFileSync('git', ['add', 'docs'], { cwd: root });
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'a'], { cwd: root });
  const schema = (field) => put(`${at}return.schema.json`, JSON.stringify({ properties: { result: { properties: field ? { request_items: {} } : {} } } }));
  put(`${at}feedback.json`, JSON.stringify({ feedback: 'AS-01을 줄인다' })); schema(true);
  const judge = (raw = {}, context = { user_revision: true }) => requestItemsRejection({ root, session, planSetId: 'set', executionId: 'run', input: { skill: 'tactical-design', context }, raw: { status: 'completed', code: 'OK', result: { request_items: [item('AS-01')] }, ...raw } });
  assert.equal((await judge()).errors[0].code, 'REQUEST_ITEM_UNCHANGED');
  assert.equal((await judge({ result: undefined, request_items: [item('AS-01')] })).errors[0].code, 'REQUEST_ITEM_UNCHANGED', 'a flat submission is read too');
  assert.equal(await judge({ status: 'failed', code: 'EXECUTION_ERROR' }), null);
  assert.equal(await judge({}, {}), null, 'not a user revision');
  schema(false); assert.equal(await judge(), null, 'prepared before the field existed'); schema(true);
  put(`${at}feedback.json`, JSON.stringify({ feedback: RERUN_FEEDBACK }));
  assert.equal(await judge(), null, 'a plain rerun asks for nothing');
});

test('the orchestrator sees the unfinished items', () => {
  assert.deepEqual(compactResult({ request_items: [item('AS-01'), item('AS-02', 'not_done', '못 함')] }).request_items.not_done, ['AS-02: 못 함']);
  assert.deepEqual(compactResult({ request_items: [item('AS-01')] }).request_items, { total: 1 });
});

test('a section self-check shows the errors of its own and earlier sections, not only the last one', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'section-owner-')); t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'docs/specs/set'), { recursive: true });
  writeFileSync(join(root, 'docs/specs/set/requirements.md'), '# R\n\n## 2. 업무\n\n- BIZ-01 주문\n');
  writeFileSync(join(root, 'docs/specs/set/tactical-design.md'), '# D\n<!-- tactical-design: context-components-v1 -->\n## BC alpha\n\n### 도메인 모델\n\n| 모델 | 종류 | 업무 | 식별자 | 필드·구성 값 | 메서드 |\n|---|---|---|---|---|---|\n| Order | Entity | BIZ-01 | id | | |\n');
  const seen = async (stage) => (await checkWorkspaceTacticalDesign({ root, planSetId: 'set', stage, crossDocument: false })).errors.map((error) => error.code);
  const model = await seen('domain-model'), aggregate = await seen('aggregate-design');
  assert.ok(model.includes('MODEL_FIELDS_INCOMPLETE'), model.join());
  assert.ok(!model.includes('ENTITY_AGGREGATE_INVALID'), 'a later section is not written yet');
  assert.ok(aggregate.includes('ENTITY_AGGREGATE_INVALID') && aggregate.includes('MODEL_FIELDS_INCOMPLETE'), aggregate.join());
});
