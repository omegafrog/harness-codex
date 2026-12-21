import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { readScope } from '../.harness/src/workflow/read-scope.mjs';
import { addTacticalCodeHints } from '../.harness/src/workflow/tactical-code-hints.mjs';

const git = (root, ...a) => execFileSync('git', a, { cwd: root, encoding: 'utf8' });
const ticket = (bc, extra = '') => `# t\n\n## 대상\n\n| 항목 | 값 |\n|---|---|\n| 컨텍스트(BC) | ${bc} |\n\n${extra}\n`;
async function put(root, p, c) { await mkdir(dirname(join(root, p)), { recursive: true }); await writeFile(join(root, p), c); }
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'rs-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  git(root, 'init', '-q'); git(root, 'config', 'user.email', 'a@b'); git(root, 'config', 'user.name', 'a');
  await put(root, 'src/rule-service/a.js', '1'); await put(root, 'src/other-service/a.js', '1'); await put(root, 'src/api-service/a.js', '1'); await put(root, 'src/billing/a.js', '1');
  git(root, 'add', '-A'); git(root, 'commit', '-qm', 'init');
  const commit = async (p, id) => { await put(root, p, String(Math.random())); git(root, 'add', '-A'); git(root, 'commit', '-qm', `tactical-code: set/${id} work`); };
  await put(root, 'docs/plans/set/t1.md', ticket('규칙', '## 컨텍스트 경계\napi-service 의 계약만 사용\n## 의존한 결정\nBIZ-2 INV-1\n## 모듈·API 등록\nrule-service\nAC-3 BIZ-1 BIZ-1'));
  await put(root, 'docs/plans/set/t2.md', ticket('규칙'));
  await put(root, 'docs/plans/set/t3.md', ticket('결제'));
  await commit('src/rule-service/b.js', 't1'); await commit('src/other-service/b.js', 't2'); await commit('src/billing/b.js', 't3');
  return root;
}

test('own/contract split, ids, other-BC exclusion', async (t) => {
  const root = await fixture(t);
  const s = await readScope({ root, planSetId: 'set', planId: 't1' });
  assert.equal(s.bounded_context, '규칙');
  assert.deepEqual(s.own_modules, ['src/other-service', 'src/rule-service']);
  assert.deepEqual(s.contract_modules, ['src/api-service']);
  assert.deepEqual(s.docs.ids, ['AC-3', 'BIZ-1', 'BIZ-2', 'INV-1']);
  assert.ok(!s.own_modules.includes('src/billing'));
});

test('boundary-only module is contract; missing ticket or BC is null', async (t) => {
  const root = await fixture(t);
  await put(root, 'docs/plans/set/t4.md', ticket('신규', '## 컨텍스트 경계\nbilling 계약'));
  const s = await readScope({ root, planSetId: 'set', planId: 't4' });
  assert.deepEqual(s.own_modules, []);
  assert.deepEqual(s.contract_modules, ['src/billing']);
  assert.equal(await readScope({ root, planSetId: 'set', planId: 'nope' }), null);
  await put(root, 'docs/plans/set/t5.md', '# no bc\n');
  assert.equal(await readScope({ root, planSetId: 'set', planId: 't5' }), null);
});

test('addTacticalCodeHints attaches read_scope for a single ticket', async (t) => {
  const root = await fixture(t);
  const context = { plan_id: 't1' };
  await addTacticalCodeHints({ root, state: null, context, planSetId: 'set', batch: [], executionId: 'e1' });
  assert.equal(context.read_scope.bounded_context, '규칙');
});

const decl = (body) => `## 읽기 범위\n${body}\n`;
test('declared section: ticket source, parent-exists kept, missing parent dropped, bad paths rejected', async (t) => {
  const root = await fixture(t);
  await put(root, 'docs/plans/set/d1.md', ticket('규칙', decl('- 소유: `src/rule-service`, `src/rule-service/new/dir`, `src/ghost/x`, `../etc`, `/abs`, `./src/api-service/`\n- **계약**： `src/api-service/a.js`\n- 문서: BIZ-06, AS-11')));
  const s = await readScope({ root, planSetId: 'set', planId: 'd1' });
  assert.equal(s.source, 'ticket');
  assert.deepEqual(s.own_modules, ['src/rule-service', 'src/api-service']);
  assert.deepEqual(s.contract_modules, ['src/api-service/a.js']);
  assert.deepEqual(s.docs.ids, ['AS-11', 'BIZ-06']);
  assert.deepEqual(s.unverified_paths, ['src/rule-service/new/dir', 'src/ghost/x']);
  assert.ok(s.rule.startsWith('Search and read inside own_modules (paths'));
});

test('declared section keeps non-existent path when parent exists', async (t) => {
  const root = await fixture(t);
  await put(root, 'docs/plans/set/d2.md', ticket('규칙', decl('- 소유: `src/rule-service/newpkg`\n\nBIZ-9')));
  const s = await readScope({ root, planSetId: 'set', planId: 'd2' });
  assert.deepEqual(s.own_modules, ['src/rule-service/newpkg']);
  assert.equal(s.unverified_paths, undefined);
  assert.deepEqual(s.docs.ids, ['BIZ-9']);
});

test('declared section without valid owner falls back to derived', async (t) => {
  const root = await fixture(t);
  await put(root, 'docs/plans/set/t1.md', ticket('규칙', decl('- 소유: `../x`\n') + '## 모듈·API 등록\nrule-service'));
  const s = await readScope({ root, planSetId: 'set', planId: 't1' });
  assert.equal(s.source, 'derived');
  assert.ok(s.own_modules.includes('src/rule-service'));
});

test('one declaration with several paths and a brace group names every path', async (t) => {
  const root = await fixture(t);
  await put(root, 'docs/plans/set/d3.md', ticket('규칙', decl('- 소유: `src/rule-service/{a,b}; src/api-service/a.js`')));
  const s = await readScope({ root, planSetId: 'set', planId: 'd3' });
  assert.deepEqual(s.own_modules, ['src/rule-service/a', 'src/rule-service/b', 'src/api-service/a.js']);
});
