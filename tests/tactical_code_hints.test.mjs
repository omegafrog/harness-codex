import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { priorCodeResearch, addTacticalCodeHints, helperBrief, HELPER_BRIEF_PATH } from '../.harness/src/workflow/tactical-code-hints.mjs';
import { writeExecutionInput } from '../.harness/src/workflow/execution-input.mjs';
import { sessionOutputPath } from '../.harness/src/workflow/session-output.mjs';
import { sourceRoot } from './support/consumer-workflow.mjs';

const git = (root, ...a) => execFileSync('git', a, { cwd: root, encoding: 'utf8' });
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'hints-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  git(root, 'init', '-q'); git(root, 'config', 'user.email', 'a@b'); git(root, 'config', 'user.name', 'a');
  await writeFile(join(root, 'a.js'), '1'); await writeFile(join(root, 'b.js'), '1');
  git(root, 'add', '-A'); git(root, 'commit', '-qm', 'one');
  const first = git(root, 'rev-parse', 'HEAD').trim();
  await writeFile(join(root, 'a.js'), '2'); git(root, 'commit', '-qam', 'two');
  return { root, first, head: git(root, 'rev-parse', 'HEAD').trim() };
}
async function record(root, id, planId, results, { planSet = 'set', extra = {} } = {}) {
  await writeExecutionInput(root, { skill: 'tactical-code', execution_id: id, context: { plan_set_id: planSet, plan_id: planId, ...extra } }, planSet);
  await writeFile(sessionOutputPath(root, `runtime/executions/${id}/subagents.jsonl`), results.map(([at, result, type = 'code_researcher']) => JSON.stringify({ event: 'SubagentStop', agent_type: type, result, recorded_at: at })).join('\n') + '\n');
}

test('prior code research: same plan only, newest first, capped, changed_since from git', async (t) => {
  const { root, first, head } = await fixture(t);
  const state = { stages: { 'tactical-code': { execution_id: 'e4', attempts: [{ execution_id: 'e1' }, { execution_id: 'e2' }, { execution_id: 'e3' }, { execution_id: 'e5' }, { execution_id: 'e6' }] } } };
  await record(root, 'e1', 'rag', [['2026-01-01T00:00:00Z', `old\n**Inspected commit:** ${first}`]]);
  await record(root, 'e2', 'other', [['2026-01-02T00:00:00Z', 'other ticket']]);
  await record(root, 'e3', 'rag', [['2026-01-03T00:00:00Z', `mid\n**Inspected commit:** ${head}`], ['2026-01-03T00:00:01Z', 'x', 'worker']]);
  await record(root, 'e5', 'rag', [['2026-01-04T00:00:00Z', 'no commit ' + 'y'.repeat(5000)]]);
  await record(root, 'e6', 'rag', [['2026-01-05T00:00:00Z', 'newest']]);
  await record(root, 'e4', 'rag', [['2026-01-06T00:00:00Z', 'current']]);
  const hints = await priorCodeResearch({ root, state, planSetId: 'set', planId: 'rag', currentExecutionId: 'e4' });
  assert.deepEqual(hints.map((h) => h.execution_id), ['e6', 'e5', 'e3']);
  assert.equal(hints.length, 3);
  assert.equal(hints[0].changed_since, 'unknown');
  assert.ok(hints[1].text.length <= 3100 && hints[1].text.endsWith('[truncated]'));
  assert.deepEqual(hints[2].changed_since, []);
  assert.equal(hints[2].inspected_commit, head);
  state.stages['tactical-code'].attempts.push({ execution_id: 'e1' });
  const four = await priorCodeResearch({ root, state: { stages: { 'tactical-code': { execution_id: 'e4', attempts: [{ execution_id: 'e1' }] } } }, planSetId: 'set', planId: 'rag', currentExecutionId: 'e4' });
  assert.deepEqual(four[0].changed_since, ['a.js']);
  assert.equal(four[0].inspected_commit, first);
});

test('prior code research: a long changed list ends with an explicit marker', async (t) => {
  const { root, first } = await fixture(t);
  for (let i = 0; i < 33; i++) await writeFile(join(root, `f${i}.js`), 'x');
  git(root, 'add', '-A'); git(root, 'commit', '-qm', 'many');
  await record(root, 'e1', 'rag', [['2026-01-01T00:00:00Z', `old\n**Inspected commit:** ${first}`]]);
  const [hint] = await priorCodeResearch({ root, state: { stages: { 'tactical-code': { execution_id: 'e9', attempts: [{ execution_id: 'e1' }] } } }, planSetId: 'set', planId: 'rag', currentExecutionId: 'e9' });
  assert.equal(hint.changed_since.length, 31);
  assert.match(hint.changed_since.at(-1), /^\+\d+ more files$/);
});

