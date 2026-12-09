import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { acceptableOrchestratorCwds } from '../.harness/src/workflow/worktrees.mjs';
import { sessionDirectory } from '../.harness/src/workflow/session-output.mjs';

test('acceptable orchestrator cwds are the root, plus the return root of an active worktree record; other directories never count', async () => {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'cwds-')));
  const primary = join(base, 'primary'), tree = join(base, 'tree'), other = join(base, 'other');
  for (const dir of [primary, tree, other]) await mkdir(dir, { recursive: true });
  assert.deepEqual([...await acceptableOrchestratorCwds(tree)], [tree], 'no record: only the root');
  const session = sessionDirectory(tree, { create: true });
  const record = { schema_version: 1, worktree_id: '11111111-2222-4333-8444-555555555555', state: 'active', workspace: tree, common: join(primary, '.git'), return_root: primary, session_directory: session, branch: 'b', plan_set_id: 'plan' };
  await writeFile(join(session, 'worktree.json'), JSON.stringify(record));
  const cwds = await acceptableOrchestratorCwds(tree);
  assert.ok(cwds.has(tree) && cwds.has(primary) && !cwds.has(other));
});
