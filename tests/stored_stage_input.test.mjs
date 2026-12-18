import assert from 'node:assert/strict';
import test from 'node:test';
import { storedStageInput } from '../.harness/src/workflow/stage-input.mjs';

const input = (skill) => ({ schema_version: 1, execution_id: 'e1', skill, workspace_root: '/w', session_directory: '/w/.io', input_refs: [], context: { worktree_ref: '/w/.io/worktree.json', plan_set_id: 'plan-1', stage_id: skill } });

test('the stored to-ticket input keeps context.plan_set_id, which its GUIDE uses to place every plan document', () => {
  const stored = storedStageInput(input('to-ticket'));
  assert.equal(stored.context.plan_set_id, 'plan-1');
  assert.equal(stored.workspace_root, undefined);
});

test('a pre-spec stage input still derives the plan set from worktree.json', () => {
  assert.equal(storedStageInput(input('discover')).context.plan_set_id, undefined);
});
