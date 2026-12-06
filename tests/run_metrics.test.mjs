import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { parseYaml } from '../.harness/src/eval/yaml.mjs';
import { validateCaseManifest } from '../.harness/src/eval/case-loader.mjs';
import { summarizeStageState } from '../.harness/src/eval/run-metrics.mjs';

test('summarizeStageState counts reruns, pending reopens and stale stages', () => {
  const state = {
    stages: { a: { status: 'completed', attempts: [{}, {}, {}] }, b: { status: 'blocked', attempts: [{}], stale: { owner_stage: 'a' } }, c: {} },
    reopen_counts: { 'b>a': { count: 2 }, 'c>a': { count: 1 } },
  };
  assert.deepEqual(summarizeStageState(state), { stages_total: 3, stages_completed: 1, stage_attempts: 4, stage_reruns: 2, pending_reopens: 3, stale_stages: 1 });
  assert.equal(summarizeStageState(null).stages_total, 0);
});

test('workload case manifests satisfy the manifest contract', async () => {
  for (const id of ['workload-ticket', 'workload-fix', 'workload-review']) {
    const text = await readFile(new URL(`../evals/cases/${id}.yaml`, import.meta.url), 'utf8');
    assert.equal(validateCaseManifest(parseYaml(text), id).id, id);
  }
});
