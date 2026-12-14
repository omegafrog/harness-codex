// ADR-016 D3a: discover replaces stakeholder-analysis..subdomain-classification; requirements replaces requirements-fix and
// bounded-context. The requirements approval follows requirements.
import './support/trusted-codex-home.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { codexUserPrompt } from './support/codex-user-prompt.mjs';
import { consumerWorkflow, stakeholderAnalysisDocument } from './support/consumer-workflow.mjs';
import { withDecisionContext, withScopeEffect } from './support/decision-question.mjs';
import {
  MERGED_STAGE_PARTS, mergedStageId, migrateMergedRequirementsStages, stagePartsOf,
} from '../.harness/src/workflow/worktree-stages.mjs';

const REQUEST = '게시글 삭제 기능을 추가해줘';
const DISCOVER_PARTS = ['stakeholder-analysis', 'subdomain-candidates', 'ubiquitous-language', 'event-storming', 'subdomain-classification'];
const done = (execution_id) => ({ status: 'completed', code: 'OK', execution_id, finished_at: '2026-12-01T00:00:00.000Z' });

function harness(workspace, args) {
  const run = spawnSync(process.execPath, [join(workspace, '.harness/scripts/harness.mjs'), ...args], { cwd: workspace, encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr || run.stdout);
  return JSON.parse(run.stdout);
}
const state = async (workspace) => JSON.parse(await readFile(join(workspace, '.io/runtime/orchestrator/state.json'), 'utf8'));
const bindAs = (workspace, executionId) => spawnSync(process.execPath, [join(workspace, '.harness/scripts/harness-native-stage.mjs'), 'bind', '--execution-id', executionId, '--agent-id', `${executionId}-agent`], { cwd: workspace, encoding: 'utf8' });

test('merged stages name their parts in order and old ids resolve to them', () => {
  assert.deepEqual(MERGED_STAGE_PARTS.discover, DISCOVER_PARTS);
  assert.deepEqual(stagePartsOf('requirements'), ['requirements-fix', 'bounded-context']);
  for (const id of DISCOVER_PARTS) assert.equal(mergedStageId(id), 'discover');
  assert.equal(mergedStageId('bounded-context'), 'requirements');
  assert.equal(mergedStageId('domain-model'), 'tactical-design');
  // ADR-016 D3c: the technology, UI, API and data parts resolve to interface; a stage outside any merge keeps its id.
  for (const id of ['tactical-technology', 'tactical-ui', 'tactical-api', 'tactical-data']) assert.equal(mergedStageId(id), 'interface');
  assert.equal(mergedStageId('to-ticket'), 'to-ticket');
});

test('a state with subdomain-classification waiting migrates to discover not completed', () => {
  const stages = Object.fromEntries(DISCOVER_PARTS.slice(0, 4).map((id, index) => [id, done(`e${index}`)]));
  stages['subdomain-classification'] = { status: 'waiting', code: 'USER_DECISION_REQUIRED', execution_id: 'e4' };
  const migrated = migrateMergedRequirementsStages(stages);
  assert.equal(migrated.discover.status, 'pending');
  assert.deepEqual(migrated.discover.migrated_from, DISCOVER_PARTS);
  assert.equal(migrateMergedRequirementsStages(migrated), migrated);
});

test('all five parts completed migrate to discover completed, and requirements keeps the approved execution', () => {
  const stages = Object.fromEntries(DISCOVER_PARTS.map((id, index) => [id, done(`e${index}`)]));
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

test('next spawns discover first', async (t) => {
  const { workspace } = await consumerWorkflow(t, REQUEST);
  const step = harness(workspace, ['next']);
  assert.equal(step.kind, 'spawn', JSON.stringify(step));
  assert.equal(step.stage_id, 'discover');
});

test('a discover question asks, and the reply relaunches discover', async (t) => {
  const { workspace, submitStage, specPath } = await consumerWorkflow(t, REQUEST);
  const first = harness(workspace, ['next']);
  assert.equal(first.stage_id, 'discover');
  assert.equal(bindAs(workspace, first.execution_id).status, 0);
  const question = withScopeEffect(withDecisionContext({ question_id: 'q1', title: '삭제 범위는 어디까지인가요?', options: [{ id: 'a', label: '전체', consequence: '전체 결과', evidence: [] }, { id: 'b', label: '일부', consequence: '일부 결과', evidence: [] }], recommended_option_id: 'a', rationale: '요구가 그렇게 말한다', decision_kind: null }));
  await submitStage({ stage: first.stage_id, started: first }, { status: 'action_required', code: 'USER_DECISION_REQUIRED', summary: '질문 1건', files: { [specPath('stakeholder-analysis.md')]: stakeholderAnalysisDocument(REQUEST) }, questions: [question] });
  const asked = harness(workspace, ['next']); assert.equal(asked.kind, 'ask', JSON.stringify(asked));
  await codexUserPrompt(workspace, '추천대로', { prefix: '' });
  const again = harness(workspace, ['reply', '--text', '추천대로', '--intent', 'recommended']);
  assert.equal(again.kind, 'spawn', JSON.stringify(again));
  assert.equal(again.stage_id, 'discover');
  assert.notEqual(again.execution_id, first.execution_id);
});

test('a state.json with old ids is read under the merged ids by next', async (t) => {
  const { workspace } = await consumerWorkflow(t, REQUEST);
  const { writeFile } = await import('node:fs/promises');
  const path = join(workspace, '.io/runtime/orchestrator/state.json');
  const current = await state(workspace);
  for (const [index, id] of DISCOVER_PARTS.entries()) current.stages[id] = done(`legacy-${index}`);
  await writeFile(path, JSON.stringify(current));
  const step = harness(workspace, ['next']);
  assert.equal(step.kind, 'spawn', JSON.stringify(step));
  assert.equal(step.stage_id, 'requirements');
});

test('a state.json with old discover stages partly done makes next relaunch discover', async (t) => {
  const { workspace } = await consumerWorkflow(t, REQUEST);
  const { writeFile } = await import('node:fs/promises');
  const path = join(workspace, '.io/runtime/orchestrator/state.json');
  const current = await state(workspace);
  for (const [index, id] of DISCOVER_PARTS.slice(0, 3).entries()) current.stages[id] = done(`legacy-${index}`);
  await writeFile(path, JSON.stringify(current));
  const step = harness(workspace, ['next']);
  assert.equal(step.kind, 'spawn', JSON.stringify(step));
  assert.equal(step.stage_id, 'discover');
});
