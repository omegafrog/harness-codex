// ADR-016 D3a: discover replaces stakeholder-analysis; requirements replaces every later requirements stage. The requirements approval follows requirements.
import './support/trusted-codex-home.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { consumerWorkflow } from './support/consumer-workflow.mjs';
import {
  MERGED_STAGE_PARTS, mergedStageId, migrateMergedRequirementsStages, stagePartsOf,
} from '../.harness/src/workflow/worktree-stages.mjs';

const REQUEST = '게시글 삭제 기능을 추가해줘';
const FORMER_PARTS = ['subdomain-candidates', 'ubiquitous-language', 'event-storming', 'subdomain-classification'];
const done = (execution_id) => ({ status: 'completed', code: 'OK', execution_id, finished_at: '2026-12-01T00:00:00.000Z' });

function harness(workspace, args) {
  const run = spawnSync(process.execPath, [join(workspace, '.harness/scripts/harness.mjs'), ...args], { cwd: workspace, encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr || run.stdout);
  return JSON.parse(run.stdout);
}
const state = async (workspace) => JSON.parse(await readFile(join(workspace, '.io/runtime/orchestrator/state.json'), 'utf8'));

test('merged stages name their parts in order and old ids resolve to them', () => {
  assert.deepEqual(MERGED_STAGE_PARTS.discover, ['stakeholder-analysis'], 'discover ends with the user\'s decisions');
  assert.deepEqual(stagePartsOf('requirements'), ['requirements-fix', 'bounded-context']);
  assert.equal(mergedStageId('stakeholder-analysis'), 'discover');
  for (const id of FORMER_PARTS) assert.equal(mergedStageId(id), 'requirements', `a gap in ${id} goes to requirements`);
  assert.equal(mergedStageId('bounded-context'), 'requirements');
  assert.equal(mergedStageId('domain-model'), 'tactical-design');
  // ADR-016 D3c: the technology, UI, API and data parts resolve to interface; a stage outside any merge keeps its id.
  for (const id of ['tactical-technology', 'tactical-ui', 'tactical-api', 'tactical-data']) assert.equal(mergedStageId(id), 'interface');
  assert.equal(mergedStageId('to-ticket'), 'to-ticket');
});

test('a state with subdomain-classification waiting keeps its discussion and leaves requirements to run', () => {
  const stages = Object.fromEntries(['stakeholder-analysis', ...FORMER_PARTS.slice(0, 3)].map((id, index) => [id, done(`e${index}`)]));
  stages['subdomain-classification'] = { status: 'waiting', code: 'USER_DECISION_REQUIRED', execution_id: 'e4' };
  const migrated = migrateMergedRequirementsStages(stages);
  assert.equal(migrated.discover.status, 'completed');
  assert.equal(migrated.discover.execution_id, 'e0');
  assert.notEqual(migrated.requirements?.status, 'completed');
  assert.equal(migrateMergedRequirementsStages(migrated), migrated);
});

test('all five parts completed migrate to discover completed, and requirements keeps the approved execution', () => {
  const stages = Object.fromEntries(['stakeholder-analysis', ...FORMER_PARTS].map((id, index) => [id, done(`e${index}`)]));
  stages['requirements-fix'] = done('f1');
  stages['bounded-context'] = done('bc1');
  const migrated = migrateMergedRequirementsStages(stages);
  assert.equal(migrated.discover.status, 'completed');
  assert.equal(migrated.discover.code, 'OK');
  assert.equal(migrated.requirements.execution_id, 'bc1');
  assert.equal(migrateMergedRequirementsStages(migrated), migrated);
});

test('harness-check --section prints code/why/fix and exits 1 on errors', async (t) => {
  const { workspace } = await consumerWorkflow(t, REQUEST);
  const run = spawnSync(process.execPath, [join(workspace, '.harness/scripts/harness-check.mjs'), '--section', 'requirements-fix', '--plan-set-id', 'missing-plan'], { cwd: workspace, encoding: 'utf8' });
  assert.equal(run.status, 1, run.stderr);
  const errors = JSON.parse(run.stdout);
  assert.ok(errors.length && errors.every((error) => error.code && error.why && error.fix), run.stdout);
});

test('harness-check resolves the assigned plan and checks the current execution draft', async (t) => {
  const { workspace } = await consumerWorkflow(t, REQUEST);
  const plan = 'check-draft-plan', execution = 'requirements-check-draft';
  const draft = join(workspace, '.io', 'draft-check');
  const spec = join(draft, 'docs/specs', plan);
  const inputDir = join(workspace, '.io', plan, 'requirements', execution);
  await mkdir(spec, { recursive: true });
  await mkdir(inputDir, { recursive: true });
  await writeFile(join(spec, 'requirements.md'), '# Draft\n');
  await writeFile(join(inputDir, 'input.json'), JSON.stringify({ execution_id: execution, skill: 'requirements', scope: REQUEST, context: { plan_set_id: plan, document_draft_root: draft } }));
  const run = spawnSync(process.execPath, [join(workspace, '.harness/scripts/harness-check.mjs'), '--section', 'requirements-fix', '--execution-id', execution], { cwd: workspace, encoding: 'utf8' });
  assert.ok([0, 1].includes(run.status), run.stderr);
  const errors = JSON.parse(run.stdout);
  assert.ok(!errors.some((error) => error.code === 'DOCUMENT_MISSING'), run.stdout);
});

test('harness-check explains a missing plan set instead of printing usage alone', async (t) => {
  const { workspace } = await consumerWorkflow(t, REQUEST);
  const run = spawnSync(process.execPath, [join(workspace, '.harness/scripts/harness-check.mjs'), '--section', 'requirements-fix', '--root', join(workspace, 'no-workflow')], { cwd: workspace, encoding: 'utf8' });
  assert.equal(run.status, 2);
  assert.match(run.stderr, /Cannot determine plan set/);
});
