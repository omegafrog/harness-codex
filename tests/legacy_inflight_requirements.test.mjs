// E2E defect: a consumer paused before ADR-016 D3 with requirements-fix running looped on `recover`, because the migration made
// requirements pending and `next` launched the stage after it (tactical-design), which the stage order refused.

import './support/trusted-codex-home.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { consumerWorkflow } from './support/consumer-workflow.mjs';
import { withDecisionContext, withScopeEffect } from './support/decision-question.mjs';
import { migrateMergedRequirementsStages } from '../.harness/src/workflow/worktree-stages.mjs';

const REQUEST = '게시글 삭제 기능을 추가해줘';
const DISCOVER_PARTS = ['stakeholder-analysis', 'subdomain-candidates', 'ubiquitous-language', 'event-storming', 'subdomain-classification'];
const done = (execution_id) => ({ status: 'completed', code: 'OK', execution_id, finished_at: '2026-12-01T00:00:00.000Z' });
// Trimmed from the paused consumer's runtime: the stage map and the titles of the questions its worker asked.
const LEGACY = JSON.parse(await readFile(new URL('./fixtures/legacy-requirements-fix-running/state.json', import.meta.url), 'utf8'));

function harness(workspace, args) {
  const run = spawnSync(process.execPath, [join(workspace, '.harness/scripts/harness.mjs'), ...args], { cwd: workspace, encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr || run.stdout);
  return JSON.parse(run.stdout);
}
const statePath = (workspace) => join(workspace, '.io/runtime/orchestrator/state.json');
const state = async (workspace) => JSON.parse(await readFile(statePath(workspace), 'utf8'));
const bindAs = (workspace, executionId) => spawnSync(process.execPath, [join(workspace, '.harness/scripts/harness-native-stage.mjs'), 'bind', '--execution-id', executionId, '--agent-id', `${executionId}-agent`], { cwd: workspace, encoding: 'utf8' });

test('an in-flight requirements-fix migrates to requirements running with the same execution', () => {
  const migrated = migrateMergedRequirementsStages(LEGACY.state.stages);
  assert.equal(migrated.discover.status, 'completed');
  assert.equal(migrated.requirements.status, 'running');
  assert.equal(migrated.requirements.execution_id, LEGACY.state.stages['requirements-fix'].execution_id);
  assert.deepEqual(migrated.requirements.migrated_from, ['requirements-fix', 'bounded-context']);
  assert.equal(migrateMergedRequirementsStages(migrated), migrated);
});

// Runs requirements, then rewrites state.json as a pre-D3 Harness wrote it: requirements-fix running, old discover ids.
async function legacyRunning(t, submit) {
  const { workspace, submitStage } = await consumerWorkflow(t, REQUEST);
  const seeded = await state(workspace);
  for (const [index, id] of DISCOVER_PARTS.entries()) seeded.stages[id] = done(`legacy-${index}`);
  await writeFile(statePath(workspace), JSON.stringify(seeded));
  const started = harness(workspace, ['next']);
  assert.equal(started.stage_id, 'requirements', JSON.stringify(started));
  assert.equal(bindAs(workspace, started.execution_id).status, 0);
  if (submit) await submitStage({ stage: 'requirements', started }, submit);
  const current = await state(workspace);
  current.stages['requirements-fix'] = { ...current.stages.requirements, skill: 'requirements-fix' };
  delete current.stages.requirements; delete current.stages.discover;
  current.current_stage = 'requirements-fix';
  await writeFile(statePath(workspace), JSON.stringify(current));
  return { workspace, started };
}

test('next relays the questions of a finished legacy requirements-fix worker instead of skipping to tactical-design', async (t) => {
  const questions = LEGACY.questions.slice(0, 1).map(({ title }) => withScopeEffect(withDecisionContext({ question_id: 'q1', title, options: [{ id: 'a', label: '재시도 안내', consequence: '안내', evidence: [] }, { id: 'b', label: '임시 저장', consequence: '보관', evidence: [] }], recommended_option_id: 'a', rationale: '단순하다', decision_kind: null })));
  const { workspace } = await legacyRunning(t, { status: 'action_required', code: 'USER_DECISION_REQUIRED', summary: '질문 1건', questions });
  const step = harness(workspace, ['next']);
  assert.equal(step.kind, 'ask', JSON.stringify(step));
  assert.equal(step.stage_id, 'requirements');
  assert.equal(step.questions[0].title, questions[0].title);
});

test('next never launches past a legacy requirements-fix whose worker has no output', async (t) => {
  const { workspace } = await legacyRunning(t, null);
  const step = harness(workspace, ['next']);
  assert.notEqual(step.kind, 'recover', JSON.stringify(step));
  assert.notEqual(step.stage_id, 'tactical-design', JSON.stringify(step));
});
