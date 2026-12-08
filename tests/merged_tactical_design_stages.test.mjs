// ADR-016 D3b: tactical-design replaces domain-model, aggregate-design, application-service and context-boundary.
// The requirements approval check targets tactical-design.
import './support/trusted-codex-home.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  MERGED_STAGE_PARTS, TACTICAL_DESIGN_STAGES, canonicalStageId, mergedStageId, migrateMergedRequirementsStages, stageCovers, stagePartsOf,
} from '../.harness/src/workflow/worktree-stages.mjs';
import { FINAL_TACTICAL_STAGE } from '../.harness/src/workflow/domain-model-gate.mjs';

const PARTS = ['domain-model', 'aggregate-design', 'application-service', 'context-boundary'];
const done = (execution_id) => ({ status: 'completed', code: 'OK', execution_id, finished_at: '2026-12-01T00:00:00.000Z' });

test('tactical-design names its four parts in order, and each old id resolves to it', () => {
  assert.deepEqual(MERGED_STAGE_PARTS['tactical-design'], PARTS);
  assert.deepEqual(stagePartsOf('tactical-design'), PARTS);
  assert.deepEqual(TACTICAL_DESIGN_STAGES, ['tactical-design']);
  assert.equal(FINAL_TACTICAL_STAGE, 'tactical-design');
  for (const id of PARTS) {
    assert.equal(mergedStageId(id), 'tactical-design');
    assert.equal(canonicalStageId(id), 'tactical-design');
    assert.ok(stageCovers('tactical-design', id));
  }
  assert.equal(mergedStageId('tactical-technology'), 'tactical-technology');
});

test('a state halfway through the old tactical stages migrates to tactical-design not completed', () => {
  const stages = { 'domain-model': done('dm-1'), 'aggregate-design': { status: 'waiting', execution_id: 'ag-1' } };
  const migrated = migrateMergedRequirementsStages(stages);
  assert.notEqual(migrated['tactical-design']?.status, 'completed');
  // The merged entry exists and must rerun, so next never skips past tactical-design.
  assert.equal(migrated['tactical-design'].status, 'pending');
  assert.deepEqual(migrated['tactical-design'].migrated_from, PARTS);
  assert.equal(migrateMergedRequirementsStages(migrated), migrated);
});

test('all four parts completed migrate to tactical-design completed and keep the requirements approval', () => {
  const approval = { execution_id: 'req-1', approved_at: '2026-12-01T00:00:00.000Z' };
  const stages = Object.fromEntries(PARTS.map((id, i) => [id, { ...done(`${id}-${i}`), ...(i === 0 ? { requirements_approval: approval } : {}) }]));
  const migrated = migrateMergedRequirementsStages(stages);
  assert.equal(migrated['tactical-design'].status, 'completed');
  assert.deepEqual(migrated['tactical-design'].requirements_approval, approval);
  assert.deepEqual(migrated['tactical-design'].migrated_from, PARTS);
  assert.equal(migrateMergedRequirementsStages(migrated), migrated);
});
