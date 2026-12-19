// A design stage that fixed its review findings continues itself while each round's open review ids change.
import './support/trusted-codex-home.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { consumerWorkflow } from './support/consumer-workflow.mjs';

function harness(workspace, args) {
  const session = JSON.parse(readFileSync(join(workspace, '.io/runtime/orchestrator/state.json'), 'utf8')).orchestrator_session_id;
  const run = spawnSync(process.execPath, [join(workspace, '.harness/scripts/harness.mjs'), ...args], { cwd: workspace, encoding: 'utf8', env: { ...process.env, CODEX_THREAD_ID: session } });
  assert.equal(run.status, 0, run.stderr || run.stdout);
  return JSON.parse(run.stdout);
}

test('review rounds continue while the open review ids change and ask once they repeat', async (t) => {
  const { workspace } = await consumerWorkflow(t, '게시글 삭제 기능을 추가해줘');
  const statePath = join(workspace, '.io/runtime/orchestrator/state.json');
  await writeFile(join(workspace, '.harness/scripts/harness-native-stage.mjs'), `console.log(JSON.stringify({status:'launched',execution_id:'tactical-design-next',stage_id:'tactical-design',agent_profile:'tactical_designer'}));\n`);
  const round = async (id, open) => {
    const ref = `runtime/executions/${id}/result.json`, dir = join(workspace, '.io/runtime/executions', id);
    await mkdir(dir, { recursive: true });
    await writeFile(join(workspace, '.io', ref), JSON.stringify({ summary: '수정 후 재검토 필요', questions: [], review_request: null }));
    const review = { verdict: 'revise', findings: [], checked: open.map((x) => ({ id: x, result: 'gap', evidence: 'src/a.js' })), traces: [] };
    await writeFile(join(dir, 'subagents.jsonl'), [{ event: 'SubagentStart', agent_type: 'tactical_contract_reviewer', agent_id: `${id}-r`, shard: 1 }, { event: 'SubagentStop', agent_type: 'tactical_contract_reviewer', agent_id: `${id}-r`, result: JSON.stringify(review) }].map(JSON.stringify).join('\n') + '\n');
    const st = JSON.parse(await readFile(statePath, 'utf8'));
    st.current_stage = 'tactical-design';
    st.stages['tactical-design'] = { status: 'waiting', code: 'REVIEW_REQUIRED', execution_id: id, result_ref: ref };
    await writeFile(statePath, JSON.stringify(st));
    await writeFile(join(workspace, '.io/runtime/orchestrator/next-pending.json'), JSON.stringify({ stage_id: 'tactical-design', status: 'waiting', code: 'REVIEW_REQUIRED', summary: '재검토', questions: [] }));
    return harness(workspace, ['next']);
  };
  assert.equal((await round('td-1', ['AS-01', 'AS-02'])).kind, 'spawn');
  assert.equal((await round('td-2', ['AS-06'])).kind, 'spawn', 'new open ids are progress: the stage continues itself');
  const repeated = await round('td-3', ['AS-06']);
  assert.equal(repeated.kind, 'ask');
  assert.equal(repeated.code, 'INTERNAL_REVIEW_RETRY');
});
