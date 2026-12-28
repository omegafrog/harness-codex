import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { frontendDesignChanges, frontendDesignSnapshot } from '../.harness/src/workflow/frontend-design-freshness.mjs';

test('the brief goes stale only when rows behind its screens change or new UI ids appear', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'design-fresh-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = join(root, 'docs/implementation/p');
  await mkdir(dir, { recursive: true });
  await mkdir(join(root, 'docs/specs/p'), { recursive: true });
  const put = (name, text) => writeFile(join(name === 'ui.md' ? dir : join(root, 'docs/specs/p'), name), text);
  await put('requirements.md', '# R\n\n- **BIZ-01** admin searches\n- **BIZ-02** nightly job\n');
  await put('tactical-design.md', '# D\n\n| AS-01 | search | BIZ-01 |\n| AS-02 | job | BIZ-02 |\n');
  await put('ui.md', '| 화면 | AS | 필요 응답 필드 | 근거 |\n|---|---|---|---|\n| 검색 | AS-01 | title | BIZ-01 |\n');
  const before = await frontendDesignSnapshot({ root, planSetId: 'p' });
  assert.deepEqual(frontendDesignChanges(before, await frontendDesignSnapshot({ root, planSetId: 'p' })), []);
  await put('tactical-design.md', '# D\n\n| AS-01 | search | BIZ-01 |\n| AS-02 | job, hourly | BIZ-02 |\n');
  assert.deepEqual(frontendDesignChanges(before, await frontendDesignSnapshot({ root, planSetId: 'p' })), []);
  await put('tactical-design.md', '# D\n\n| AS-01 | search, shows rank | BIZ-01 |\n| AS-02 | job | BIZ-02 |\n');
  const changed = frontendDesignChanges(before, await frontendDesignSnapshot({ root, planSetId: 'p' }));
  assert.ok(changed.includes('AS-01'), String(changed));
  assert.ok(!changed.includes('AS-02'));
});

test('an edit about another id in the same table row and a new rule without a screen leave the design current', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'design-fresh-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const dir of ['docs/implementation/p', 'docs/specs/p']) await mkdir(join(root, dir), { recursive: true });
  const design = (cost) => writeFile(join(root, 'docs/specs/p/tactical-design.md'), `| AS-01 | searches. shows the list | BIZ-01 |\n| AS-02 | stores the run. AS-01 reads the run list. ${cost} | BIZ-02 |\n`);
  await writeFile(join(root, 'docs/specs/p/requirements.md'), '- BIZ-01 admin searches\n- BIZ-02 nightly job\n');
  await writeFile(join(root, 'docs/implementation/p/ui.md'), '| 화면 | AS | 필요 응답 필드 | 근거 |\n|---|---|---|---|\n| 검색 | AS-01 | title | BIZ-01 |\n');
  await design('The cost is a sum.');
  const before = frontendDesignSnapshot({ root, planSetId: 'p' });
  await design('The cost is input plus output.');
  await writeFile(join(root, 'docs/specs/p/requirements.md'), '- BIZ-01 admin searches\n- BIZ-02 nightly job\n- EX-09 the job is not retried\n');
  assert.deepEqual(frontendDesignChanges(before, frontendDesignSnapshot({ root, planSetId: 'p' })), []);
  await writeFile(join(root, 'docs/specs/p/requirements.md'), '- BIZ-01 admin searches\n- BIZ-02 nightly job\n- AC-07 admin sees the cost\n');
  assert.deepEqual(frontendDesignChanges(before, frontendDesignSnapshot({ root, planSetId: 'p' })), ['AC-07']);
});
