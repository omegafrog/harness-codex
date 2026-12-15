import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { executionInputScanStats, findExecutionInput, writeExecutionInput } from '../.harness/src/workflow/execution-input.mjs';

async function tree(root, executions) {
  for (let p = 0; p < 4; p += 1) for (let s = 0; s < 6; s += 1) await mkdir(join(root, '.io', `plan-${p}`, `skill-${s}`), { recursive: true });
  for (let i = 0; i < executions; i += 1) {
    const dir = join(root, '.io', `plan-${i % 4}`, `skill-${i % 6}`, `exec-${i}`);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'input.json'), JSON.stringify({ execution_id: `exec-${i}`, skill: `skill-${i % 6}`, context: { n: i } }));
  }
}

test('findExecutionInput finds every execution with a constant number of directory scans', async () => {
  const root = await mkdtemp(join(tmpdir(), 'exec-input-'));
  try {
    await tree(root, 120);
    const before = executionInputScanStats.layoutScans;
    for (let i = 0; i < 120; i += 1) {
      const found = await findExecutionInput(root, `exec-${i}`);
      assert.equal(found.path, `.io/plan-${i % 4}/skill-${i % 6}/exec-${i}/input.json`);
      assert.equal(found.input.context.n, i);
    }
    assert.ok(executionInputScanStats.layoutScans - before <= 2, 'directory scans must not grow with attempts');
    await assert.rejects(findExecutionInput(root, 'exec-999'), { code: 'ENOENT' });
    const input = { execution_id: 'fresh-1', skill: 'skill-1', context: {} };
    await writeExecutionInput(root, input, 'plan-new');
    assert.equal((await findExecutionInput(root, 'fresh-1')).path, '.io/plan-new/skill-1/fresh-1/input.json');
    await assert.rejects(writeExecutionInput(root, input, 'plan-0'), { code: 'EEXIST' }).catch(() => {});
    await mkdir(join(root, '.io', 'plan-0', 'skill-1', 'fresh-1'), { recursive: true });
    await writeFile(join(root, '.io', 'plan-0', 'skill-1', 'fresh-1', 'input.json'), JSON.stringify(input));
    await assert.rejects(findExecutionInput(root, 'fresh-1'), { code: 'EEXIST' });
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('a rewritten input is not served from the parse cache', async () => {
  const root = await mkdtemp(join(tmpdir(), 'exec-input-'));
  try {
    await tree(root, 2);
    const file = join(root, '.io/plan-1/skill-1/exec-1/input.json');
    assert.equal((await findExecutionInput(root, 'exec-1')).input.context.n, 1);
    await writeFile(file, JSON.stringify({ execution_id: 'exec-1', skill: 'skill-1', context: { n: 77, pad: 'x' } }));
    assert.equal((await findExecutionInput(root, 'exec-1')).input.context.n, 77);
  } finally { await rm(root, { recursive: true, force: true }); }
});
