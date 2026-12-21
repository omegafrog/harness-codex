import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { ensureTicketWorktrees, integrateTicketWorktree } from '../.harness/src/workflow/ticket-batch.mjs';
import { snapshotStageDocuments } from '../.harness/src/workflow/stage-document-ownership.mjs';

const at = (minutes) => new Date(Date.UTC(2026, 0, 1, 8, minutes));

// run-1 starts at :00 with a clean tree, its implementer works :05 to :20, run-2 starts at :30.
async function workspace(t, { written = 10, planIds = ['a', 'b'], otherClaims = null, edit = null, implementer = 'ticket_implementer' } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'earlier-drafts-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' });
  const put = async (path, content) => { await mkdir(dirname(join(root, path)), { recursive: true }); await writeFile(join(root, path), content); };
  const start = async (id, minutes, ids) => {
    const baseline = join(root, '.io/runtime/executions', id, 'document-baseline.json');
    snapshotStageDocuments(root, baseline);
    await utimes(baseline, at(minutes), at(minutes));
    await put(`.io/set-1/tactical-code/${id}/input.json`, JSON.stringify({ context: { plan_ids: ids } }));
  };
  git('init', '-q'); git('config', 'user.email', 'a@b'); git('config', 'user.name', 'a');
  await put('.gitignore', '.io/\n'); await put('src/api.txt', 'base\n');
  git('add', '-A'); git('commit', '-qm', 'base');
  await start('run-1', 0, planIds);
  await put('.io/runtime/executions/run-1/subagents.jsonl', [['SubagentStart', 5], ['SubagentStop', 20]].map(([event, minutes]) => JSON.stringify({ event, agent_id: 'x', agent_type: implementer, recorded_at: at(minutes).toISOString() })).join('\n'));
  for (const path of ['src/api.txt', 'src/service.txt']) { await put(path, 'draft\n'); await utimes(join(root, path), at(written), at(written)); }
  if (otherClaims) await put('.io/runtime/tickets/set-1/b.json', JSON.stringify({ changed_paths: otherClaims }));
  await start('run-2', 30, ['a']);
  if (edit) await put('src/api.txt', edit);
  const paths = ensureTicketWorktrees(root, 'run-2', ['a'], 'set-1');
  await mkdir(join(paths.a, 'src'), { recursive: true });
  await writeFile(join(paths.a, 'src/api.txt'), 'finished\n');
  await writeFile(join(paths.a, 'src/service.txt'), 'finished\n');
  return { root, result: integrateTicketWorktree(root, paths.a), read: (path) => readFile(join(root, path), 'utf8') };
}

test('the draft an earlier implementer of the same ticket left in the shared workspace is kept aside and replaced', async (t) => {
  const { root, result, read } = await workspace(t);
  assert.equal(result.status, 'integrated', JSON.stringify(result));
  assert.deepEqual(result.replaced_drafts.map(({ path, written_in }) => [path, written_in]), [['src/api.txt', 'run-1'], ['src/service.txt', 'run-1']]);
  assert.equal(await read('src/api.txt'), 'finished\n');
  assert.equal(await read('src/service.txt'), 'finished\n');
  for (const { copy } of result.replaced_drafts) assert.equal(await read(copy), 'draft\n');
  assert.equal(existsSync(join(root, '.io/ticket-drafts/run-2/a/src/api.txt')), true);
});

for (const [name, options] of Object.entries({
  'written after the implementer had stopped': { written: 25 },
  'written while only another kind of helper ran': { implementer: 'code_researcher' },
  'edited since': { edit: 'user\n' },
  'written in a run of other tickets': { planIds: ['b'] },
  'changed by another ticket of that run': { otherClaims: ['src/api.txt'] },
})) {
  test(`a file ${name} stays the user's and conflicts`, async (t) => {
    const { root, result, read } = await workspace(t, options);
    assert.equal(result.status, 'conflict', JSON.stringify(result));
    assert.ok(result.conflicts.includes('src/api.txt'));
    assert.equal(await read('src/api.txt'), options.edit || 'draft\n');
    assert.equal(await read('src/service.txt'), 'draft\n');
    assert.equal(existsSync(join(root, '.io/ticket-drafts')), false);
  });
}
