import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { invariantDecisionAssignment, invariantDecisionAssignmentText } from '../.harness/src/workflow/invariant-decision-assignment.mjs';
import { writeExecutionInput } from '../.harness/src/workflow/execution-input.mjs';

test('the invariant decider gets the design documents and rule ids from Harness, not only from its caller', async () => {
  const root = await mkdtemp(join(tmpdir(), 'invariant-assignment-'));
  try {
    execFileSync('git', ['init', '-q', root]);
    await mkdir(join(root, 'docs/specs/set'), { recursive: true });
    await writeFile(join(root, 'docs/specs/set/requirements.md'), '# req\n- BIZ-01 ...\n- INV-10 x\n- INV-2 y\n- EX-03 z\n- BIZ-01 again\n');
    await writeFile(join(root, 'docs/specs/set/tactical-design.md'), '# design');
    await writeExecutionInput(root, { execution_id: 'td', skill: 'tactical-design', context: { plan_set_id: 'set' } }, 'set');
    const assignment = await invariantDecisionAssignment({ root, planSetId: 'set', executionId: 'td' });
    assert.deepEqual(assignment.rule_ids, ['BIZ-01', 'EX-03', 'INV-2', 'INV-10']);
    assert.ok(assignment.documents['docs/specs/set/requirements.md']);
    assert.ok(assignment.documents['docs/specs/set/tactical-design.md']);
    const text = invariantDecisionAssignmentText(assignment);
    assert.match(text, /not a gap/);
    assert.match(text, /INV-10/);
  } finally { await rm(root, { recursive: true, force: true }); }
});
