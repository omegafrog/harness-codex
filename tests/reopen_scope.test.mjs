import './support/trusted-codex-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { computeReopenScope, scopeFeedback, scopeExtensionsOf, scopeViolations, mergeScope, downgradeOutOfScope } from '../.harness/src/workflow/reopen-scope.mjs';

const design = [
  '## BC Order',
  '| AS | 설명 |',
  '|----|------|',
  '| AS-14 | calls AS-15 via OrderPort |',
  '| AS-15 | leaf |',
  '| AS-16 | calls AS-14 |',
  '| AS-20 | unrelated |',
  '| AS-21 | unrelated too |',
  '',
  '## BC Other',
  '| AS-30 | other |',
];
const texts = [{ path: 'docs/specs/p/tactical-design.md', lines: design }];

test('scope: gap id plus callers and callees, unrelated rows outside', () => {
  const scope = computeReopenScope({ gapTexts: ['AS-14 return type is wrong'], texts });
  assert.ok(scope.ids.includes('AS-14') && scope.ids.includes('AS-15') && scope.ids.includes('AS-16'));
  assert.ok(!scope.ids.includes('AS-20') && !scope.ids.includes('AS-30'));
  assert.ok(scope.rows.some((r) => r.id === 'AS-14' && r.line === 4));
});

test('scope: a gap naming nothing resolvable gives null, never an empty lock', () => {
  assert.equal(computeReopenScope({ gapTexts: ['something vague'], texts }), null);
});

test('carry: feedback lists scope ids and merge adds new ids', () => {
  const scope = mergeScope({ ids: ['AS-14'], reason: 'x' }, ['AS-99']);
  assert.deepEqual(scope.ids, ['AS-14', 'AS-99']);
  assert.match(scopeFeedback(scope), /AS-14, AS-99.*out of scope/s);
  assert.equal(scopeFeedback(null), '');
});

test('gate: out-of-scope row edit rejected, in-scope edit and new row accepted, null scope no lock', () => {
  const scope = { ids: ['AS-14', 'AS-15', 'AS-16', 'AS-77'] };
  const edit = (line, to) => design.map((l) => l === line ? to : l);
  const bad = scopeViolations({ scope, path: 'd.md', before: design.join('\n'), after: edit('| AS-20 | unrelated |', '| AS-20 | changed |').join('\n') });
  assert.ok(bad.some((v) => v.id === 'AS-20'));
  const ok = scopeViolations({ scope, path: 'd.md', before: design.join('\n'), after: [...edit('| AS-15 | leaf |', '| AS-15 | leaf v2 |').slice(0, 7), '| AS-77 | new row |', ...design.slice(7)].join('\n') });
  assert.deepEqual(ok, []);
});

test('review: out-of-scope finding becomes non-blocking, in-scope stays blocking', () => {
  const review = { verdict: 'revise', findings: [{ category: 'blocking', summary: 'AS-20 wrong' }, { category: 'blocking', summary: 'AS-14 wrong' }] };
  const out = downgradeOutOfScope(review, ['AS-14']);
  assert.deepEqual(out.findings.map((f) => f.category), ['nonblocking', 'blocking']);
});

test('scopeExtensionsOf accepts valid entries and rejects a short reason, a bad id and more than 10', () => {
  const ok = { result: { scope_extensions: [{ id: 'AS-02', reason: 'the caller row must pass the new argument' }] } };
  assert.deepEqual(scopeExtensionsOf(ok).extensions, [{ id: 'AS-02', reason: 'the caller row must pass the new argument' }]);
  assert.deepEqual(scopeExtensionsOf({ result: {} }), { extensions: [], errors: [] });
  assert.equal(scopeExtensionsOf({ result: { scope_extensions: [{ id: 'AS-02', reason: 'short' }] } }).errors.length, 1);
  assert.equal(scopeExtensionsOf({ result: { scope_extensions: [{ id: 'nope', reason: 'x'.repeat(25) }] } }).errors.length, 1);
  const many = Array.from({ length: 11 }, (_, i) => ({ id: `AS-${i + 1}`, reason: 'x'.repeat(25) }));
  assert.ok(scopeExtensionsOf({ result: { scope_extensions: many } }).errors.length);
  assert.match(scopeFeedback({ ids: ['AS-1'] }), /scope_extensions/);
});

test('rowKeyOf: binding row keys on its second cell, endpoint row on METHOD /path', async () => {
  const { rowKeyOf } = await import('../.harness/src/workflow/reopen-scope.mjs');
  assert.equal(rowKeyOf('| adventure-runtime | SessionRepository | find(x) |'), 'SessionRepository');
  assert.equal(rowKeyOf('| `GET /internal/v1/rulebooks` | x |'), 'GET /internal/v1/rulebooks');
});

