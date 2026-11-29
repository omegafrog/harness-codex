import './support/trusted-codex-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { markRequirementsRevision } from '../.harness/src/workflow/stage-reopen.mjs';
import { WORKTREE_STAGE } from '../.harness/src/workflow/worktree-stages.mjs';

const done = (executionId) => ({ execution_id: executionId, status: 'completed', code: 'OK' });
const flow = (extra = {}) => ({
  stages: {
    [WORKTREE_STAGE.REQUIREMENTS_FIX]: done('req-1'),
    [WORKTREE_STAGE.TO_TICKET]: done('ticket-1'),
    [WORKTREE_STAGE.TRACKER_PUBLISH]: done('publish-1'),
    ...extra,
  },
});

test('a requirements revision after tracker-publish is accepted and marks the published flow stale in order', () => {
  const state = flow();
  markRequirementsRevision(state, WORKTREE_STAGE.REQUIREMENTS_FIX, 'req-1', 'req-2', '2026-11-29T00:00:00.000Z');
  assert.equal(state.stages[WORKTREE_STAGE.REQUIREMENTS_FIX].stale, undefined, 'the owning stage itself is not stale');
  for (const id of [WORKTREE_STAGE.TO_TICKET, WORKTREE_STAGE.TRACKER_PUBLISH]) {
    assert.deepEqual(state.stages[id].stale.rerun_order, [WORKTREE_STAGE.REQUIREMENTS_FIX, WORKTREE_STAGE.TO_TICKET, WORKTREE_STAGE.TRACKER_PUBLISH], id);
    assert.equal(state.stages[id].stale.reopened_for, 'req-2');
    assert.equal(state.stages[id].stale.reason, 'user_revision');
  }
});

test('a requirements revision after implementation starts preserves history and marks the plan and code stale', () => {
  const state = flow({ [WORKTREE_STAGE.TACTICAL_CODE]: done('code-1') });
  markRequirementsRevision(state, WORKTREE_STAGE.REQUIREMENTS_FIX, 'req-1', 'req-2', 'now');
  assert.equal(state.stages[WORKTREE_STAGE.TACTICAL_CODE].execution_id, 'code-1');
  for (const id of [WORKTREE_STAGE.TO_TICKET, WORKTREE_STAGE.TRACKER_PUBLISH, WORKTREE_STAGE.TACTICAL_CODE]) {
    assert.equal(state.stages[id].stale.reason, 'user_revision');
    assert.equal(state.stages[id].stale.reopened_for, 'req-2');
  }
});

test('a requirements revision after legacy implementation starts marks it stale without erasing its result', () => {
  const state = flow({ [WORKTREE_STAGE.IMPLEMENT]: done('impl-1') });
  markRequirementsRevision(state, WORKTREE_STAGE.REQUIREMENTS_FIX, 'req-1', 'req-2', 'now');
  assert.equal(state.stages[WORKTREE_STAGE.IMPLEMENT].execution_id, 'impl-1');
  assert.equal(state.stages[WORKTREE_STAGE.IMPLEMENT].stale.reason, 'user_revision');
});
