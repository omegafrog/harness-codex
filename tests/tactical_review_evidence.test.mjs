import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { codeIdentifiers, evidencePaths, symbolFacts, tacticalContractReview, tacticalContractSnapshot, tacticalReviewAssignmentText, unverifiedShards } from '../.harness/src/workflow/tactical-contract-review.mjs';
import { writeExecutionInput } from '../.harness/src/workflow/execution-input.mjs';

test('code identifiers come from CamelCase types and methods after a dot, never from AS ids', () => {
  assert.deepEqual(codeIdentifiers(['AS-03', 'P1', 'VectorSearchPort', 'FooService.runNow', 'plain']), ['VectorSearchPort', 'FooService', 'FooService.runNow']);
  assert.deepEqual(evidencePaths('src/a/B.java:12-30, `C.py`#x and prose.'), ['src/a/B.java', 'C.py']);
});

test('evidencePaths ends a token at any non-path character such as Hangul', () => {
  assert.deepEqual(evidencePaths('src/a/B.java:7-42와 Foo.java:14가 Bar.java:9-35를 x.py:3에'), ['src/a/B.java', 'Foo.java', 'Bar.java', 'x.py']);
});

test('symbol facts report found and missing symbols, ignoring documentation', async () => {
  const root = await mkdtemp(join(tmpdir(), 'symbol-facts-'));
  try {
    execFileSync('git', ['init', '-q', root]);
    await mkdir(join(root, 'src'), { recursive: true });
    await mkdir(join(root, 'docs'), { recursive: true });
    await writeFile(join(root, 'src/a.py'), 'x = 1\nclass RealPort:\n  pass\n');
    await writeFile(join(root, 'docs/d.md'), 'GhostPort RealPort\n');
    execFileSync('git', ['-C', root, 'add', '.']);
    const facts = await symbolFacts({ root, ids: ['RealPort', 'GhostPort'] });
    assert.deepEqual(facts, [{ id: 'RealPort', symbol: 'RealPort', found: ['src/a.py:2'] }, { id: 'GhostPort', symbol: 'GhostPort', found: [] }]);
    assert.match(tacticalReviewAssignmentText({ scope: {}, documents: [], required_ids: [], symbol_facts: facts, output_contract: 'X' }, 'p'), /C-EXISTING/);
    assert.deepEqual(await symbolFacts({ root: join(root, 'missing'), ids: ['RealPort'] }), []);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('checked evidence is required for new admissions and must name an existing path for ok ids', async () => {
  const root = await mkdtemp(join(tmpdir(), 'checked-evidence-'));
  try {
    execFileSync('git', ['init', '-q', root]);
    await mkdir(join(root, 'docs/specs/set'), { recursive: true });
    await writeFile(join(root, 'docs/specs/set/requirements.md'), 'req');
    await writeFile(join(root, 'real.js'), 'x');
    await mkdir(join(root, 'src/svc/deep/rag'), { recursive: true });
    await writeFile(join(root, 'src/svc/deep/rag/Applied.java'), 'class Applied {}');
    await writeFile(join(root, 'RealPort.java'), 'interface RealPort {}');
    execFileSync('git', ['-C', root, 'add', '.']);
    await writeExecutionInput(root, { execution_id: 'data', skill: 'tactical-design', context: { plan_set_id: 'set', tactical_contract_review_required: true, tactical_contract_review_ledger: true } }, 'set');
    const args = { root, planSetId: 'set', executionId: 'data', mode: 'design' };
    const hash = await tacticalContractSnapshot(args);
    const path = join(root, '.io/runtime/executions/data/subagents.jsonl');
    const run = async (checked, start = {}) => {
      const ev = (name, extra = {}) => ({ event: name, agent_id: 'f', session_id: 's', agent_type: 'tactical_contract_reviewer', contract_snapshot: hash, ...(name === 'SubagentStop' ? { provenance_verified: true } : {}), ...extra });
      await mkdir(join(root, '.io/runtime/executions/data'), { recursive: true });
      await writeFile(path, [ev('SubagentStart', { scope_mode: 'full', required_ids: ['AS-01'], requirement_ids: [], unchangeable_ids: [], ...start }), ev('SubagentStop', { result: JSON.stringify({ verdict: 'pass', findings: [], checked, traces: [] }) })].map(JSON.stringify).join('\n') + '\n');
      return tacticalContractReview({ ...args, firstRound: true });
    };
    assert.equal((await run([{ id: 'AS-01', result: 'ok' }])).ok, true, 'legacy shape stays accepted');
    assert.equal((await run([{ id: 'AS-01', result: 'ok' }], { checked_evidence: true })).reason, 'INCOMPLETE');
    const ghost = await run([{ id: 'AS-01', result: 'ok', evidence: 'Looked at GhostPort.java' }], { checked_evidence: true });
    assert.equal(ghost.reason, 'INCOMPLETE');
    assert.match(ghost.message, /AS-01/);
    assert.equal(ghost.unfinished, true, 'unevidenced ok ids are a pending narrowed re-review, not a stage failure');
    assert.deepEqual([...await unverifiedShards({ root, executionId: 'data', snapshot: hash })], [[1, { ids: ['AS-01'], attempt: 1 }]]);
    assert.equal((await run([{ id: 'AS-01', result: 'ok', evidence: 'real.js:3' }], { checked_evidence: true })).ok, true);
    // A symbol that exists in source is verified in source: citing only the design document is not evidence.
    const real = { required_ids: ['RealPort'], checked_evidence: true };
    const byDesign = await run([{ id: 'RealPort', result: 'ok', evidence: 'docs/specs/set/requirements.md' }], real);
    assert.equal(byDesign.reason, 'INCOMPLETE');
    assert.equal((await run([{ id: 'RealPort', result: 'ok', evidence: 'RealPort.java:1' }], real)).ok, true);
    // A symbol found nowhere in source is new: the design is its evidence, so no file path is required.
    assert.equal((await run([{ id: 'NewlyDesignedPort', result: 'ok', evidence: '설계 102행이 신규 포트로 명시' }], { required_ids: ['NewlyDesignedPort'], checked_evidence: true })).ok, true);
    // Korean particles glued to a path do not hide it; abbreviated paths resolve against tracked files.
    for (const evidence of ['real.js:3-9와 확인', 'real.js:3를 열람', 'real.js:3에서', 'RealPort.java:14가 있음']) assert.equal((await run([{ id: 'AS-01', result: 'ok', evidence }], { checked_evidence: true })).ok, true, evidence);
    assert.equal((await run([{ id: 'AS-01', result: 'ok', evidence: 'src/svc/.../rag/Applied.java:7-42와' }], { checked_evidence: true })).ok, true);
    assert.equal((await run([{ id: 'AS-01', result: 'ok', evidence: 'src/svc/.../rag/Missing.java:7' }], { checked_evidence: true })).reason, 'INCOMPLETE');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('checked_paths reviewers are proven by structured paths only; legacy prose stays; send-back names ids', async () => {
  const { reviewerSendBack } = await import('../.harness/src/workflow/tactical-contract-review.mjs');
  const root = await mkdtemp(join(tmpdir(), 'checked-paths-'));
  try {
    execFileSync('git', ['init', '-q', root]);
    await mkdir(join(root, 'docs/specs/set'), { recursive: true });
    await writeFile(join(root, 'docs/specs/set/requirements.md'), 'req');
    await writeFile(join(root, 'real.js'), 'class RealPort {}\n');
    execFileSync('git', ['-C', root, 'add', '.']);
    await writeExecutionInput(root, { execution_id: 'data', skill: 'tactical-design', context: { plan_set_id: 'set', tactical_contract_review_required: true, tactical_contract_review_ledger: true } }, 'set');
    const args = { root, planSetId: 'set', executionId: 'data', mode: 'design' };
    const hash = await tacticalContractSnapshot(args);
    const path = join(root, '.io/runtime/executions/data/subagents.jsonl');
    const events = (checked, start) => {
      const ev = (name, extra = {}) => ({ event: name, agent_id: 'f', session_id: 's', agent_type: 'tactical_contract_reviewer', contract_snapshot: hash, ...(name === 'SubagentStop' ? { provenance_verified: true } : {}), ...extra });
      return [ev('SubagentStart', { scope_mode: 'full', required_ids: [start.id ?? 'AS-01'], requirement_ids: [], unchangeable_ids: [], checked_evidence: true, checked_paths: true, ...start.fields }),
        ev('SubagentStop', { result: JSON.stringify({ verdict: 'pass', findings: [], checked, traces: [] }) })];
    };
    const run = async (checked, start = {}) => {
      await mkdir(join(root, '.io/runtime/executions/data'), { recursive: true });
      const [a, b] = events(checked, { id: start.id, fields: { ...start.fields } });
      await writeFile(path, [a, b].map((e) => JSON.stringify(e)).join('\n') + '\n');
      return { review: await tacticalContractReview({ ...args, firstRound: true }), sendBack: await reviewerSendBack({ root, executionId: 'data', start: a, stop: b }) };
    };
    assert.equal((await run([{ id: 'AS-01', result: 'ok', evidence: 'x', paths: ['real.js'] }])).review.ok, true);
    const prose = await run([{ id: 'AS-01', result: 'ok', evidence: 'real.js:3', paths: [] }]);
    assert.equal(prose.review.ok, false, 'prose is not read');
    assert.match(prose.sendBack, /AS-01/);
    assert.equal((await run([{ id: 'AS-01', result: 'ok', evidence: 'x' }])).review.reason, 'INCOMPLETE', 'paths required');
    assert.match((await run([{ id: 'AS-01', result: 'ok', evidence: 'x' }])).sendBack, /rejected/);
    assert.equal((await run([{ id: 'AS-01', result: 'ok', evidence: 'x', paths: ['docs/specs/set/requirements.md'] }])).review.ok, true, 'non-symbol id may cite a design document');
    assert.equal((await run([{ id: 'RealPort', result: 'ok', evidence: 'x', paths: ['docs/specs/set/requirements.md'] }], { id: 'RealPort' })).review.ok, false, 'symbol in source needs a source file');
    assert.equal((await run([{ id: 'RealPort', result: 'ok', evidence: 'x', paths: ['real.js'] }], { id: 'RealPort' })).sendBack, null);
    assert.equal((await run([{ id: 'NewPort', result: 'ok', evidence: 'x', paths: [] }], { id: 'NewPort' })).review.ok, true, 'new symbol needs no path');
    assert.equal((await run([{ id: 'AS-01', result: 'ok', evidence: 'real.js:3' }], { fields: { checked_paths: false } })).review.ok, true, 'legacy prose');
  } finally { await rm(root, { recursive: true, force: true }); }
});