test('gate: binding row in scope by second cell accepted; endpoint row refused unless extended', () => {
  const doc = ['## Bindings', '| ctx | port | note |', '|---|---|---|', '| adventure-runtime | SessionRepository | find(a) |', '', '## Endpoints', '| endpoint | note |', '|---|---|', '| `GET /internal/v1/rulebooks` | list |'];
  const swap = (a, b) => doc.map((l) => l === a ? b : l).join('\n');
  const scope = { ids: ['AS-03', 'SessionRepository'] };
  assert.deepEqual(scopeViolations({ scope, path: 'data.md', before: doc.join('\n'), after: swap(doc[3], '| adventure-runtime | SessionRepository | find(b) |') }), []);
  const after = swap(doc[8], '| `GET /internal/v1/rulebooks` | list v2 |');
  assert.ok(scopeViolations({ scope, path: 'api.md', before: doc.join('\n'), after }).some((v) => v.id === 'GET /internal/v1/rulebooks'));
  assert.deepEqual(scopeViolations({ scope: mergeScope(scope, ['GET /internal/v1/rulebooks']), path: 'api.md', before: doc.join('\n'), after }), []);
});

test('scopeExtensionsOf accepts an endpoint id', () => {
  const r = scopeExtensionsOf({ result: { scope_extensions: [{ id: 'GET /internal/v1/rulebooks', reason: 'x'.repeat(25) }] } });
  assert.deepEqual(r.errors, []);
  assert.equal(r.extensions[0].id, 'GET /internal/v1/rulebooks');
});

test('a plans ticket naming a scoped id may change its prose; one naming none and other doc kinds keep the row/section rules', () => {
  const scope = { ids: ['AS-03'] };
  const ticket = (scopeLine, ref) => ['# t', '', '## 설계 참조', ref, '', '## 범위', scopeLine].join('\n');
  assert.deepEqual(scopeViolations({ scope, path: 'docs/plans/p/a.md', before: ticket('old', '- AS-03'), after: ticket('new prose', '- AS-03') }), []);
  assert.ok(scopeViolations({ scope, path: 'docs/plans/p/b.md', before: ticket('old', '- AS-09'), after: ticket('new prose', '- AS-09') }).length);
  assert.ok(scopeViolations({ scope, path: 'docs/implementation/p/a.md', before: ticket('old', '- AS-03'), after: ticket('new prose', '- AS-03') }).length);
});

test('invalid scope_extensions entries are reported but ignored, valid ones kept', () => {
  const r = scopeExtensionsOf({ result: { scope_extensions: [{ id: 'AS-02', reason: 'x'.repeat(25) }, { id: 'AS-03', reason: 'short' }] } });
  assert.deepEqual(r.extensions.map((e) => e.id), ['AS-02']);
  assert.equal(r.errors.length, 1);
});

test('final return validation accepts scope_extensions only for a reopened stage', async () => {
  const { validateSkillReturn } = await import('../.harness/src/workflow/stage-runtime.mjs');
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const tmp = await mkdtemp(join(tmpdir(), 'scope-ext-'));
  const { execFileSync } = await import('node:child_process');
  execFileSync('git', ['init', '-q', tmp]);
  const root = tmp;
  await (await import('node:fs/promises')).cp(join(process.cwd(), '.harness/schemas'), join(tmp, '.harness/schemas'), { recursive: true });
  const session = join(tmp, '.io');
  await (await import('node:fs/promises')).mkdir(session);
  try {
    const base = { schema_version: 1, execution_id: 'ext-1', skill: 'requirements-fix', workspace_root: root, session_directory: session, scope: 'x', input_refs: [] };
    const result = { schema_version: 1, execution_id: 'ext-1', skill: 'requirements-fix', status: 'failed', code: 'ARTIFACT_WRITE_FAILED', summary: 'cannot write', artifacts: [], questions: [], review_request: null, owner_stage: null, dependency_gap: null, scope_extensions: [{ id: 'AS-09', reason: 'closing the gap needs this row outside the scope' }] };
    const envelope = { schema_version: 1, execution_id: 'ext-1', skill: 'requirements-fix', status: 'failed', code: 'ARTIFACT_WRITE_FAILED', result_ref: null, result };
    const reopened = { ...base, context: { reopen_scope: { ids: ['AS-01'] } } };
    assert.equal((await validateSkillReturn({ root, input: reopened, envelope })).valid, true);
    await assert.rejects(validateSkillReturn({ root, input: base, envelope }), /scope_extensions/);
    const bad = { ...envelope, result: { ...result, scope_extensions: [{ id: 'AS-09', reason: 'short' }] } };
    await assert.rejects(validateSkillReturn({ root, input: reopened, envelope: bad }), /reason/);
  } finally { await rm(tmp, { recursive: true, force: true }); }
});
