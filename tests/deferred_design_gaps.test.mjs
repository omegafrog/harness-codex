import './support/trusted-codex-home.mjs';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { boundedGaps, clearDeferredGaps, deferredPlanIds, deferredSetOf, mergedGapText, readDeferredGaps, recordDeferredGap, DEFERRED_GAPS_PATH } from '../.harness/src/workflow/deferred-design-gaps.mjs';
import { SETUP } from './support/consumer-workflow.mjs';
import { ticketReadiness } from '../.harness/src/workflow/tactical-tickets.mjs';

const PS = 'ps-1';
async function workspace(t) {
  const root = await mkdtemp(join(tmpdir(), 'deferred-gaps-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'docs/plans', PS), { recursive: true });
  await mkdir(join(root, '.io/runtime/orchestrator'), { recursive: true });
  await mkdir(join(root, '.harness'), { recursive: true });
  await writeFile(join(root, '.harness/harness.yaml'), SETUP);
  for (const id of ['T-1', 'T-2', 'T-3', 'T-4']) await writeFile(join(root, 'docs/plans', PS, `${id}.md`), `---\nstatus: planned\n---\n# ${id}\n`);
  await writeFile(join(root, 'docs/plans', PS, 'plans.md'), '# plans\n');
  await writeFile(join(root, 'docs/plans', PS, 'T-3.md'), '---\nstatus: planned\n---\n# T-3\n\n## 의존성\n\n선행 `T-1`\n');
  return root;
}
const gap = (plan_id, owner_stage, execution_id, text = `gap of ${plan_id}`) => ({ plan_id, owner_stage, gap: text, execution_id, result_ref: 'r.json' });
const ready = async (root) => (await ticketReadiness({ root, planSetId: PS })).filter((item) => item.ready).map((item) => item.plan_id);

test('a deferred ticket is not startable and the other tickets still are; dependents are not startable', async (t) => {
  const root = await workspace(t);
  const before = await ready(root);
  assert.ok(before.includes('T-1') && before.includes('T-2'), before.join());
  recordDeferredGap(root, PS, gap('T-1', 'tactical-design', 'e1'));
  const after = await ready(root);
  assert.ok(!after.includes('T-1'));
  assert.ok(!after.includes('T-3'), 'dependent of the deferred ticket');
  assert.ok(after.includes('T-2'));
});

test('with every ticket deferred or dependent nothing is startable; clearing makes them startable again', async (t) => {
  const root = await workspace(t);
  for (const [id, n] of [['T-1', 1], ['T-2', 2], ['T-4', 4]]) recordDeferredGap(root, PS, gap(id, 'interface', `e${n}`));
  assert.deepEqual(await ready(root), []);
  const set = deferredSetOf(root, 'e2');
  assert.equal(set.planSetId, PS);
  assert.equal(set.entries.length, 3);
  clearDeferredGaps(root, PS);
  assert.deepEqual(readDeferredGaps(root), {});
  assert.ok((await ready(root)).includes('T-1'));
});

test('merged gap text carries every gap and stays near 6 KB', () => {
  const entries = Array.from({ length: 5 }, (_, at) => gap(`T-${at}`, 'tactical-design', `e${at}`, 'x'.repeat(5000)));
  const text = mergedGapText(entries);
  for (let at = 0; at < 5; at += 1) assert.match(text, new RegExp(`T-${at} \\(tactical-design\\)`));
  assert.ok(text.length < 7000, String(text.length));
  assert.equal(boundedGaps([gap('T-1', 'a', 'e', 'short')])[0].gap, 'short');
});

test('an unreadable deferred file defers nothing and reading it throws so the caller falls back to an immediate reopen', async (t) => {
  const root = await workspace(t);
  await writeFile(join(root, DEFERRED_GAPS_PATH), '{not json');
  assert.throws(() => readDeferredGaps(root));
  assert.throws(() => recordDeferredGap(root, PS, gap('T-1', 'interface', 'e1')));
  assert.equal(deferredPlanIds(root, PS).size, 0);
  assert.equal(deferredSetOf(root, 'e1'), null);
  assert.ok((await ready(root)).includes('T-1'));
});

test('recording the same ticket again replaces its gap instead of duplicating it', async (t) => {
  const root = await workspace(t);
  recordDeferredGap(root, PS, gap('T-1', 'interface', 'e1'));
  const list = recordDeferredGap(root, PS, gap('T-1', 'tactical-design', 'e5'));
  assert.deepEqual(list.map((item) => item.execution_id), ['e5']);
});
