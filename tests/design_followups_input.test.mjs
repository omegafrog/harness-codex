import './support/trusted-codex-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { collectDesignFollowups } from '../.harness/src/workflow/stage-input.mjs';

const followup = { category: 'nonblocking', owner_stage: 'tactical-api', summary: 'controller location unspecified', evidence: 'api.md', rationale: 'implementer can settle it' };

async function fixture(result) {
  const root = await mkdtemp(join(tmpdir(), 'followups-'));
  spawnSync('git', ['init', '-q'], { cwd: root });
  const session = join(root, '.io');
  await mkdir(join(session, 'runtime/executions/interface-1'), { recursive: true });
  await writeFile(join(session, 'runtime/executions/interface-1/result.json'), JSON.stringify(result));
  const state = { stages: { interface: { status: 'completed', code: 'OK', execution_id: 'interface-1', result_ref: 'runtime/executions/interface-1/result.json' } } };
  return { root, session, state };
}

test('to-ticket input carries review_followups of the approved design result', async () => {
  const f = await fixture({ summary: 's', result: { review_followups: [followup] } });
  assert.deepEqual(await collectDesignFollowups(f), [{ stage_id: 'interface', ...followup }]);
});

test('no review_followups yields nothing, so the context key is omitted', async () => {
  const f = await fixture({ summary: 's', result: {} });
  assert.deepEqual(await collectDesignFollowups(f), []);
});
