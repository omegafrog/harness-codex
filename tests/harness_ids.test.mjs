import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { ID_KINDS, codexTaskName, explainId, formatId, newId, parseId } from '../.harness/src/workflow/harness-ids.mjs';
import { WORKTREE_STAGE } from '../.harness/src/workflow/worktree-stages.mjs';
import { assignHelperResult, helperResultText } from '../.harness/src/workflow/helper-result.mjs';
import { START_CONTEXT_BYTES, fitStartContext, startContextPath } from '../.harness/src/workflow/start-context.mjs';
import { helperReadBudgetDecision } from '../.harness/scripts/harness-write-guard.mjs';

const source = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const workspace = () => realpathSync(mkdtempSync(join(tmpdir(), 'ids-')));

test('every stage and kind makes an id that reads back to the same stage, kind and subject', () => {
  for (const stage of [...Object.values(WORKTREE_STAGE), 'setup']) for (const kind of Object.keys(ID_KINDS)) for (const subject of [null, 'tactical_contract_reviewer']) {
    const parsed = parseId(formatId({ stage, kind, subject, number: 7, scope: '/w' }));
    assert.deepEqual([parsed?.stage, parsed?.kind, parsed?.subject, parsed?.number], [stage, kind, subject && 'tactical-contract-reviewer', 7]);
  }
});

test('an id is made from its rule alone, and its check letters differ per workspace and hold no hex digit', () => {
  const id = formatId({ stage: 'tactical-design', kind: 'run', number: 12, scope: '/w/a' });
  assert.match(id, /^tactical-design-run-012-[g-z]{3}$/);
  assert.equal(id, formatId({ stage: 'tactical-design', kind: 'run', number: 12, scope: '/w/a' }));
  assert.notEqual(id, formatId({ stage: 'tactical-design', kind: 'run', number: 12, scope: '/w/b' }));
  assert.throws(() => formatId({ stage: 'x', kind: 'nope', number: 1 }), /Unknown id kind/);
});

test('ids count up, are never given out twice, and survive the removal of the execution', () => {
  const root = workspace(), stage = 'tactical-design';
  assert.equal(parseId(newId({ root, stage })).number, 1);
  mkdirSync(join(root, '.io/runtime/executions', formatId({ stage, kind: 'run', number: 5, scope: root })), { recursive: true });
  assert.equal(parseId(newId({ root, stage })).number, 6);
  rmSync(join(root, '.io/runtime/executions'), { recursive: true });
  assert.equal(parseId(newId({ root, stage })).number, 7);
  assert.equal(parseId(newId({ root, stage: 'interface' })).number, 1, 'each stage counts on its own');
});

test('parallel launches never share an id', async () => {
  const root = workspace();
  execFileSync('git', ['init', '-q', root]);
  const made = await Promise.all(Array.from({ length: 8 }, () => promisify(execFile)(process.execPath, [join(source, '.harness/scripts/harness-id.mjs'), 'new', '--stage', 'tactical-code'], { cwd: root }).then((r) => r.stdout.trim())));
  assert.equal(new Set(made).size, 8);
});

test('the command explains an id, marks one that was never issued, and refuses anything else', () => {
  const root = workspace();
  execFileSync('git', ['init', '-q', root]);
  const run = (...args) => spawnSync(process.execPath, [join(source, '.harness/scripts/harness-id.mjs'), ...args], { cwd: root, encoding: 'utf8' });
  const id = run('new', '--stage', 'interface').stdout.trim();
  const found = JSON.parse(run('explain', id).stdout);
  assert.deepEqual([found.stage, found.kind, found.location, found.issued], ['interface', 'run', `.io/runtime/executions/${id}/`, true]);
  assert.equal(JSON.parse(run('explain', id.replace('-001-', '-002-')).stdout).issued, false);
  assert.equal(run('explain', 'whatever').status, 1);
  assert.equal(run('new', '--stage', 'interface', '--kind', 'result').status, 1);
  assert.equal(explainId('interface-3ce32051-864c-45b0-9360-f71bad53ebee').stage, 'interface', 'ids of older versions stay readable');
});

test('a Codex worker is named by its whole execution id; older ids keep their old name', () => {
  assert.equal(codexTaskName('tactical-design', 'tactical-design-run-012-kmt'), 'tactical_design_run_012_kmt');
  assert.equal(codexTaskName('tactical-design', 'tactical-design-47057577-c672-4b91-a965-9c154e81a134'), 'tactical_design_4e81a134');
});

test('helper files name the stage, what the file is and whose it is, and only that agent owns them', async () => {
  const session = join(workspace(), '.io'), executionId = 'tactical-design-run-001-kmt', agentType = 'tactical_contract_reviewer';
  const assign = (agentId) => assignHelperResult({ session, executionId, agentId, agentType });
  const [a, b] = [await assign('01a2bbcc-f967'), await assign('01a2bbcd-0961')];
  assert.equal(a.relative, `runtime/executions/${executionId}/helper-results/tactical-design-result-tactical-contract-reviewer-01.json`);
  assert.match(b.relative, /reviewer-02\.json$/);
  assert.equal((await assign('01a2bbcc-f967')).relative, a.relative, 'the same agent keeps its file');
  assert.match((await assignHelperResult({ session, executionId, agentId: 'r1', agentType: 'code_researcher' })).relative, /tactical-design-result-code-researcher-01\.txt$/);

  const dir = join(session, 'runtime/executions', executionId, 'start-context');
  const text = `line ${'x'.repeat(START_CONTEXT_BYTES)}\nrest`;
  const file = join(dir, 'tactical-design-start-tactical-contract-reviewer-02.md');
  assert.ok(fitStartContext(text, { dir, agentId: '01a2bbcd-0961', agentType }).includes(file));
  assert.equal(startContextPath(dir, '01a2bbcd-0961'), file);
  assert.equal(readFileSync(file, 'utf8'), text);
  const read = (agent_id) => helperReadBudgetDecision({ hook_event_name: 'PreToolUse', tool_name: 'Read', agent_id, cwd: '/x', tool_input: { file_path: file } }, {});
  assert.equal(read('01a2bbcd-0961'), null);

  const reply = (agent_id, start) => helperResultText({ session, executionId, event: { agent_id, agent_type: agentType }, start, finalText: '{"result_path":"x"}' });
  assert.equal((await reply('01a2bbcc-f967', { result_path: b.relative })).status, 'unsafe', "another agent's file is refused");
  assert.equal((await reply('01a2bbcc-f967', { result_path: a.relative })).status, 'missing');
  assert.equal((await assignHelperResult({ session, executionId: 'tactical-design-47057577-c672-4b91-a965-9c154e81a134', agentId: 'a1', agentType })).relative.split('/').pop(), 'a1.json', 'a running execution of an older version keeps its file names');
});

test('no source names an execution with a random id', () => {
  const files = (directory) => readdirSync(directory, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? files(join(directory, e.name)) : e.name.endsWith('.mjs') ? [join(directory, e.name)] : []);
  for (const file of [...files(join(source, '.harness/src/workflow')), ...files(join(source, '.harness/scripts'))]) {
    assert.doesNotMatch(readFileSync(file, 'utf8'), /(?:execution_?id|executionId)\w*\s*=[^;\n]*randomUUID/i, `${file}: use newId from harness-ids.mjs`);
  }
});
