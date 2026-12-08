import './support/trusted-codex-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { markRequirementsRevision } from '../.harness/src/workflow/stage-reopen.mjs';
import { WORKTREE_STAGE } from '../.harness/src/workflow/worktree-stages.mjs';
import { publicationDone } from '../.harness/src/workflow/runner-publication.mjs';

const done = (executionId) => ({ execution_id: executionId, status: 'completed', code: 'OK' });
const flow = (extra = {}) => ({
  stages: {
    [WORKTREE_STAGE.REQUIREMENTS_FIX]: done('req-1'),
    // ADR-016 D3c: the runner's publication is recorded on the to-ticket entry it published.
    [WORKTREE_STAGE.TO_TICKET]: { ...done('ticket-1'), publication: { status: 'completed', to_ticket_execution_id: 'ticket-1', published_issues: [] } },
    ...extra,
  },
});

test('a requirements revision after publication is accepted and marks the published to-ticket stale in order', () => {
  const state = flow();
  assert.equal(publicationDone(state.stages), true);
  markRequirementsRevision(state, WORKTREE_STAGE.REQUIREMENTS_FIX, 'req-1', 'req-2', '2026-11-29T00:00:00.000Z');
  assert.equal(state.stages[WORKTREE_STAGE.REQUIREMENTS_FIX].stale, undefined, 'the owning stage itself is not stale');
  const { stale } = state.stages[WORKTREE_STAGE.TO_TICKET];
  assert.deepEqual(stale.rerun_order, [WORKTREE_STAGE.REQUIREMENTS_FIX, WORKTREE_STAGE.TO_TICKET]);
  assert.equal(stale.reopened_for, 'req-2');
  assert.equal(stale.reason, 'user_revision');
  assert.equal(publicationDone(state.stages), false, 'a stale to-ticket publication must be redone after the rerun');
});

test('a requirements revision after implementation starts preserves history and marks the plan and code stale', () => {
  const state = flow({ [WORKTREE_STAGE.TACTICAL_CODE]: done('code-1') });
  markRequirementsRevision(state, WORKTREE_STAGE.REQUIREMENTS_FIX, 'req-1', 'req-2', 'now');
  assert.equal(state.stages[WORKTREE_STAGE.TACTICAL_CODE].execution_id, 'code-1');
  for (const id of [WORKTREE_STAGE.TO_TICKET, WORKTREE_STAGE.TACTICAL_CODE]) {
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