test('prior code research: failures yield no hints, batch is per ticket, brief attached', async (t) => {
  const { root } = await fixture(t);
  assert.deepEqual(await priorCodeResearch({ root, state: null, planSetId: 'set', planId: 'rag', currentExecutionId: 'x' }), []);
  assert.deepEqual(await priorCodeResearch({ root, state: { stages: { 'tactical-code': { attempts: [{ execution_id: 'missing' }] } } }, planSetId: 'set', planId: 'rag', currentExecutionId: 'x' }), []);
  await record(root, 'e1', 'a', [['2026-01-01T00:00:00Z', 'about a ' + 'z'.repeat(400) + '\n**Inspected commit:** deadbeefdeadbeef']]);
  await record(root, 'e2', 'b', [['2026-01-02T00:00:00Z', 'about b']]);
  await record(root, 'e3', 'a', [['2026-01-02T00:00:00Z', 'batch run']], { extra: { plan_ids: ['a', 'b'] } });
  const state = { stages: { 'tactical-code': { execution_id: 'e9', attempts: [{ execution_id: 'e1' }, { execution_id: 'e2' }, { execution_id: 'e3' }] } } };
  const context = { plan_id: 'a' };
  await addTacticalCodeHints({ root, state, context, planSetId: 'set', batch: ['a', 'b'], executionId: 'e9' });
  assert.deepEqual(Object.keys(context.prior_code_research), ['a', 'b']);
  assert.equal(context.prior_code_research.a.length, 1);
  assert.equal(context.prior_code_research.a[0].changed_since, 'unknown');
  assert.match(context.prior_code_research_note, /UNVERIFIED/);
  const single = { plan_id: 'b' };
  await addTacticalCodeHints({ root, state, context: single, planSetId: 'set', batch: [], executionId: 'e9' });
  assert.equal(single.prior_code_research[0].execution_id, 'e2');
  const none = { plan_id: 'zzz' };
  await addTacticalCodeHints({ root, state, context: none, planSetId: 'set', batch: [], executionId: 'e9' });
  assert.equal('prior_code_research' in none, false);
});

test('helper brief is present, small and carries every hard prohibition of the GUIDE', async () => {
  const brief = await helperBrief(sourceRoot);
  assert.ok(brief && Buffer.byteLength(brief) <= 2048, 'brief within 2 KB');
  const guide = await readFile(join(sourceRoot, '.harness/internal-skills/tactical-code/GUIDE.md'), 'utf8');
  for (const phrase of ['tracker 갱신', 'git 명령(읽기 제외)', '`git add`', '`git commit`', 'fork하지 않', '백그라운드', '자기 worktree 안에서만']) {
    assert.ok(guide.includes(phrase), `GUIDE keeps "${phrase}"`);
    assert.ok(brief.replace('대화 fork', 'fork하지 않').replace('백그라운드 실행', '백그라운드').includes(phrase) || brief.includes(phrase), `brief carries "${phrase}"`);
  }
  assert.ok(guide.includes('helper_brief') && guide.includes('prior_code_research'));
  assert.ok(HELPER_BRIEF_PATH.endsWith('helper-brief.md'));
});

test('a ticket batch gets one handoff file per ticket with absolute worktree, ticket and GUIDE paths', async (t) => {
  const { mkdtemp, readFile: read, rm: remove } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join: joinPath } = await import('node:path');
  const { addTacticalCodeHints: add } = await import('../.harness/src/workflow/tactical-code-hints.mjs');
  const root = await mkdtemp(joinPath(tmpdir(), 'handoff-'));
  t.after(() => remove(root, { recursive: true, force: true }));
  const worktrees = { a: joinPath(root, '.io/ticket-worktrees/e1/a'), b: joinPath(root, '.io/ticket-worktrees/e1/b') };
  const { mkdir: makeDirectory, writeFile: write } = await import('node:fs/promises');
  await makeDirectory(joinPath(root, '.venv/bin'), { recursive: true });
  await write(joinPath(root, '.venv/bin/python'), '');
  const context = { plan_ids: ['a', 'b'], ticket_worktrees: worktrees, known_test_commands: ['.venv/bin/python -m pytest tests/new_test.py'] };
  await add({ root, state: {}, context, planSetId: 'set', batch: ['a', 'b'], executionId: 'e1' });
  assert.deepEqual(Object.keys(context.ticket_handoffs).sort(), ['a', 'b']);
  const text = await read(context.ticket_handoffs.b, 'utf8');
  assert.match(text, new RegExp(`only in your worktree: ${worktrees.b}`));
  assert.ok(text.includes(joinPath(worktrees.b, 'docs/plans/set/b.md')));
  assert.ok(text.includes(`\`${root}/.venv/bin/python -m pytest tests/new_test.py\``), 'an environment only the workspace has is called by its absolute path');
  assert.ok(text.includes(joinPath(root, '.harness/internal-skills/tactical-code/GUIDE.md')));
  assert.match(text, /full test task of each module \(build unit\) you changed/);
  assert.match(text, /Report an item as `remaining` only when you cannot do it here/);
  assert.match(text, /list in your report every changed ticket line with its state/);
});
