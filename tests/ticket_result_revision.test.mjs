import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveRevision } from '../.harness/src/workflow/answer-text.mjs';

async function fixture({ context, current = 'tactical-code', approved = false }) {
  const root = await mkdtemp(join(tmpdir(), 'ticket-rev-'));
  await mkdir(join(root, '.io/runtime/orchestrator'), { recursive: true });
  await mkdir(join(root, '.io/ps/tactical-code/ex-1'), { recursive: true });
  await writeFile(join(root, '.io/ps/tactical-code/ex-1/input.json'), JSON.stringify({ execution_id: 'ex-1', skill: 'tactical-code', context }));
  const entry = { execution_id: 'ex-1', status: 'completed', code: 'OK', finished_at: '2026-01-01T00:00:00.000Z', ...(approved ? { completion_approval: { status: 'approved', execution_id: 'ex-1', approval_answer: 'ok', approved_at: '2026-01-01T00:01:00.000Z' } } : {}) };
  await writeFile(join(root, '.io/runtime/orchestrator/state.json'), JSON.stringify({ current_stage: current, status: 'waiting', stages: { 'tactical-code': entry } }));
  return root;
}

test('revise tactical-code while its result awaits approval relaunches the same tickets with the feedback', async () => {
  for (const [context, plan] of [[{ plan_id: 'T-1' }, 'T-1'], [{ plan_id: 'T-1', plan_ids: ['T-1', 'T-2'] }, 'T-1,T-2']]) {
    const r = resolveRevision(await fixture({ context }), ' fix it ', 'tactical-code');
    assert.equal(r.clarification, undefined);
    assert.deepEqual(r.args, ['--stage-id', 'tactical-code', '--plan', plan, '--user-revision', 'true', '--feedback', 'fix it']);
    assert.equal(r.revision, true);
  }
});

test('tactical-code is not revisable once approved or when another stage is current', async () => {
  for (const opts of [{ approved: true }, { current: 'e2e-test' }]) {
    const r = resolveRevision(await fixture({ context: { plan_id: 'T-1' }, ...opts }), 'x', 'tactical-code');
    assert.ok(r.clarification);
    assert.ok(!r.revisable_stages.includes('tactical-code'));
  }
});
