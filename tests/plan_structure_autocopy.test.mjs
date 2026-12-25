import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { copyTacticalRows } from '../.harness/src/workflow/plan-set-structure.mjs';
import { structureFindingsMessage } from '../.harness/src/workflow/plan-review.mjs';

const design = (rows) => `| ID | 메서드 | 호출순서 | 트랜잭션경계 |\n| --- | --- | --- | --- |\n${rows}\n`;

test('copies only differing cells with the design original text', () => {
  const d = design('| AS-01 | `run()` | 1. **a** → b | tx |');
  const body = 'x\n\n| ID | 메서드 | 호출순서 | 트랜잭션경계 |\n|---|---|---|---|\n| AS-01 | `run()` | old | tx |\n';
  const out = copyTacticalRows({ design: d, body });
  assert.deepEqual(out.copied, [{ id: 'AS-01', columns: ['호출순서'] }]);
  assert.match(out.body, /\| AS-01 \| `run\(\)` \| 1\. \*\*a\*\* → b \| tx \|/);
});

test('ambiguous AS row is unchanged', () => {
  const d = design('| AS-01 | m | 1 | tx |\n| AS-01 | m | 2 | tx |');
  const body = design('| AS-01 | m | 3 | tx |');
  const out = copyTacticalRows({ design: d, body });
  assert.equal(out.body, body);
  assert.deepEqual(out.copied, []);
});

test('signature columns are copied from the design when it has exactly one row for the id', () => {
  const d = '| ID | 호출순서 | 인터페이스 | 시그니처 |\n|---|---|---|---|\n| AS-01 | 1 | Port | a(): void |\n';
  const body = '| ID | 호출순서 | 인터페이스 | 시그니처 |\n|---|---|---|---|\n| AS-01 | 1 | Port | b(): void |\n';
  assert.equal(copyTacticalRows({ design: d, body }).body, d);
});

test('more than 20 findings are written per ticket', async () => {
  const root = await mkdtemp(join(tmpdir(), 'autocopy-'));
  const findings = Array.from({ length: 21 }, (_, i) => `${i % 2 ? 'a' : 'b'}.md AS-0${i}: column x differs`);
  findings.push('plans.md: something');
  const message = await structureFindingsMessage({ root, findings, ticketIds: ['a', 'b'], executionId: 'exec1', copied: ['Harness copied a.md AS-01 (x) from tactical-design.md'] });
  assert.match(message, /Fix every finding in these files, then begin again/);
  assert.match(message, /^Harness copied/);
  const path = /- a: (\d+) findings, (\S+)/.exec(message);
  assert.equal(path[1], '10');
  assert.match(await readFile(path[2], 'utf8'), /AS-01/);
  assert.match(message, /_plan-set: 1 findings/);
  assert.ok((await readdir(join(path[2], '..'))).includes('_plan-set.md'));
});
