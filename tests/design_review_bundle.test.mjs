import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { bundleRanges, DESIGN_BUNDLE_RANGE_BYTES } from '../.harness/src/workflow/design-review-bundle.mjs';
import { writeExecutionInput } from '../.harness/src/workflow/execution-input.mjs';
import { carriedReviewerEvents, checkReview, keepFindingOwners } from '../.harness/src/workflow/tactical-contract-review.mjs';

const HOOK = join(process.cwd(), '.harness/scripts/harness-agent-event.mjs');
const SKILL = '.harness/internal-skills/tactical-contract-review';
const DESIGN = 'docs/specs/set/tactical-design.md';

async function setup(t, more = 0) {
  const root = mkdtempSync(join(tmpdir(), 'design-bundle-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const put = (path, text) => { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), text); };
  cpSync(SKILL, join(root, SKILL), { recursive: true });
  put('docs/specs/set/requirements.md', '# R\n\n### BIZ-01 orders\n\n- INV-01 an order is stored once\n- INV-02 unrelated\n');
  put(DESIGN, ['# D', '<!-- tactical-design: context-components-v1 -->', '## BC alpha', '',
    '| AS | 메서드 | 업무 | 호출 순서 | 트랜잭션 경계 | 사용 인터페이스 |', '| --- | --- | --- | --- | --- | --- |',
    '| AS-01 | OrderService.place | BIZ-01 | OrderPort.save stores the order (INV-01); RefundPort.refund is new. | t | OrderPort |',
    `| AS-02 | CheckoutService.pay | BIZ-01 | ${'far '.repeat(400)}calls OrderService.place with the cart. ${'far '.repeat(400)}| t | - |`, ...Array.from({ length: more }, (_, i) => `| AS-${i + 10} | OtherService.run${i} | BIZ-01 | OrderPort saves. | t | OrderPort |`), ''].join('\n'));
  put('src/OrderPort.java', 'package a;\nimport b;\npublic interface OrderPort {\n  void save(Order order);\n}\n');
  put('src/OrderService.java', 'public class OrderService {\n  void other() { place(null); }\n  Order place(Cart cart) {\n    return port.save(cart);\n  }\n}\n');
  execFileSync('git', ['init', '-q', root]);
  execFileSync('git', ['-C', root, 'add', '.']);
  const session = join(root, '.io');
  let n = 0;
  const event = (id, hook_event_name, agent, last_assistant_message) => {
    const out = spawnSync(process.execPath, [HOOK], { cwd: root, encoding: 'utf8', input: JSON.stringify({ hook_event_name, session_id: 's', agent_id: agent, agent_type: 'tactical_contract_reviewer', cwd: root, last_assistant_message }), env: { ...process.env, HARNESS_SESSION_DIR: session, HARNESS_STAGE_EXECUTION_ID: id } });
    assert.equal(out.status, 0, out.stderr);
    return out.stdout ? JSON.parse(out.stdout) : null;
  };
  const start = async (id) => {
    await writeExecutionInput(root, { execution_id: id, skill: 'tactical-design', context: { plan_set_id: 'set', tactical_design_review_required: true, tactical_contract_review_ledger: true } }, 'set');
    mkdirSync(join(session, 'runtime/executions', id), { recursive: true });
    const agent = `agent-${++n}`;
    const text = event(id, 'SubagentStart', agent).hookSpecificOutput.additionalContext;
    const record = readFileSync(join(session, `runtime/executions/${id}/subagents.jsonl`), 'utf8').trim().split('\n').map((l) => JSON.parse(l)).find((e) => e.agent_id === agent);
    return { agent, text, record };
  };
  return { root, session, put, start, event };
}

test('a design reviewer gets its rows, callers, rules and source in one file, and nothing to look up first', async (t) => {
  const f = await setup(t);
  const { text, record } = await f.start('E1');
  assert.equal(record.review_bundle_error, undefined);
  const file = join(f.session, record.review_bundle);
  const bundle = readFileSync(file, 'utf8');
  assert.ok(text.includes(file) && text.includes('write that file once'), text.slice(0, 400));
  assert.ok(!text.includes('your assignment continues'), 'the start text itself needs no second read');
  const design = readFileSync(join(f.root, DESIGN), 'utf8').split('\n');
  assert.ok(bundle.includes(`7: ${design[6]}`), 'an own row is whole and keeps its line number');
  assert.match(bundle, /3: public interface OrderPort \{\n4: {3}void save/);
  assert.match(bundle, /=== source src\/OrderService\.java\n1: [^\n]*\n3: {3}Order place\(Cart cart\) \{\n4: /, 'the declaration, not a call of it');
  assert.match(bundle, /5: - INV-01/);
  assert.match(bundle.split('=== names in your rows').at(-1), /RefundPort/);
  assert.match(bundle, /## 발견 단위/, 'the criteria are included');
});

test('a caller row is cut to the part about the called row', async (t) => {
  const { designReviewBundle } = await import('../.harness/src/workflow/design-review-bundle.mjs');
  const f = await setup(t);
  const path = join(f.root, DESIGN);
  const { text } = await designReviewBundle({ root: f.root, assignment: { documents: { [DESIGN]: path }, required_ids: ['AS-01'], requirement_ids: [], caller_locations: { 'AS-01': [{ path, line: 8, caller_id: 'AS-02' }] } } });
  const row = text.split('\n').find((l) => l.startsWith('8: '));
  assert.match(row, /AS-02.*….*far calls OrderService\.place with the cart/);
  assert.ok(row.length < 900, String(row.length));
});

test('bundle ranges cover every line once and each fits one output', () => {
  const text = `${Array.from({ length: 900 }, (_, i) => `${i} ${'가'.repeat(60)}`).join('\n')}\n`;
  const ranges = bundleRanges(text), lines = text.trimEnd().split('\n');
  assert.deepEqual(ranges.flatMap(([a, b]) => Array.from({ length: b - a + 1 }, (_, i) => a + i)), lines.map((_, i) => i + 1));
  for (const [a, b] of ranges) assert.ok(Buffer.byteLength(lines.slice(a - 1, b).join('\n')) <= DESIGN_BUNDLE_RANGE_BYTES);
});

test('a review of the same design counts in a later run only under the same review criteria', async (t) => {
  const f = await setup(t, 20); // enough ids for two reviewers
  const { agent, record } = await f.start('E1');
  assert.ok(existsSync(join(f.session, 'runtime/executions/E1/review-shards')));
  f.event('E1', 'SubagentStop', agent, '{}');
  const carried = () => carriedReviewerEvents({ root: f.root, executionId: 'E2', snapshot: record.contract_snapshot });
  assert.ok((await carried()).some((e) => e.agent_id === agent));
  f.put(`${SKILL}/GUIDE.md`, 'other criteria');
  assert.deepEqual(await carried(), []);
});

test('a reused symbol that exists but does not fit the design can be recorded, so its finding is not sent back', () => {
  const start = { agent_id: 'a', session_id: 's', contract_snapshot: 'x', required_ids: ['RunPort'], requirement_ids: [], checked_evidence: true, checked_paths: true, checked_procedures: 2, caller_labels: {}, symbol_found: { RunPort: { RunPort: ['src/RunPort.java:3'] } } };
  const finding = { category: 'blocking', owner_stage: 'application-service', summary: '[C-EXISTING] RunPort drops the search scope', evidence: 'src/RunPort.java:3', rationale: 'r' };
  const run = (found, over = {}) => checkReview({ start, stop: { session_id: 's', contract_snapshot: 'x', provenance_verified: true, result: JSON.stringify({ verdict: 'revise', findings: [finding], traces: [], checked: [{ id: 'RunPort', result: 'gap', evidence: 'e', paths: ['src/RunPort.java'], existing: [{ symbol: 'RunPort', found }], ...over }] }) }, ledger: true, mode: 'design' });
  const good = run('unfit: src/RunPort.java:3 takes no search scope');
  assert.equal(good.problem, undefined);
  assert.equal(good.unresolvedFindings[0].category, 'blocking');
  assert.match(run('src/RunPort.java:3').problem, /unfit: <path>:<line>/);
  assert.match(run('unfit: it differs').problem, /invalid existing item/);
  assert.match(run('unfit: src/RunPort.java:3 takes no search scope', { result: 'ok' }).problem, /marked ok/);
});

test('a finding sent back for its form keeps the owner stage it was first given', () => {
  const reply = (summary, owner_stage) => JSON.stringify({ verdict: 'revise', findings: [{ category: 'blocking', owner_stage, summary, evidence: 'e', rationale: 'r' }] });
  const owner = (before, after) => JSON.parse(keepFindingOwners(before, after)).findings[0].owner_stage;
  assert.equal(owner(reply('[C-EXISTING] RunPort drops the scope', 'application-service'), reply('[C-REQCONFLICT] RunPort drops the scope', 'requirements')), 'application-service');
  assert.equal(owner(reply('[C-EXISTING] RunPort drops the scope', 'application-service'), reply('[C-REQCONFLICT] INV-01 contradicts INV-02', 'requirements')), 'requirements');
  assert.equal(owner(reply('[C-EXISTING] RunPort drops the scope', 'nobody'), reply('[C-EXISTING] RunPort drops the scope', 'application-service')), 'application-service');
  assert.equal(keepFindingOwners('not json', 'x'), 'x');
});

test('a block counts as outdated only when the review behind it used other criteria', async (t) => {
  const { reviewedUnderOtherCriteria } = await import('../.harness/src/workflow/design-review-ledger.mjs');
  const { reviewCriteriaDigest } = await import('../.harness/src/workflow/review-criteria-digest.mjs');
  const f = await setup(t);
  const ask = () => reviewedUnderOtherCriteria({ root: f.root, executionId: 'E1' });
  assert.equal(await ask(), false, 'no recorded review');
  f.put('.io/runtime/executions/E1/design-ledger.json', JSON.stringify({ version: 1, criteria_digest: await reviewCriteriaDigest(f.root) }));
  assert.equal(await ask(), false);
  f.put(`${SKILL}/GUIDE.md`, 'other criteria');
  assert.equal(await ask(), true);
});
