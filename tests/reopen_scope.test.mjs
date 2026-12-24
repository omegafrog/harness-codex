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
