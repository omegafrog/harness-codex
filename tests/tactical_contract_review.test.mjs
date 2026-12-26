import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm, readFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { assertCurrentTacticalContractReview, recordTacticalContractSnapshot, sectionDigests, tacticalContractDocuments, tacticalContractReview, tacticalContractReviewScope, tacticalContractSnapshot, unchangedDesignRecheck } from '../.harness/src/workflow/tactical-contract-review.mjs';
import { writeExecutionInput } from '../.harness/src/workflow/execution-input.mjs';
import { createHash } from 'node:crypto';

test('review binds the effective data draft and source, and rejects stale or forked reviews', async () => {
  const root = await mkdtemp(join(tmpdir(), 'tactical-review-'));
  try {
    execFileSync('git', ['init', '-q', root]);
    await mkdir(join(root, 'docs/implementation/set'), { recursive: true });
    await mkdir(join(root, '.io/runtime/executions/data/document-drafts/workspace/docs/implementation/set'), { recursive: true });
    await writeFile(join(root, 'docs/implementation/set/data.md'), 'old');
    await writeFile(join(root, '.io/runtime/executions/data/document-drafts/workspace/docs/implementation/set/data.md'), 'new');
    await writeFile(join(root, 'source.js'), 'one');
    const args = { root, planSetId: 'set', executionId: 'data' };
    assert.equal((await tacticalContractReview(args)).ok, false);
    const hash = await tacticalContractSnapshot(args);
    const path = join(root, '.io/runtime/executions/data/subagents.jsonl');
    const event = (name, extra = {}) => ({ event: name, agent_id: 'fresh', session_id: 'session', agent_type: 'tactical_contract_reviewer', contract_snapshot: hash, ...(name === 'SubagentStop' ? { provenance_verified: true } : {}), ...extra });
    const write = (events) => writeFile(path, events.map(JSON.stringify).join('\n') + '\n');
    await write([event('SubagentStart'), event('SubagentStop', { result: JSON.stringify({ verdict: 'pass', findings: [] }) })]);
    assert.equal((await tacticalContractReview(args)).ok, true);
    await write([event('SubagentStart'), event('SubagentStop', { session_id: 'wrong', result: JSON.stringify({ verdict: 'pass', findings: [] }) })]);
    assert.equal((await tacticalContractReview(args)).reason, 'UNVERIFIED', 'stop from another session cannot vouch for this reviewer');
    await writeFile(join(root, 'source.js'), 'two');
    assert.equal((await tacticalContractReview(args)).ok, false, 'source drift invalidates the review');
    await writeFile(join(root, 'source.js'), 'one');
    await write([event('SubagentStart', { forked: true }), event('SubagentStop', { result: JSON.stringify({ verdict: 'pass', findings: [] }) })]);
    assert.equal((await tacticalContractReview(args)).ok, false);
    await write([event('SubagentStart'), event('SubagentStop', { result: JSON.stringify({ verdict: 'revise', findings: [{ owner_stage: 'tactical-data', dependency_gap: 'missing storage contract' }] }) })]);
    assert.equal((await tacticalContractReview(args)).ok, false);
    await write([event('SubagentStart'), event('SubagentStop', { result: JSON.stringify({ verdict: 'pass', findings: [] }) })]);
    assert.equal((await tacticalContractReview({ ...args, draft: false })).ok, false, 'canonical old data does not match reviewed draft');
    await writeFile(join(root, 'docs/implementation/set/data.md'), 'new');
    assert.equal((await tacticalContractReview({ ...args, draft: false })).ok, true);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('implemented source changes do not invalidate a current publication, but reopened designs require fresh review', async () => {
  const root = await mkdtemp(join(tmpdir(), 'tactical-published-review-'));
  try {
    execFileSync('git', ['init', '-q', root]);
    await mkdir(join(root, '.io'), { recursive: true });
    await writeExecutionInput(root, { execution_id: 'data', skill: 'interface', context: { tactical_contract_review_required: true } }, 'set');
    const state = { stages: { 'interface': { execution_id: 'data' }, 'tracker-publish': { status: 'completed', code: 'OK' } } };
    await assertCurrentTacticalContractReview({ root, state, planSetId: 'set' });
    state.stages['tracker-publish'].stale = { owner_stage: 'interface' };
    await assert.rejects(assertCurrentTacticalContractReview({ root, state, planSetId: 'set' }), /Run a fresh independent tactical_contract_reviewer/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('workflow state and the owning session bind the frontend brief to the snapshot', async () => {
  const root = await mkdtemp(join(tmpdir(), 'tactical-ui-review-'));
  try {
    execFileSync('git', ['init', '-q', root]);
    execFileSync('git', ['-C', root, 'config', 'user.email', 'test@example.com']);
    execFileSync('git', ['-C', root, 'config', 'user.name', 'Test']);
    execFileSync('git', ['-C', root, 'commit', '--allow-empty', '-qm', 'base']);
    const session = join(root, '.io');
    await mkdir(join(session, 'runtime/orchestrator'), { recursive: true });
    await mkdir(join(session, 'runtime/executions/ui'), { recursive: true });
    await writeFile(join(session, 'runtime/executions/ui/result.json'), JSON.stringify({ artifacts: [{ base: 'session', kind: 'frontend_design_brief', path: 'runtime/executions/ui/brief.md' }] }));
    const brief = join(session, 'runtime/executions/ui/brief.md');
    await writeFile(brief, 'original');
    await writeFile(join(session, 'runtime/orchestrator/workflow.json'), JSON.stringify({ state: { stages: { 'interface': { result_ref: 'runtime/executions/ui/result.json', result_session_directory: session } } } }));
    await writeFile(join(session, 'runtime/orchestrator/state.json'), JSON.stringify({ stages: {} }));
    const args = { root, planSetId: 'set' };
    const before = await tacticalContractSnapshot(args);
    await writeFile(brief, 'changed');
    assert.notEqual(await tacticalContractSnapshot(args), before, 'workflow.json UI brief takes precedence over stale state.json');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('frontend brief stays in the review snapshot when interface completes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'tactical-ui-handoff-'));
  try {
    execFileSync('git', ['init', '-q', root]);
    const session = join(root, '.io');
    const path = 'runtime/executions/brief/artifacts/design.md';
    await mkdir(join(session, 'runtime/orchestrator'), { recursive: true });
    await mkdir(join(session, 'runtime/executions/brief/artifacts'), { recursive: true });
    await mkdir(join(session, 'runtime/executions/interface'), { recursive: true });
    await writeFile(join(session, path), 'reviewed design');
    const artifact = { base: 'session', path, kind: 'frontend_design_brief' };
    await writeExecutionInput(root, { execution_id: 'interface', skill: 'interface', session_directory: session, input_refs: [artifact], context: { stage_id: 'interface' } }, 'set');
    const statePath = join(session, 'runtime/orchestrator/state.json');
    await writeFile(statePath, JSON.stringify({ stages: { interface: { status: 'running', execution_id: 'interface' } } }));
    const reviewed = await tacticalContractSnapshot({ root, planSetId: 'set', executionId: 'interface' });
    await writeFile(join(session, 'runtime/executions/interface/result.json'), JSON.stringify({ artifacts: [artifact] }));
    await writeFile(statePath, JSON.stringify({ stages: { interface: { status: 'completed', execution_id: 'interface', result_ref: 'runtime/executions/interface/result.json', result_session_directory: session } } }));
    assert.equal(await tacticalContractSnapshot({ root, planSetId: 'set' }), reviewed);
    await writeFile(join(session, path), 'changed design');
    assert.notEqual(await tacticalContractSnapshot({ root, planSetId: 'set' }), reviewed);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('only an unchanged freeze recheck can reuse a prior design approval', async () => {
  const root = await mkdtemp(join(tmpdir(), 'tactical-approval-carry-'));
  try {
    execFileSync('git', ['init', '-q', root]);
    const session = join(root, '.io'), ref = 'runtime/executions/brief/design.md';
    for (const dir of ['runtime/orchestrator', 'runtime/executions/brief', 'runtime/executions/old', 'runtime/executions/new']) await mkdir(join(session, dir), { recursive: true });
    await writeFile(join(session, ref), 'same');
    await writeFile(join(root, 'app.js'), 'source');
    const artifact = { base: 'session', path: ref, kind: 'frontend_design_brief', sha256: createHash('sha256').update('same').digest('hex') };
    for (const id of ['old', 'new']) await writeFile(join(session, `runtime/executions/${id}/result.json`), JSON.stringify({ artifacts: [artifact] }));
    const source = { execution_id: 'new', started_at: '2026-01-02T00:00:00Z', result_ref: 'runtime/executions/new/result.json', attempts: [{ execution_id: 'old', status: 'completed', code: 'OK', finished_at: '2026-01-01T00:00:00Z', result_ref: 'runtime/executions/old/result.json' }] };
    await writeFile(join(session, 'runtime/orchestrator/state.json'), JSON.stringify({ stages: { interface: source } }));
    await writeFile(join(session, 'runtime/executions/new/feedback.json'), JSON.stringify({ feedback: 'The design-freeze check found that the independently reviewed design or source no longer matches. Recheck the current inputs and obtain a fresh independent review before approval.' }));
    const hash = await tacticalContractSnapshot({ root, planSetId: 'set', includeFrontendBrief: false });
    const common = { agent_type: 'tactical_contract_reviewer', agent_id: 'reviewer', session_id: 'session', contract_snapshot: hash };
    await writeFile(join(session, 'runtime/executions/old/subagents.jsonl'), [JSON.stringify({ ...common, event: 'SubagentStart' }), JSON.stringify({ ...common, event: 'SubagentStop', provenance_verified: true, result: JSON.stringify({ verdict: 'pass', findings: [] }) })].join('\n'));
    const check = () => unchangedDesignRecheck({ root, planSetId: 'set', source });
    assert.deepEqual(await check(), { since: source.attempts[0].finished_at, until: source.started_at });
    await writeFile(join(root, 'app.js'), 'changed');
    assert.equal(await check(), null);
    await writeFile(join(root, 'app.js'), 'source');
    await writeFile(join(session, ref), 'changed');
    assert.equal(await check(), null);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('source snapshots include submodule commits and uncommitted source changes', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tactical-submodule-'));
  const root = join(dir, 'root'), child = join(dir, 'child');
  const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { stdio: 'pipe' });
  try {
    execFileSync('git', ['init', '-q', child]);
    git(child, 'config', 'user.email', 'test@example.com'); git(child, 'config', 'user.name', 'Test');
    await writeFile(join(child, 'child.js'), 'one');
    git(child, 'add', '.'); git(child, 'commit', '-qm', 'initial');
    execFileSync('git', ['init', '-q', root]);
    git(root, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', child, 'sub');
    const args = { root, planSetId: 'set' };
    const original = await tacticalContractSnapshot(args);
    await writeFile(join(root, 'sub/child.js'), 'two');
    const dirty = await tacticalContractSnapshot(args);
    assert.notEqual(dirty, original);
    await writeFile(join(root, 'sub/untracked.js'), 'three');
    assert.notEqual(await tacticalContractSnapshot(args), dirty);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('review scope is incremental only when a previous record exists and the change is small', async () => {
  const root = await mkdtemp(join(tmpdir(), 'tactical-scope-'));
  try {
    execFileSync('git', ['init', '-q', root]);
    await mkdir(join(root, 'docs/specs/set'), { recursive: true });
    await mkdir(join(root, 'docs/implementation/set'), { recursive: true });
    const bcs = (n) => ['# D', ...['A', 'B', 'C', 'D', 'E'].map((b) => `## BC ${b}\nbody ${b} ${n[b] || ''}`)].join('\n');
    const put = async (design, extra = {}) => {
      await writeFile(join(root, 'docs/specs/set/requirements.md'), extra.req || 'req');
      await writeFile(join(root, 'docs/specs/set/tactical-design.md'), design);
      await writeFile(join(root, 'docs/implementation/set/technology.md'), extra.tech || '## T1\nx\n## T2\ny');
      await writeFile(join(root, 'docs/implementation/set/data.md'), '## D1\nz');
    };
    const args = { root, planSetId: 'set', executionId: 'data' };
    assert.deepEqual(sectionDigests('## a\n```\n## no\n```\n## b'), sectionDigests('## a\n```\n## no\n```\n## b'));
    const one = sectionDigests(bcs({})), two = sectionDigests(bcs({ B: 'changed' }));
    assert.deepEqual(Object.keys(one).filter((k) => one[k] !== two[k]), ['BC B']);
    await put(bcs({}));
    assert.equal((await tacticalContractReviewScope(args)).mode, 'full', 'no previous record');
    const hash = await recordTacticalContractSnapshot(args);
    const path = join(root, '.io/runtime/executions/data/subagents.jsonl');
    const ev = (name, extra = {}) => ({ event: name, agent_id: 'f', session_id: 's', agent_type: 'tactical_contract_reviewer', contract_snapshot: hash, ...(name === 'SubagentStop' ? { provenance_verified: true } : {}), ...extra });
    const review = async (result) => { await mkdir(join(root, '.io/runtime/executions/data'), { recursive: true }); await writeFile(path, [ev('SubagentStart'), ev('SubagentStop', { result: JSON.stringify(result) })].map(JSON.stringify).join('\n') + '\n'); return tacticalContractReview(args); };
    assert.equal((await review({ verdict: 'revise', findings: [{ owner_stage: 'tactical-data', dependency_gap: 'gap one' }] })).reason, 'REVISE');
    assert.deepEqual(await tacticalContractReviewScope(args), { mode: 'incremental', changed_sections: [], previous_findings: [{ owner_stage: 'tactical-data', gap: 'gap one' }], previous_review_at: (await tacticalContractReviewScope(args)).previous_review_at });
    await put(bcs({ B: 'x' }));
    const inc = await tacticalContractReviewScope(args);
    assert.equal(inc.mode, 'incremental');
    assert.deepEqual(inc.changed_sections, ['tactical-design.md: BC B']);
    assert.equal(inc.previous_findings.length, 1);
    await put(bcs({ B: 'x' }), { req: 'req2' });
    assert.equal((await tacticalContractReviewScope(args)).mode, 'full', 'requirements changed');
    const { recordRequirementIds } = await import('../.harness/src/workflow/requirements-id-diff.mjs');
    await recordRequirementIds({ root, planSetId: 'set', text: 'req' });
    await recordRequirementIds({ root, planSetId: 'set', text: '- AC-9: new' });
    await put(bcs({ B: 'x' }), { req: '- AC-9: new' });
    const byIds = await tacticalContractReviewScope(args);
    assert.equal(byIds.mode, 'incremental', 'only requirements.md changed and an id diff exists');
    assert.deepEqual(byIds.changed_requirement_ids, ['AC-9']);
    assert.deepEqual(byIds.changed_sections, ['tactical-design.md: BC B']);
    await recordRequirementIds({ root, planSetId: 'set', text: '- AC-9: new\n- AC-10: newer' });
    await put(bcs({ B: 'x' }), { req: '- AC-9: new\n- AC-10: newer' });
    assert.equal((await tacticalContractReviewScope(args)).mode, 'full', 'two requirements changes since the review: the diff covers only the last');
    await put(bcs({ B: 'x' }), { req: '- AC-9: new', tech: '## T1\nx\n## T2\nchanged' });
    assert.equal((await tacticalContractReviewScope(args)).mode, 'full', 'technology changed with requirements');
    await put(bcs({ B: 'x' }), { tech: '## T1\nx\n## T2\nchanged' });
    assert.equal((await tacticalContractReviewScope(args)).mode, 'full', 'technology changed');
    await put(bcs({ A: '1', B: '1', C: '1', D: '1', E: '1' }));
    assert.equal((await tacticalContractReviewScope(args)).mode, 'full', 'majority changed');
    await put(bcs({}));
    const { sessionOutputPath } = await import('../.harness/src/workflow/session-output.mjs');
    await writeFile(sessionOutputPath(root, 'runtime/tactical-contract-review/set.json'), '{broken');
    assert.equal((await tacticalContractReviewScope(args)).mode, 'full', 'unreadable record');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('coverage ledger: required ids, unchanged rules, old shape, and the SubagentStart assignment', async () => {
  const { spawnSync } = await import('node:child_process');
  const { readFile } = await import('node:fs/promises');
  const { sessionOutputPath } = await import('../.harness/src/workflow/session-output.mjs');
  const root = await mkdtemp(join(tmpdir(), 'tactical-ledger-'));
  try {
    execFileSync('git', ['init', '-q', root]);
    await mkdir(join(root, 'docs/specs/set'), { recursive: true });
    await mkdir(join(root, 'docs/implementation/set'), { recursive: true });
    const design = (b) => ['# D', '<!-- tactical-design: context-components-v1 -->',
      ...['alpha', 'beta'].map((c) => `## BC ${c}\n\n| AS | 메서드 | 업무 | 호출 순서 | 트랜잭션 경계 | 사용 인터페이스 |\n| --- | --- | --- | --- | --- | --- |\n| AS-${c === 'alpha' ? '01' : '02'} | m | w | s | t | - |\n\n| 인터페이스 | 시그니처 | 소유 위치 | 사용 메서드 | 실패 계약 |\n| --- | --- | --- | --- | --- |\n| ${c}Port | sig | loc | m | f | ${c === b ? 'x' : ''}`)].join('\n');
    await writeFile(join(root, 'docs/specs/set/requirements.md'), 'req');
    await writeFile(join(root, 'docs/specs/set/tactical-design.md'), design(''));
    await writeFile(join(root, 'docs/implementation/set/technology.md'), '## T\nx');
    const checklistPath = '.harness/internal-skills/tactical-contract-review/references/checklist.md';
    await mkdir(join(root, checklistPath, '..'), { recursive: true });
    await writeFile(join(root, checklistPath), await readFile(new URL(`../${checklistPath}`, import.meta.url), 'utf8'));
    const args = { root, planSetId: 'set', executionId: 'data' };
    const { tacticalReviewAssignment } = await import('../.harness/src/workflow/tactical-contract-review.mjs');
    const assignment = await tacticalReviewAssignment(args);
    assert.equal(assignment.checklist, (await import('../.harness/src/workflow/stage-references.mjs')).checklistBlock(root, 'interface').join('\n'));
    assert.match(assignment.checklist, /- C-TRACE: /);
    assert.deepEqual(assignment.required_ids, ['AS-01', 'alphaPort', 'AS-02', 'betaPort']);
    await writeExecutionInput(root, { execution_id: 'data', skill: 'interface', context: { plan_set_id: 'set', tactical_contract_review_required: true, tactical_contract_review_ledger: true } }, 'set');
    const hash = await tacticalContractSnapshot(args);
    const path = join(root, '.io/runtime/executions/data/subagents.jsonl');
    const run = async (result, start = {}) => {
      const ev = (name, extra = {}) => ({ event: name, agent_id: 'f', session_id: 's', agent_type: 'tactical_contract_reviewer', contract_snapshot: hash, ...(name === 'SubagentStop' ? { provenance_verified: true } : {}), ...extra });
      await mkdir(join(root, '.io/runtime/executions/data'), { recursive: true });
      await writeFile(path, [ev('SubagentStart', { scope_mode: 'full', required_ids: assignment.required_ids, requirement_ids: assignment.requirement_ids, unchangeable_ids: [], ...start }), ev('SubagentStop', { result: JSON.stringify(result) })].map(JSON.stringify).join('\n') + '\n');
      return tacticalContractReview(args);
    };
    const all = (result = 'ok') => assignment.required_ids.map((id) => ({ id, result }));
    assert.equal((await run({ verdict: 'pass', findings: [], checked: all(), traces: [] })).ok, true);
    assert.equal((await run({ verdict: 'pass', findings: [], checked: all() }, { scope_mode: 'full', required_ids: assignment.required_ids, requirement_ids: undefined, unchangeable_ids: [] })).ok, true, 'a pre-trace ledger execution keeps its original shape and gate');
    const missing = await run({ verdict: 'pass', findings: [], checked: all().slice(1), traces: [] });
    assert.equal(missing.reason, 'INCOMPLETE');
    assert.match(missing.message, /AS-01/);
    const gap = all(); gap[0].result = 'gap';
    assert.equal((await run({ verdict: 'pass', findings: [], checked: gap, traces: [] })).reason, 'INCOMPLETE');
    assert.equal((await run({ verdict: 'revise', findings: [{ owner_stage: 'tactical-data', dependency_gap: 'g' }], checked: all(), traces: [] })).reason, 'INCOMPLETE');
    assert.equal((await run({ verdict: 'pass', findings: [], checked: all('unchanged'), traces: [] })).reason, 'INCOMPLETE', 'unchanged in full mode');
    assert.equal((await run({ verdict: 'pass', findings: [], checked: all() })).reason, 'INVALID', 'ledger requires checked and traces keys');
    const inc = { scope_mode: 'incremental', unchangeable_ids: ['AS-02', 'betaPort'] };
    const mixed = all(); mixed[2].result = 'unchanged'; mixed[3].result = 'unchanged';
    assert.equal((await run({ verdict: 'pass', findings: [], checked: mixed, traces: [] }, inc)).ok, true);
    const bad = all(); bad[0].result = 'unchanged';
    assert.match((await run({ verdict: 'pass', findings: [], checked: bad, traces: [] }, inc)).message, /AS-01: result 'unchanged' is allowed only for ids of unchanged sections in an incremental review/);
    const wrongKeys = all(); wrongKeys[0] = { ...wrongKeys[0], note: 'x' };
    const keyMessage = (await run({ verdict: 'pass', findings: [], checked: wrongKeys, traces: [] }, { checked_paths: true })).message;
    assert.match(keyMessage, /AS-01: missing keys evidence, paths; extra keys note; entries need exactly \{evidence, id, paths, result\}/);
    assert.doesNotMatch(keyMessage, /unchanged/);
    const badPaths = all().map((e) => ({ ...e, evidence: 'e', paths: 'a.md' }));
    assert.match((await run({ verdict: 'pass', findings: [], checked: badPaths, traces: [] }, { checked_paths: true })).message, /AS-01: paths must be an array of strings/);
    assert.equal((await run({ verdict: 'pass', findings: [], checked: bad, traces: [] }, inc)).reason, 'INCOMPLETE');
    const verification = { category: 'needs_verification', owner_stage: 'application-service', summary: 'Required persistence path cannot be confirmed', evidence: 'data.md § persistence; source symbol not found', rationale: 'This is required behavior and unknown evidence cannot establish it.' };
    const blocking = all(); blocking[0].result = 'gap';
    assert.equal((await run({ verdict: 'revise', findings: [verification], checked: blocking, traces: [] })).reason, 'REVISE', 'needs-verification remains a hard gate');
    const { tacticalContractFindings } = await import('../.harness/src/workflow/tactical-contract-review.mjs');
    assert.equal((await tacticalContractFindings({ root, executionId: 'data' }))[0].dependency_gap, verification.summary, 'repair receives a normalized unresolved item');
    assert.equal((await run({ verdict: 'pass', findings: [verification], checked: all(), traces: [] })).reason, 'INVALID', 'unknown required behavior can never pass');
    const advisory = { category: 'nonblocking', owner_stage: 'application-service', summary: 'Consider documenting the retry rationale', evidence: 'tactical-design.md § AS-01', rationale: 'No approved requirement depends on this explanation, and runtime behavior is complete.' };
    const passedWithAdvisory = await run({ verdict: 'pass', findings: [advisory], checked: all(), traces: [] });
    assert.equal(passedWithAdvisory.ok, true, 'nonblocking follow-ups do not weaken the gate');
    assert.deepEqual(passedWithAdvisory.findings, [advisory], 'successful review still returns its advisory');
    const stored = await tacticalContractReviewScope(args);
    assert.equal(stored.previous_findings[0].category, 'nonblocking', 'review scope preserves classification');
    assert.deepEqual(await tacticalContractFindings({ root, executionId: 'data' }), [], 'a nonblocking follow-up never triggers stage repair');
    // Executions prepared before the ledger keep the old shape.
    await rm(join(root, '.io/set/interface/data/input.json'), { force: true });
    await writeExecutionInput(root, { execution_id: 'data', skill: 'interface', context: { plan_set_id: 'set', tactical_contract_review_required: true } }, 'set');
    assert.equal((await run({ verdict: 'pass', findings: [] })).ok, true);
    assert.equal((await run({ verdict: 'pass', findings: [], checked: all() })).reason, 'INVALID');
    // The hook injects the assignment at SubagentStart.
    await rm(join(root, '.io/set/interface/data/input.json'), { force: true });
    await writeExecutionInput(root, { execution_id: 'data', skill: 'interface', context: { plan_set_id: 'set', tactical_contract_review_required: true, tactical_contract_review_ledger: true } }, 'set');
    await rm(path, { force: true });
    await mkdir(join(root, '.io/runtime/executions/data'), { recursive: true });
    const out = spawnSync('node', [join(process.cwd(), '.harness/scripts/harness-agent-event.mjs')], { cwd: root, encoding: 'utf8', input: JSON.stringify({ hook_event_name: 'SubagentStart', session_id: 's', agent_id: 'a1', agent_type: 'tactical_contract_reviewer', cwd: root }), env: { ...process.env, HARNESS_SESSION_DIR: join(root, '.io'), HARNESS_STAGE_EXECUTION_ID: 'data' } });
    assert.equal(out.status, 0, out.stderr);
    const context = JSON.parse(out.stdout).hookSpecificOutput;
    assert.equal(context.hookEventName, 'SubagentStart');
    assert.match(context.additionalContext, /tactical-review-assignment\.json/);
    assert.match(context.additionalContext, /AS-02/);
    const file = JSON.parse(await readFile(join(root, '.io/runtime/executions/data/tactical-review-assignment.json'), 'utf8'));
    assert.deepEqual(file.required_ids, assignment.required_ids);
    const started = JSON.parse((await readFile(path, 'utf8')).trim());
    assert.match(started.scope_mode, /^(full|incremental)$/);
    assert.deepEqual(started.required_ids, assignment.required_ids);
    void sessionOutputPath;
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('reviewer assignments list only existing documents while the snapshot keeps hashing absent ones', async () => {
  const { tacticalContractReviewDocuments, tacticalReviewAssignment } = await import('../.harness/src/workflow/tactical-contract-review.mjs');
  const root = await mkdtemp(join(tmpdir(), 'tactical-review-documents-'));
  try {
    execFileSync('git', ['init', '-q', root]);
    await mkdir(join(root, 'docs/specs/set'), { recursive: true });
    await writeFile(join(root, 'docs/specs/set/requirements.md'), 'req');
    const args = { root, planSetId: 'set', executionId: 'docs' };
    const listed = async () => Object.keys((await tacticalReviewAssignment(args)).documents);
    // The digest of the full list with absent documents recorded as null, as before this filtering: existing reviews stay current.
    const full = Object.fromEntries(tacticalContractDocuments('set').map((path) => [path, path.endsWith('/requirements.md') ? createHash('sha256').update('req').digest('hex') : null]));
    const before = await tacticalContractSnapshot(args);
    assert.equal(before, createHash('sha256').update(JSON.stringify(full)).digest('hex'));
    assert.deepEqual(await listed(), ['docs/specs/set/requirements.md']);
    assert.deepEqual(Object.keys(await tacticalContractReviewDocuments({ ...args, mode: 'design' })), ['docs/specs/set/requirements.md']);
    assert.equal(await tacticalContractSnapshot(args), before);

    await writeFile(join(root, 'docs/specs/set/domain-model.md'), 'legacy');
    assert.deepEqual(await listed(), ['docs/specs/set/requirements.md', 'docs/specs/set/domain-model.md'], 'a legacy-only plan set keeps its document');
    assert.notEqual(await tacticalContractSnapshot(args), before, 'a newly created legacy file changes the snapshot');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('design mode: assignments carry same-execution findings, use the trace ledger, and keep design history separate from interface scope', async () => {
  const { sessionOutputPath } = await import('../.harness/src/workflow/session-output.mjs');
  const { tacticalReviewAssignment } = await import('../.harness/src/workflow/tactical-contract-review.mjs');
  const { existsSync } = await import('node:fs');
  const root = await mkdtemp(join(tmpdir(), 'tactical-design-review-'));
  try {
    execFileSync('git', ['init', '-q', root]);
    await mkdir(join(root, 'docs/specs/set'), { recursive: true });
    await mkdir(join(root, 'docs/implementation/set'), { recursive: true });
    const design = '# D\n<!-- tactical-design: context-components-v1 -->\n## BC alpha\n\n| AS | 메서드 | 업무 | 호출 순서 | 트랜잭션 경계 | 사용 인터페이스 |\n| --- | --- | --- | --- | --- | --- |\n| AS-01 | m | w | s | t | - |\n';
    await writeFile(join(root, 'docs/specs/set/requirements.md'), 'req');
    await writeFile(join(root, 'docs/specs/set/tactical-design.md'), design);
    await writeFile(join(root, 'docs/specs/set/domain-model.md'), 'dm');
    await writeFile(join(root, 'docs/implementation/set/technology.md'), '## T\nx');
    await writeFile(join(root, 'docs/implementation/set/data.md'), '## D\nz');
    const args = { root, planSetId: 'set', executionId: 'dsg', mode: 'design' };
    const assignment = await tacticalReviewAssignment(args);
    const listed = Object.keys(assignment.documents);
    assert.ok(listed.length >= 2);
    for (const path of listed) assert.match(path, /\/(requirements|tactical-design|domain-model)\.md$|CONTEXT/, path);
    assert.ok(!listed.some((path) => /docs\/implementation\/|\/(technology|api|data|ui)\.md$/.test(path)), JSON.stringify(listed));
    assert.equal(assignment.scope.mode, 'design');
    await writeExecutionInput(root, { execution_id: 'dsg', skill: 'tactical-design', context: { plan_set_id: 'set', tactical_design_review_required: true, tactical_contract_review_ledger: true } }, 'set');
    const hash = await tacticalContractSnapshot(args);
    const path = join(root, '.io/runtime/executions/dsg/subagents.jsonl');
    const run = async (result, agentId = 'f') => {
      const ev = (name, extra = {}) => ({ event: name, agent_id: agentId, session_id: 's', agent_type: 'tactical_contract_reviewer', contract_snapshot: hash, ...(name === 'SubagentStop' ? { provenance_verified: true } : {}), ...extra });
      await mkdir(join(root, '.io/runtime/executions/dsg'), { recursive: true });
      await writeFile(path, [ev('SubagentStart', { scope_mode: 'design', required_ids: assignment.required_ids, requirement_ids: assignment.requirement_ids, unchangeable_ids: [] }), ev('SubagentStop', { result: JSON.stringify(result) })].map(JSON.stringify).join('\n') + '\n');
      return tacticalContractReview({ root, planSetId: 'set', executionId: 'dsg' });
    };
    const all = (result = 'ok') => assignment.required_ids.map((id) => ({ id, result }));
    assert.equal((await run({ verdict: 'revise', findings: [{ owner_stage: 'tactical-data', dependency_gap: 'g' }], checked: all(), traces: [] })).reason, 'INVALID', 'a later stage cannot own a design finding');
    assert.equal((await run({ verdict: 'pass', findings: [], checked: all('unchanged'), traces: [] })).reason, 'INCOMPLETE');
    assert.equal((await run({ verdict: 'revise', findings: [{ owner_stage: 'requirements', dependency_gap: 'g' }], checked: all().map((c, i) => (i === 0 ? { ...c, result: 'gap' } : c)), traces: [] })).reason, 'REVISE');
    const next = await tacticalReviewAssignment(args);
    assert.equal(next.scope.previous_findings.length, 1);
    assert.deepEqual(next.required_ids.filter((id) => /^P\d+$/.test(id)), ['P1']);
    assert.ok(next.scope.recurring_findings.length === 0, 'the first observation is new, not automatically recurring');
    assert.match((await import('../.harness/src/workflow/tactical-contract-review.mjs')).tacticalReviewAssignmentText(next, 'assignment.json'), /investigate the premise/);
    // Re-reading the same stop is idempotent; only a distinct fresh reviewer can create recurrence evidence.
    const sameStop = await run({ verdict: 'revise', findings: [{ owner_stage: 'requirements', dependency_gap: 'g' }], checked: all().map((c, i) => (i === 0 ? { ...c, result: 'gap' } : c)), traces: [] });
    assert.equal(sameStop.reason, 'REVISE');
    const secondReview = await run({ verdict: 'revise', findings: [{ owner_stage: 'requirements', dependency_gap: 'g' }], checked: all().map((c, i) => (i === 0 ? { ...c, result: 'gap' } : c)), traces: [] }, 'fresh-reviewer');
    assert.equal(secondReview.reason, 'REVISE');
    const repeated = await tacticalReviewAssignment(args);
    assert.equal(repeated.scope.recurring_findings.length, 1);
    await writeFile(join(root, 'docs/specs/set/domain-model.md'), 'domain model changed');
    const changed = await tacticalReviewAssignment(args);
    assert.equal(changed.scope.review_mode, 'full', 'content or source snapshot changes require a full pass');
    assert.equal(changed.scope.previous_findings.length, 1, 'full pass still carries earlier findings');
    assert.equal(existsSync(sessionOutputPath(root, 'runtime/tactical-contract-review/set.json', { create: false })), false, 'design history does not overwrite the interface incremental record');
    // A new execution of the same plan set continues from the latest earlier design record.
    await writeExecutionInput(root, { execution_id: 'dsg2', skill: 'tactical-design', context: { plan_set_id: 'set', tactical_design_review_required: true, tactical_contract_review_ledger: true } }, 'set');
    assert.equal((await tacticalReviewAssignment({ ...args, executionId: 'dsg2' })).scope.previous_findings.length, 1);
    const { recordTacticalDesignReview } = await import('../.harness/src/workflow/tactical-contract-review.mjs');
    await recordTacticalDesignReview({ root, planSetId: 'set', executionId: 'dsg2', contractSnapshot: 'dsg2-snapshot', reviewId: 'dsg2-review', verdict: 'revise', findings: [{ category: 'needs_verification', owner_stage: 'requirements', summary: 'Unknown rule owner', evidence: 'requirements.md § BIZ-01', rationale: 'Owner is required to continue.' }], at: new Date().toISOString() });
    assert.equal((await tacticalReviewAssignment(args)).scope.previous_findings[0].gap, 'g', 'parallel execution history is kept separately');
    assert.equal((await tacticalReviewAssignment({ ...args, executionId: 'dsg2' })).scope.previous_findings[0].category, 'needs_verification');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('STALE and UNVERIFIED rejections name changed paths as drafts, source and other stage documents', async () => {
  const root = await mkdtemp(join(tmpdir(), 'tactical-paths-'));
  try {
    execFileSync('git', ['init', '-q', root]);
    const data = 'docs/implementation/set/data.md';
    const draft = join(root, '.io/runtime/executions/data/document-drafts/workspace', data);
    await mkdir(join(root, 'docs/implementation/set'), { recursive: true });
    await mkdir(join(draft, '..'), { recursive: true });
    await writeFile(join(root, 'docs/implementation/set/api.md'), 'api');
    await writeFile(draft, 'draft');
    await writeFile(join(root, 'source.js'), 'one');
    const args = { root, planSetId: 'set', executionId: 'data' };
    const before = await recordTacticalContractSnapshot(args);
    assert.equal(before, await tacticalContractSnapshot(args), 'recording does not change the digest');
    const event = (name, hash, extra = {}) => ({ event: name, agent_id: 'f', session_id: 's', agent_type: 'tactical_contract_reviewer', contract_snapshot: hash, ...(name === 'SubagentStop' ? { provenance_verified: true, result: JSON.stringify({ verdict: 'pass', findings: [] }) } : {}), ...extra });
    const write = (...events) => writeFile(join(root, '.io/runtime/executions/data/subagents.jsonl'), events.map(JSON.stringify).join('\n') + '\n');
    await write(event('SubagentStart', before), event('SubagentStop', before));
    assert.equal((await tacticalContractReview(args)).ok, true);

    await writeFile(draft, 'draft changed');
    await writeFile(join(root, 'docs/implementation/set/api.md'), 'api changed');
    await writeFile(join(root, 'generated.log'), 'untracked');
    const expected = /Changed paths - this execution's drafts: docs\/implementation\/set\/data\.md; source: generated\.log; other stage documents: docs\/implementation\/set\/api\.md\./;
    const stale = await tacticalContractReview(args);
    assert.equal(stale.reason, 'STALE');
    assert.match(stale.message, expected);

    const after = await recordTacticalContractSnapshot(args);
    await write(event('SubagentStart', before), event('SubagentStop', after));
    const during = await tacticalContractReview(args);
    assert.equal(during.reason, 'UNVERIFIED');
    assert.match(during.message, expected);

    await write(event('SubagentStart', after), event('SubagentStop', after, { session_id: 'other' }));
    assert.match((await tacticalContractReview(args)).message, /No changed path was detected/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('after publication only the credited ticket commits may change source under a reopened design', async () => {
  const root = await mkdtemp(join(tmpdir(), 'tactical-ticket-commit-'));
  const git = (...args) => execFileSync('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' }).trim();
  const put = async (path, value) => { await mkdir(join(root, path, '..'), { recursive: true }); await writeFile(join(root, path), value); };
  try {
    git('init', '-q');
    await put('.gitignore', '.io/\n');
    await put('source.js', 'one');
    git('add', '.'); git('commit', '-qm', 'base');
    await writeExecutionInput(root, { execution_id: 'data', skill: 'interface', context: { tactical_contract_review_required: true } }, 'set');
    const args = { root, planSetId: 'set', executionId: 'data' };
    const hash = await recordTacticalContractSnapshot(args);
    const event = (name, extra = {}) => JSON.stringify({ event: name, agent_id: 'fresh', session_id: 'session', agent_type: 'tactical_contract_reviewer', contract_snapshot: hash, ...extra });
    await put('.io/runtime/executions/data/subagents.jsonl', `${event('SubagentStart')}\n${event('SubagentStop', { provenance_verified: true, result: JSON.stringify({ verdict: 'pass', findings: [] }) })}\n`);
    await put('source.js', 'two'); await put('added.js', 'new');
    git('add', '.'); git('commit', '-qm', 'ticket');
    const sha = git('rev-parse', 'HEAD');
    await writeExecutionInput(root, { execution_id: 'code', skill: 'tactical-code', context: { plan_set_id: 'set', plan_id: 'ticket' } }, 'set');
    await put('.io/runtime/executions/code/result.json', JSON.stringify({ commit_sha: sha }));
    const state = { stages: { interface: { execution_id: 'data' }, 'tactical-code': { execution_id: 'code', status: 'completed', code: 'OK', result_ref: 'runtime/executions/code/result.json' } } };
    const check = () => assertCurrentTacticalContractReview({ root, state, planSetId: 'set' });
    await check();
    await assert.rejects(assertCurrentTacticalContractReview({ root, state: { stages: { interface: { execution_id: 'data' } } }, planSetId: 'set' }), /design or source changed/, 'an uncredited commit is drift');
    await put('source.js', 'edited by hand');
    await assert.rejects(check(), /design or source changed/, 'uncommitted source on top of a ticket commit is drift');
    git('commit', '-qam', 'manual');
    await assert.rejects(check(), /design or source changed/, 'a manual commit is drift');
    git('reset', '-q', '--hard', sha);
    await check();
    await put('docs/implementation/set/data.md', 'revised');
    await assert.rejects(check(), /design or source changed/, 'a design change still needs a fresh review');
  } finally { await rm(root, { recursive: true, force: true }); }
});

for (const mode of ['design', 'interface']) {
  test(`${mode} mode: a stopped revise review makes the next one incremental without a finish`, async () => {
    const { spawnSync } = await import('node:child_process');
    const { tacticalReviewAssignment, tacticalReviewAssignmentText } = await import('../.harness/src/workflow/tactical-contract-review.mjs');
    const root = await mkdtemp(join(tmpdir(), 'tactical-incremental-'));
    try {
      execFileSync('git', ['init', '-q', root]);
      for (const dir of ['docs/specs/set', 'docs/implementation/set', 'src']) await mkdir(join(root, dir), { recursive: true });
      const requirements = '# R\nBIZ-01 a\nBIZ-02 b\nBIZ-03 c\n';
      const design = (a = '') => '# D\n<!-- tactical-design: context-components-v1 -->\n' + ['alpha', 'beta', 'gamma'].map((bc, i) => `## BC ${bc}\n\nBIZ-0${i + 1} ${i === 0 ? a : ''}\n\n| AS | 메서드 | 업무 | 호출 순서 | 트랜잭션 경계 | 사용 인터페이스 |\n| --- | --- | --- | --- | --- | --- |\n| AS-0${i + 1} | m | w | s | t | - |\n`).join('\n');
      const put = (path, text) => writeFile(join(root, path), text);
      await put('docs/specs/set/requirements.md', requirements);
      await put('docs/specs/set/tactical-design.md', design());
      await put('docs/implementation/set/technology.md', '## T\nx');
      await put('src/a.mjs', 'export const a = 1;\n');
      const isDesign = mode === 'design', executionId = 'e1';
      await writeExecutionInput(root, { execution_id: executionId, skill: isDesign ? 'tactical-design' : 'interface', context: { plan_set_id: 'set', [isDesign ? 'tactical_design_review_required' : 'tactical_contract_review_required']: true, tactical_contract_review_ledger: true, provider: 'claude-code' } }, 'set');
      await mkdir(join(root, '.io/runtime/executions/e1'), { recursive: true });
      const hook = (hook_event_name, agent_id, last_assistant_message) => {
        const out = spawnSync('node', [join(process.cwd(), '.harness/scripts/harness-agent-event.mjs')], { cwd: root, encoding: 'utf8', input: JSON.stringify({ hook_event_name, session_id: 's', agent_id, agent_type: 'tactical_contract_reviewer', cwd: root, last_assistant_message }), env: { ...process.env, HARNESS_SESSION_DIR: join(root, '.io'), HARNESS_STAGE_EXECUTION_ID: executionId } });
        assert.equal(out.status, 0, out.stderr);
      };
      const args = { root, planSetId: 'set', executionId, mode };
      const answer = (assignment, verdict, result) => JSON.stringify({ verdict, findings: verdict === 'revise' ? [{ owner_stage: 'requirements', dependency_gap: 'g BIZ-02' }] : [], checked: assignment.required_ids.map((id) => ({ id, result: result(id), paths: ["src/a.mjs"], evidence: 'src/a.mjs:1', ...(/^AS-/.test(id) && result(id) !== 'unchanged' ? { flow: [{ value: 'v', from: 'input' }], state: [], failures: [] } : {}) })), traces: assignment.requirement_ids.map((requirement_id) => ({ requirement_id, path: 'p', evidence: 'e' })) });
      const first = await tacticalReviewAssignment(args);
      assert.equal(first.requirement_ids.length, 3);
      hook('SubagentStart', 'a1');
      hook('SubagentStop', 'a1', answer(first, 'revise', (id) => (id === first.required_ids[0] ? 'gap' : 'ok')));
      await put('docs/specs/set/tactical-design.md', design('changed'));
      const next = await tacticalReviewAssignment(args);
      assert.deepEqual(next.scope.changed_sections, ['tactical-design.md: BC alpha']);
      assert.deepEqual(next.requirement_ids, ['BIZ-01', 'BIZ-02']);
      assert.match(tacticalReviewAssignmentText(next, 'a.json'), /incremental/i);
      assert.ok(!next.unchangeable_ids.some((id) => id === 'AS-01' || /^P\d+$/.test(id)), 'changed ids and previous findings stay checked');
      hook('SubagentStart', 'a2');
      const unchanged = (id) => (next.unchangeable_ids.includes(id) ? 'unchanged' : 'ok');
      assert.ok(next.required_ids.some((id) => unchanged(id) === 'unchanged'), JSON.stringify(next.required_ids));
      hook('SubagentStop', 'a2', answer(next, 'pass', unchanged));
      const gate = await tacticalContractReview({ root, planSetId: 'set', executionId });
      assert.equal(gate.ok, true, JSON.stringify(gate));
      await put('src/a.mjs', 'export const a = 2;\n');
      assert.equal((await tacticalReviewAssignment(args)).requirement_ids.length, 3, 'source change requires a full review');
      await put('src/a.mjs', 'export const a = 1;\n');
      await put('docs/specs/set/requirements.md', `${requirements}more\n`);
      assert.equal((await tacticalReviewAssignment(args)).requirement_ids.length, 3, 'requirements change requires a full review');
    } finally { await rm(root, { recursive: true, force: true }); }
  });
}

test('assignment carries bounded code_research hints and the GUIDE requires searching before needs_verification', async () => {
  const { tacticalReviewAssignment, tacticalReviewAssignmentText } = await import('../.harness/src/workflow/tactical-contract-review.mjs');
  const root = await mkdtemp(join(tmpdir(), 'tactical-review-research-'));
  try {
    execFileSync('git', ['init', '-q', root]);
    await mkdir(join(root, 'docs/specs/set'), { recursive: true });
    await writeFile(join(root, 'docs/specs/set/requirements.md'), 'BIZ-01');
    const args = { root, planSetId: 'set', executionId: 'rs' };
    assert.equal((await tacticalReviewAssignment(args)).code_research, undefined, 'omitted without a log');
    const dir = join(root, '.io/runtime/executions/rs');
    await mkdir(dir, { recursive: true });
    const stop = (agent_type, result) => JSON.stringify({ event: 'SubagentStop', agent_type, agent_id: 'a', result });
    await writeFile(join(dir, 'subagents.jsonl'), ['not json', stop('code_researcher', 'OLD uses RuleKnowledgeController'), stop('tactical_contract_reviewer', 'x'), stop('code_researcher', 'NEW ' + 'z'.repeat(20000)), stop('code_researcher', 'THIRD ' + 'y'.repeat(5000)), stop('code_researcher', 'FOURTH ' + 'w'.repeat(5000)), stop('code_researcher', 'FIFTH ' + 'v'.repeat(5000))].join('\n') + '\n');
    const a = await tacticalReviewAssignment(args);
    assert.ok(a.code_research[0].startsWith('FIFTH'), 'newest first');
    assert.ok(a.code_research.join('').length < 12500, 'total cap');
    assert.ok(!a.code_research.some((r) => r.startsWith('tactical')), 'only code_researcher');
    const text = tacticalReviewAssignmentText(a, 'p');
    assert.match(text, /code_research[^\n]*UNVERIFIED[\s\S]*FIFTH/);
    const inc = { ...a, scope: { ...a.scope, mode: 'incremental' } };
    assert.match(tacticalReviewAssignmentText(inc, 'p'), /FIFTH/);
    assert.doesNotMatch(tacticalReviewAssignmentText({ ...a, code_research: undefined }, 'p'), /code_research \(/);
    await rm(join(dir, 'subagents.jsonl')); await mkdir(join(dir, 'subagents.jsonl'));
    assert.equal((await tacticalReviewAssignment(args)).code_research, undefined, 'unreadable log does not break');
  } finally { await rm(root, { recursive: true, force: true }); }
  const guide = await readFile(new URL('../.harness/internal-skills/tactical-contract-review/GUIDE.md', import.meta.url), 'utf8');
  assert.match(guide, /needs_verification.*보고하기 전에 코드에서 먼저 검색/);
  assert.match(guide, /소스 코드 읽기·검색을 제한하지 않는다/);
  assert.doesNotMatch(guide, /그 경로의 문서만 읽는다/);
  assert.doesNotMatch(guide, /소스 코드만 읽는다/);
});

test('multi-batch snapshot uses the existing sorted byte digest and detects edits', async () => {
  const root = await mkdtemp(join(tmpdir(), 'tactical-snapshot-batch-'));
  try {
    execFileSync('git', ['init', '-q', root]);
    const paths = Array.from({ length: 19 }, (_, index) => `source-${String(index).padStart(2, '0')}.js`);
    const bytes = (path) => Buffer.from(`source bytes: ${path}\n`);
    const hash = (input) => createHash('sha256').update(input).digest('hex');
    await Promise.all([...paths].reverse().map((path) => writeFile(join(root, path), bytes(path))));
    execFileSync('git', ['-C', root, 'add', '--', ...paths.slice(0, 10)]);
    const expected = Object.fromEntries([
      ...tacticalContractDocuments('set').map((path) => [path, null]),
      ...paths.map((path) => [`source:${path}`, hash(bytes(path))]),
    ]);
    const args = { root, planSetId: 'set' };
    assert.equal(await tacticalContractSnapshot(args), hash(JSON.stringify(expected)));
    await writeFile(join(root, paths.at(-1)), 'changed');
    assert.notEqual(await tacticalContractSnapshot(args), hash(JSON.stringify(expected)));
  } finally { await rm(root, { recursive: true, force: true }); }
});
