import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { unstartedErrors } from '../.harness/src/workflow/output-schema.mjs';

test('a requirements worker that wrote no activity is sent back twice, then its failure is accepted', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'unstarted-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const draftRoot = join(directory, 'draft'), file = join(draftRoot, 'docs/specs/p/requirements.md');
  const failed = { status: 'failed', result: { status: 'failed' } }, at = { stageId: 'requirements', directory, draftRoot };
  assert.equal(unstartedErrors(failed, at), null, 'no draft: the failure came before the work');
  await mkdir(join(file, '..'), { recursive: true });
  await writeFile(file, '# 요구사항 명세\n\n## 2. 업무\n');
  assert.equal(unstartedErrors({ status: 'action_required' }, at), null);
  assert.equal(unstartedErrors(failed, { ...at, stageId: 'interface' }), null);
  assert.match(unstartedErrors(failed, at)[0].expected, /write the first `### BIZ-nn` section into .*requirements\.md now/);
  assert.equal(unstartedErrors(failed, at).length, 1);
  assert.equal(unstartedErrors(failed, at), null);
  await rm(join(directory, 'unstarted-returns'));
  await writeFile(file, '## 2. 업무\n\n### BIZ-01 정산 (SD-01)\n');
  assert.equal(unstartedErrors(failed, at)[0].rule, 'finding_is_no_failure', 'a written document is corrected, not given up');
  assert.equal(unstartedErrors(failed, at).length, 1);
  assert.equal(unstartedErrors(failed, at), null, 'a broken tool stays reportable');
});
