import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { DESIGN_ROW_MAX_BYTES, oversizedRows } from '../.harness/src/workflow/design-row-size.mjs';
import { checkWorkspaceTacticalDesign } from '../.harness/src/workflow/domain-model-gate.mjs';

const doc = (size, id = 'AS-01', rule = '') => `# D\n<!-- tactical-design: context-components-v1 -->\n## BC alpha\n\n### 규칙 책임\n\n| M | INV-01 ${rule} |\n\n### Application Service\n\n| AS | 호출 순서 |\n|---|---|\n| ${id} | ${'x'.repeat(size)} |\n`;
const big = DESIGN_ROW_MAX_BYTES + 500;

test('a new row over the limit is returned to its section; an old one may be edited or shrink but not grow', () => {
  const [error] = oversizedRows({ text: doc(big) });
  assert.deepEqual([error.code, error.id, error.owner_stage], ['DESIGN_ROW_TOO_LARGE', 'AS-01', 'application-service']);
  assert.match(error.message, /tactical-design\.md:13 .*Drop no result or failure/);
  assert.deepEqual(oversizedRows({ text: doc(1500) }), []);
  assert.deepEqual(oversizedRows({ before: doc(big), text: doc(big) }), []);
  assert.deepEqual(oversizedRows({ before: doc(big), text: doc(big - 100) }), []);
  assert.match(oversizedRows({ before: doc(big), text: doc(big + 1) })[0].message, /may not grow/);
  assert.equal(oversizedRows({ before: doc(big), text: doc(big, 'AS-02') }).length, 1, 'another row is new');
  assert.deepEqual(oversizedRows({ text: doc(10, 'AS-01', 'r'.repeat(big)) }), [], 'rule rows have their own size rule');
});

test('the workspace gate compares with the last commit', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'row-size-')); t.after(() => rmSync(root, { recursive: true, force: true }));
  const put = (path, text) => { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), text); };
  const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: root });
  const codes = async () => (await checkWorkspaceTacticalDesign({ root, planSetId: 'set' })).errors.filter((e) => e.code === 'DESIGN_ROW_TOO_LARGE').length;
  put('docs/specs/set/requirements.md', '# R\n\n## 2. 업무\n');
  put('docs/specs/set/tactical-design.md', doc(big));
  git('init', '-q');
  assert.equal(await codes(), 0, 'nothing committed: no row is known to be new');
  git('add', '.'); git('commit', '-qm', 'a');
  assert.equal(await codes(), 0);
  put('docs/specs/set/tactical-design.md', doc(big + 50));
  assert.equal(await codes(), 1);
  put('docs/specs/set/tactical-design.md', doc(100)); git('commit', '-qam', 'b');
  put('docs/specs/set/tactical-design.md', doc(big));
  assert.equal(await codes(), 0, 'the row is back as it was committed before');
  put('docs/specs/set/tactical-design.md', doc(big - 10));
  assert.equal(await codes(), 1, 'a rewritten large row is new');
});
