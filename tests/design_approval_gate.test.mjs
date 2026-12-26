import './support/trusted-codex-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { assertDesignApproval } from '../.harness/src/workflow/user-inputs.mjs';
import { resolveApproval, resolveReplyTarget, resolveRevision } from '../.harness/src/workflow/answer-text.mjs';
import { explainError, finishNext } from '../.harness/src/workflow/stage-cli.mjs';
import { DESIGN_APPROVAL_PAIRS, PRE_SPEC_STAGES, TACTICAL_DESIGN_STAGES, pendingDesignApproval } from '../.harness/src/workflow/worktree-stages.mjs';
import { consumerWorkflow } from './support/consumer-workflow.mjs';
import { codexUserPrompt } from './support/codex-user-prompt.mjs';

const REFUSED = /Design approval answer was not recorded/;
const flags = (answer) => ['--design-approved', 'true', '--approval-answer', answer];
const done = (id, minute, extra = {}) => ({ status: 'completed', code: 'OK', execution_id: id, started_at: `2026-11-26T09:${minute}:00.000Z`, finished_at: `2026-11-26T09:${minute}:30.000Z`, ...extra });

test('only the completed design requires approval before tickets', async () => {
  const stages = { 'interface': done('interface-1', 10) };
  await assert.rejects(assertDesignApproval({ root: process.cwd(), state: { stages }, stage: 'to-ticket', planSetId: 'set' }), REFUSED);
  for (const stage of ['tactical-design', 'interface']) {
    await assertDesignApproval({ root: process.cwd(), state: { stages }, stage, planSetId: 'set' });
  }
  assert.equal(pendingDesignApproval(stages), 'to-ticket');
  const covered = { ...stages, 'to-ticket': { ...done('ticket-1', 11), design_approval: { stage_id: 'interface', execution_id: 'interface-1' } } };
  assert.equal(pendingDesignApproval(covered), null);
  await assert.rejects(assertDesignApproval({ root: process.cwd(), state: { stages: { ...covered, 'interface': done('interface-2', 12) } }, stage: 'to-ticket', planSetId: 'set' }), REFUSED);
});

test('approval points route to the selected next stage', () => {
  for (const [source, target] of DESIGN_APPROVAL_PAIRS) {
    const stages = { [source]: done(`${source}-1`, 10) };
    const routed = resolveApproval({ stages }, '승인합니다');
    assert.equal(routed.stageId, target, source);
    assert.equal(routed.approval, 'design');
    assert.match(finishNext({ status: 'completed', code: 'OK', stageId: source, executionId: source }), /Do not start/);
  }
  for (const [stageId, target] of [['tactical-design', 'tactical-technology'], ['tactical-technology', 'tactical-ui'], ['tactical-ui', 'tactical-api'], ['tactical-api', 'tactical-data']]) {
    const next = finishNext({ status: 'completed', code: 'OK', stageId, executionId: stageId, designApprovalNeeded: false });
    assert.match(next, /without asking for stage approval/);
    assert.match(next, /harness\.mjs next/, target);
  }
});

test('a generic stage approval routes to its next stage', () => {
  const stages = { discover: done('discover-1', 10) };
  const routed = resolveApproval({ current_stage: 'discover', stages }, '그 결과로 진행해');
  assert.deepEqual(routed, { stageId: 'requirements', args: ['--stage-id', 'requirements'], approval: 'stage' });
  const stale = { ...stages, requirements: done('requirements-1', 11, { stale: { owner_stage: 'discover', blocked_stage: 'tactical-design' } }) };
  assert.equal(resolveApproval({ current_stage: 'discover', stages: stale }, '승인').stageId, 'requirements');
});

test('a refused reply points to the orchestrator reply command', () => {
  const explained = explainError(new Error('--intent must be approve or recommended and goes only with a reply'));
  assert.equal(explained.code, 'ANSWER_REFUSED');
  assert.match(explained.next[0], /harness\.mjs reply --text/);
  assert.doesNotMatch(explained.next[0], /harness-native-stage\.mjs answer/);
});
