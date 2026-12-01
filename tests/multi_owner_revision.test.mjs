import test from 'node:test';
import assert from 'node:assert/strict';
import { markRequirementsRevision, parseRevisionDirectives, staleFeedback } from '../.harness/src/workflow/stage-reopen.mjs';
import { WORKTREE_STAGE } from '../.harness/src/workflow/worktree-stages.mjs';

const done = (executionId) => ({ execution_id: executionId, status: 'completed', code: 'OK' });
const flow = () => ({
  stages: {
    [WORKTREE_STAGE.REQUIREMENTS_FIX]: done('req-1'),
    [WORKTREE_STAGE.BOUNDED_CONTEXT]: done('bc-1'),
    [WORKTREE_STAGE.TO_TICKET]: done('ticket-1'),
  },
});
const owner = WORKTREE_STAGE.REQUIREMENTS_FIX;
const later = WORKTREE_STAGE.BOUNDED_CONTEXT;
const eligible = [WORKTREE_STAGE.REQUIREMENTS_FIX, WORKTREE_STAGE.BOUNDED_CONTEXT];

test('a multi-owner revision request is validated and returned in rerun order', () => {
  const entries = parseRevisionDirectives([{ stage: later, feedback: ' second ' }, { stage: owner, feedback: 'first' }], eligible);
  assert.deepEqual(entries, [{ stage: owner, feedback: 'first' }, { stage: later, feedback: 'second' }]);
});

test('a multi-owner revision request refuses every malformed case with USER_REVISION_REFUSED', () => {
  const refused = [
    [],
    'not a list',
    [{ stage: owner }],
    [{ stage: owner, feedback: 'x', extra: 1 }],
    [{ stage: 'no-such-stage', feedback: 'x' }],
    [{ stage: WORKTREE_STAGE.TO_TICKET, feedback: 'x' }],
    [{ stage: owner, feedback: '   ' }],
    [{ stage: owner, feedback: 'a' }, { stage: owner, feedback: 'b' }],
  ];
  for (const request of refused) {
    assert.throws(() => parseRevisionDirectives(request, eligible), (error) => error.code === 'USER_REVISION_REFUSED', JSON.stringify(request));
  }
});

test('the earliest named stage is the owner and each later named stage keeps its feedback as a directive', () => {
  const state = flow();
  const directives = { [owner]: 'first', [later]: 'second instruction' };
  markRequirementsRevision(state, owner, 'req-1', 'req-2', '2026-12-01T00:00:00.000Z', directives);
  assert.equal(state.stages[owner].stale, undefined, 'the owner is run again, not marked stale');
  assert.equal(state.stages[later].stale.directives, 'second instruction');
  assert.deepEqual(state.stages[later].stale.rerun_order, [owner, later, WORKTREE_STAGE.TO_TICKET]);
  assert.equal(state.stages[WORKTREE_STAGE.TO_TICKET].stale.directives, undefined, 'an unnamed downstream stage gets no directive');
});

test('a directive for a stage that precedes the owner is refused', () => {
  const state = flow();
  assert.throws(() => markRequirementsRevision(state, later, 'bc-1', 'bc-2', 'now', { [owner]: 'too early' }), /지정된 단계 중 가장 앞선 단계/);
});

test('a stale stage with a directive gets the directive verbatim in its feedback', () => {
  const state = flow();
  markRequirementsRevision(state, owner, 'req-1', 'req-2', 'now', { [later]: 'Keep the 2-level check. Do not split it.' });
  const feedback = staleFeedback(later, state.stages[later].stale);
  assert.ok(feedback.includes("The user's instruction for this stage, verbatim:\nKeep the 2-level check. Do not split it."));
});

test('single-stage revisions keep their previous behavior with no directive anywhere', () => {
  const state = flow();
  markRequirementsRevision(state, owner, 'req-1', 'req-2', 'now');
  assert.equal(state.stages[later].stale.directives, undefined);
  assert.equal(Object.hasOwn(state.stages[later].stale, 'directives'), false);
  assert.equal(staleFeedback(later, state.stages[later].stale).includes('verbatim'), false);
});
