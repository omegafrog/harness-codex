import './support/trusted-codex-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { writeExecutionInput } from '../.harness/src/workflow/execution-input.mjs';
import { tacticalReviewAssignment, tacticalReviewAssignmentText } from '../.harness/src/workflow/tactical-contract-review.mjs';
import { reopenScopeViolations } from '../.harness/src/workflow/reopen-scope.mjs';

const table = (rows) => `# D\n<!-- tactical-design: context-components-v1 -->\n## BC alpha\n\n| AS | 메서드 | 업무 | 호출 순서 | 트랜잭션 경계 | 사용 인터페이스 |\n| --- | --- | --- | --- | --- | --- |\n${rows.map(([id, w]) => `| ${id} | m | ${w} | s | t | - |`).join('\n')}\n`;

test('tacticalReviewAssignment narrows required_ids to the reopen scope and marks the rest unchangeable', async () => {
  const root = await mkdtemp(join(tmpdir(), 'scope-assign-'));
  try {
    execFileSync('git', ['init', '-q', root]);
    await mkdir(join(root, 'docs/specs/set'), { recursive: true });
    await writeFile(join(root, 'docs/specs/set/requirements.md'), 'req');
    await writeFile(join(root, 'docs/specs/set/tactical-design.md'), table([['AS-01', 'a'], ['AS-02', 'b']]));
    const args = { root, planSetId: 'set', executionId: 'dsg', mode: 'design', withFacts: false };
    await writeExecutionInput(root, { execution_id: 'dsg', skill: 'tactical-design', context: { plan_set_id: 'set', tactical_design_review_required: true } }, 'set');
    const open = await tacticalReviewAssignment(args);
    assert.ok(open.required_ids.includes('AS-01') && open.required_ids.includes('AS-02'));
    assert.equal(open.reopen_scope_ids, undefined);
    await rm(join(root, '.io/set/tactical-design/dsg/input.json'), { force: true });
    await writeExecutionInput(root, { execution_id: 'dsg', skill: 'tactical-design', context: { plan_set_id: 'set', tactical_design_review_required: true, reopen_scope: { ids: ['AS-02'] } } }, 'set');
    const scoped = await tacticalReviewAssignment(args);
    assert.ok(scoped.required_ids.includes('AS-02'));
    assert.ok(!scoped.required_ids.includes('AS-01'));
    assert.ok(scoped.unchangeable_ids.includes('AS-01'));
    assert.deepEqual(scoped.reopen_scope_ids, ['AS-02']);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('the receive-gate check rejects an out-of-scope row, accepts in-scope edits, and skips documents dirty at start', async () => {
  const root = await mkdtemp(join(tmpdir(), 'scope-gate-'));
  try {
    const git = (...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: root });
    git('init', '-q');
    const path = 'docs/specs/set/tactical-design.md';
    await mkdir(join(root, 'docs/specs/set'), { recursive: true });
    await writeFile(join(root, path), table([['AS-01', 'a'], ['AS-02', 'b']]));
    git('add', '.'); git('commit', '-qm', 'base');
    const baselinePath = join(root, 'baseline.json');
    await writeFile(baselinePath, JSON.stringify({ files: {} }));
    const input = { context: { reopen_scope: { ids: ['AS-02'] } } };
    await writeFile(join(root, path), table([['AS-01', 'a'], ['AS-02', 'b2']]));
    assert.deepEqual(reopenScopeViolations({ root, input, baselinePath }), []);
    await writeFile(join(root, path), table([['AS-01', 'a2'], ['AS-02', 'b2']]));
    const out = reopenScopeViolations({ root, input, baselinePath });
    assert.ok(out.length && out.every((v) => v.id === 'AS-01'), JSON.stringify(out));
    assert.deepEqual(reopenScopeViolations({ root, input: { context: {} }, baselinePath }), [], 'null scope means no lock');
    await writeFile(baselinePath, JSON.stringify({ files: { [path]: 'dirty' } }));
    assert.deepEqual(reopenScopeViolations({ root, input, baselinePath }), []);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('an extension allows its row in the gate and reaches the reviewer assignment as one line', async () => {
  const root = await mkdtemp(join(tmpdir(), 'scope-ext-'));
  try {
    const git = (...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: root });
    git('init', '-q');
    const path = 'docs/specs/set/tactical-design.md';
    await mkdir(join(root, 'docs/specs/set'), { recursive: true });
    await writeFile(join(root, 'docs/specs/set/requirements.md'), 'req');
    await writeFile(join(root, path), table([['AS-01', 'a'], ['AS-02', 'b']]));
    git('add', '.'); git('commit', '-qm', 'base');
    const baselinePath = join(root, 'baseline.json');
    await writeFile(baselinePath, JSON.stringify({ files: {} }));
    const input = { context: { reopen_scope: { ids: ['AS-02'] } } };
    await writeFile(join(root, path), table([['AS-01', 'a2'], ['AS-02', 'b']]));
    assert.ok(reopenScopeViolations({ root, input, baselinePath }).length);
    assert.deepEqual(reopenScopeViolations({ root, input, baselinePath, extensions: [{ id: 'AS-01', reason: 'x' }] }), []);
    await writeExecutionInput(root, { execution_id: 'dsg', skill: 'tactical-design', context: { plan_set_id: 'set', tactical_design_review_required: true, reopen_scope: { ids: ['AS-02'] } } }, 'set');
    const args = { root, planSetId: 'set', executionId: 'dsg', mode: 'design', withFacts: false };
    assert.doesNotMatch(tacticalReviewAssignmentText(await tacticalReviewAssignment(args)), /SCOPE_EXTENSION_UNNEEDED/);
    const { executionInputAbsolutePath } = await import('../.harness/src/workflow/execution-input.mjs');
    await writeFile(join(dirname(await executionInputAbsolutePath(root, 'dsg')), 'scope-extensions.json'), JSON.stringify([{ id: 'AS-01', reason: 'caller must pass the new argument' }]));
    const text = tacticalReviewAssignmentText(await tacticalReviewAssignment(args));
    assert.match(text, /AS-01: caller must pass the new argument/);
    assert.match(text, /SCOPE_EXTENSION_UNNEEDED/);
  } finally { await rm(root, { recursive: true, force: true }); }
});
