import './support/trusted-codex-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { consumerWorkflow } from './support/consumer-workflow.mjs';

async function setup(t, { diff, bizA = ['BIZ-01'] }) {
  const { workspace, planSetId, treeGit } = await consumerWorkflow(t, '리비전 보존 검증');
  const mod = await import(pathToFileURL(join(workspace, '.harness/src/workflow/tactical-tickets.mjs')).href);
  const writeJson = async (path, value) => { await mkdir(join(workspace, path, '..'), { recursive: true }); await writeFile(join(workspace, path), JSON.stringify(value)); };
  const commit = (message) => { treeGit('commit', '--allow-empty', '-qm', message); return treeGit('rev-parse', 'HEAD').trim(); };
  const revisionId = 'requirements-revision-1';
  await writeJson(`.io/${planSetId}/requirements-fix/${revisionId}/input.json`, { execution_id: revisionId, skill: 'requirements-fix', context: { user_revision: true } });
  const statePath = join(workspace, '.io/runtime/orchestrator/state.json');
  const state = JSON.parse(await readFile(statePath, 'utf8'));
  state.stages['requirements-fix'] = { execution_id: revisionId, status: 'completed', code: 'OK' };
  const attempts = [];
  for (const id of ['ticket-a', 'ticket-b', 'ticket-c']) {
    const item = { execution_id: `code-${id}`, plan_id: id };
    await writeJson(`.io/${planSetId}/tactical-code/${item.execution_id}/input.json`, { execution_id: item.execution_id, skill: 'tactical-code', context: { plan_set_id: planSetId, plan_id: id } });
    await writeJson(`.io/runtime/executions/${item.execution_id}/result.json`, { commit_sha: commit(`old ${id}`) });
    attempts.push({ ...item, status: 'completed', code: 'OK', result_ref: `runtime/executions/${item.execution_id}/result.json` });
  }
  state.stages['tactical-code'] = { ...attempts.at(-1), attempts: attempts.slice(0, -1) };
  await writeFile(statePath, JSON.stringify(state, null, 2));
  const dir = join(workspace, 'docs/plans', planSetId);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'ticket-a.md'), '---\nstatus: completed\n---\n# a\nINV-5 를 지킨다\n');
  await writeFile(join(dir, 'ticket-b.md'), '---\nstatus: completed\n---\n# b\nBIZ-02 만 다룬다\n');
  await writeFile(join(dir, 'ticket-c.md'), '---\nstatus: completed\n---\n# c\n');
  await writeFile(join(dir, 'plans.md'), '| ticket | summary | 의존성 |\n|---|---|---|\n| ticket-a | a | 없음 |\n| ticket-b | b | 없음 |\n| ticket-c | c | ticket-a |\n');
  await writeFile(join(dir, 'tickets.json'), JSON.stringify({ schema_version: 1, plan_set_id: planSetId, tickets: [
    { id: 'ticket-a', title: 'A', biz_ids: bizA, depends_on: [], done_when: ['d'] },
    { id: 'ticket-b', title: 'B', biz_ids: ['BIZ-02'], depends_on: [], done_when: ['d'] },
    { id: 'ticket-c', title: 'C', biz_ids: ['BIZ-03'], depends_on: ['ticket-a'], done_when: ['d'] },
  ] }));
  if (diff) await writeJson(`.io/runtime/tactical-contract-review/${planSetId}.requirements-ids.json`, { plan_set_id: planSetId, current: { 'INV-5': 'x' }, previous: { 'INV-5': 'y' }, diff });
  const readiness = async () => new Map((await mod.ticketReadiness({ root: workspace, planSetId })).map((ticket) => [ticket.plan_id, ticket]));
  return { readiness };
}
const status = (map) => Object.fromEntries([...map].map(([id, ticket]) => [id, ticket.status]));
const diff = (extra) => ({ removed_ids: [], changed_ids: [], added_ids: [], ...extra });

test('an untouched completed ticket stays completed; a ticket citing a changed id and its dependent reset', async (t) => {
  const { readiness } = await setup(t, { diff: diff({ changed_ids: ['INV-5'] }) });
  const map = await readiness();
  assert.deepEqual(status(map), { 'ticket-a': 'planned', 'ticket-b': 'completed', 'ticket-c': 'planned' });
  assert.equal(map.get('ticket-a').ready, true);
});

test('added ids reset every ticket', async (t) => {
  const { readiness } = await setup(t, { diff: diff({ changed_ids: ['INV-5'], added_ids: ['BIZ-09'] }) });
  assert.deepEqual(Object.values(status(await readiness())), ['planned', 'planned', 'planned']);
});

test('no diff record resets every ticket', async (t) => {
  const { readiness } = await setup(t, {});
  assert.deepEqual(Object.values(status(await readiness())), ['planned', 'planned', 'planned']);
});

test('a ticket whose biz_ids holds a changed BIZ id resets', async (t) => {
  const { readiness } = await setup(t, { diff: diff({ changed_ids: ['BIZ-07'] }), bizA: ['BIZ-07'] });
  assert.deepEqual(status(await readiness()), { 'ticket-a': 'planned', 'ticket-b': 'completed', 'ticket-c': 'planned' });
});
