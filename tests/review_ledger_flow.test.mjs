// The interface review loop through the real subagent hook and the submission gate: review, one fix, recheck, blocked.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { writeExecutionInput } from '../.harness/src/workflow/execution-input.mjs';
import { tacticalSubmissionGate } from '../.harness/src/workflow/tactical-submission-gate.mjs';

const HOOK = join(process.cwd(), '.harness/scripts/harness-agent-event.mjs');
const DESIGN = 'docs/specs/set/tactical-design.md'; const DATA = 'docs/implementation/set/data.md';
const context = { plan_set_id: 'set', tactical_contract_review_required: true, tactical_contract_review_ledger: true };

async function setup() {
  const root = mkdtempSync(join(tmpdir(), 'ledger-flow-'));
  execFileSync('git', ['init', '-q', root]);
  for (const d of ['docs/specs/set', 'docs/implementation/set']) mkdirSync(join(root, d), { recursive: true });
  writeFileSync(join(root, 'docs/specs/set/requirements.md'), '# R\n\n- AC-1 order is saved\n');
  writeFileSync(join(root, DESIGN), '# Design\n\n## BIZ-1\n\n- AS-1 saves the order through the order port\n- AS-2 lists orders\n');
  writeFileSync(join(root, DATA), '# Data\n\n## Ports\n\n- order port keeps the total for AS-1\n- list port serves AS-2\n');
  let n = 0;
  const hook = (executionId, name, agent, type, message) => {
    const out = spawnSync(process.execPath, [HOOK], { cwd: root, encoding: 'utf8', input: JSON.stringify({ hook_event_name: name, session_id: 's', agent_id: agent, agent_type: type, cwd: root, ...(message ? { last_assistant_message: message } : {}) }),
      env: { ...process.env, HARNESS_SAME_STOP_MS: '0', HARNESS_SESSION_DIR: join(root, '.io'), HARNESS_STAGE_EXECUTION_ID: executionId } });
    assert.equal(out.status, 0, out.stderr);
    return out.stdout ? JSON.parse(out.stdout) : null;
  };
  const f = {
    root, hook, edit: (path, a, b) => { const t = readFileSync(join(root, path), 'utf8'); assert.ok(t.includes(a)); writeFileSync(join(root, path), t.replace(a, b)); },
    execution: (id) => writeExecutionInput(root, { execution_id: id, skill: 'interface', context }, 'set'),
    start: (id, type = 'tactical_contract_reviewer') => { const agent = `a${++n}`; return { agent, text: hook(id, 'SubagentStart', agent, type).hookSpecificOutput.additionalContext }; },
    write: (id, reply, agent = f.start(id, 'interface_section_writer').agent) => ({ agent, out: hook(id, 'SubagentStop', agent, 'interface_section_writer', JSON.stringify({ document: DATA, summary: 's', findings: [], status: 'done', ...reply })) }),
    stop: (id, agent, reply, type = 'tactical_contract_reviewer') => { const out = hook(id, 'SubagentStop', agent, type, JSON.stringify(reply)); assert.notEqual(out?.decision, 'block', out?.reason);
      // The test has no agent transcript, which is what the hook verifies the reviewer's provenance from.
      const log = join(root, `.io/runtime/executions/${id}/subagents.jsonl`); writeFileSync(log, readFileSync(log, 'utf8').replaceAll('"provenance_verified":false', '"provenance_verified":true')); },
    gate: async (id, status = 'completed') => { const input = { skill: 'interface', context }; const raw = status === 'blocked' ? { status, code: 'DEPENDENCY_INCOMPLETE' } : { status, code: 'OK' };
      for (const phase of status === 'blocked' ? ['early'] : ['early', 'review']) { const r = await tacticalSubmissionGate({ root, session: join(root, '.io'), planSetId: 'set', executionId: id, input, raw, phase }); if (r.rejection) return r.rejection.errors[0]; }
      return null; },
    bundle: (id) => readFileSync(join(root, `.io/runtime/executions/${id}/review-bundles/1.md`), 'utf8'),
  };
  await f.execution('E1');
  return f;
}
const finding = (owner_stage) => ({ category: 'blocking', owner_stage, duty: owner_stage === 'tactical-design' ? 'data-kind' : 'storage', summary: 'AS-1 total differs', evidence: `${DATA}:5`, rationale: 'no currency' });
// Runs the first full review; the finding goes into the first bundle.
function fullReview(f, id, findings) {
  for (let i = 0; i < 5; i++) {
    const { agent, text } = f.start(id);
    if (/No review bundle/.test(text)) return i;
    const own = i === 0 ? findings : [];
    f.stop(id, agent, { verdict: own.length ? 'revise' : 'pass', findings: own });
  }
}
const recheck = (f, id, status, id1 = 'F1') => { const { agent, text } = f.start(id); assert.match(text, /This is a recheck/); f.stop(id, agent, { verdict: status === 'open' ? 'revise' : 'pass', findings: [], answers: [{ id: id1, status, reason: 'r', evidence: `${DATA}:5` }] }); };

test('a correction made before anyone asked the gate gets the findings and only a recheck, then passes', async () => {
  const f = await setup();
  try {
    fullReview(f, 'E1', [finding('tactical-data')]);
    assert.match(f.start('E1', 'interface_section_writer').text, /F1 \(tactical-data\): AS-1 total differs/);
    f.edit(DATA, 'keeps the total', 'keeps the total and currency');
    recheck(f, 'E1', 'resolved');
    assert.doesNotMatch(f.bundle('E1'), /list port serves/);
    assert.equal(await f.gate('E1'), null);
    assert.match(f.start('E1').text, /No review bundle/);
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test('an unchanged finding starts no reviewer; still open after one fix, even on an uncited line, stops the loop', async () => {
  const f = await setup();
  try {
    fullReview(f, 'E1', [finding('tactical-data')]);
    assert.match((await f.gate('E1')).message, /section "fix"/);
    assert.match(f.start('E1').text, /No review bundle/);
    f.edit(DATA, 'list port serves', 'list port returns pages to');
    recheck(f, 'E1', 'open');
    assert.match((await f.gate('E1')).message, /no third round/);
    assert.match(f.start('E1').text, /No review bundle/);
    assert.equal(await f.gate('E1', 'blocked'), null);
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test('an upstream finding returns blocked without a new review; the next execution rechecks after any upstream change', async () => {
  const f = await setup();
  try {
    fullReview(f, 'E1', [finding('tactical-design')]);
    f.edit(DATA, 'list port serves', 'list port returns pages to');
    assert.match(f.start('E1').text, /No review bundle/);
    assert.match((await f.gate('E1')).message, /return blocked|Return blocked/i);
    assert.equal(await f.gate('E1', 'blocked'), null);
    await f.execution('E2');
    f.edit(DESIGN, 'AS-2 lists orders', 'AS-2 lists orders with a page size');
    recheck(f, 'E2', 'resolved');
    assert.equal(await f.gate('E2'), null);
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test('reviewers read the feedback and recorded answers of this stage revision, in the first round and in the recheck', async () => {
  const f = await setup();
  try {
    const dir = join(f.root, '.io/runtime/executions/E1');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'feedback.json'), JSON.stringify({ feedback: '비용은 토큰 수로 비교한다' }));
    writeFileSync(join(dir, 'answers.json'), JSON.stringify([{ question_id: 'Q1', answer: '환산하지 않음' }]));
    const first = f.start('E1');
    assert.match(first.text, /<user-decisions>\n비용은 토큰 수로 비교한다\nRecorded answers: .*환산하지 않음.*\n<\/user-decisions>/);
    f.stop('E1', first.agent, { verdict: 'revise', findings: [finding('tactical-data')] });
    f.edit(DATA, 'keeps the total', 'keeps the total in tokens');
    assert.match(f.start('E1').text, /This is a recheck[\s\S]*<user-decisions>/);
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test('a fix writer started for nonblocking findings only, or before the round is complete, is told to end at once', async () => {
  const f = await setup();
  try {
    const nothing = /there is nothing to correct/;
    assert.doesNotMatch(f.start('E1', 'interface_section_writer').text, nothing);
    fullReview(f, 'E1', [{ ...finding('tactical-data'), category: 'nonblocking' }]);
    assert.match(f.start('E1', 'interface_section_writer').text, nothing);
    // A gap a writer reported about a section of this stage is work no reviewer lists.
    f.write('E1', { section: 'tactical-data', findings: [{ owner_stage: 'tactical-technology', gap: 'g' }] });
    assert.doesNotMatch(f.start('E1', 'interface_section_writer').text, nothing);
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test('the consistency review starts only after the contract review passed, and a refused one is no result', async () => {
  const f = await setup();
  try {
    const type = 'design_consistency_reviewer';
    const early = f.start('E1', type);
    assert.match(early.text, /contract review of these documents has not passed yet/);
    const { designConsistencyMissing } = await import('../.harness/src/workflow/design-consistency-sweep.mjs');
    f.stop('E1', early.agent, { conflicts: [] }, type);
    assert.equal((await designConsistencyMissing({ root: f.root, planSetId: 'set', executionId: 'E1' })).reason, 'MISSING');
    fullReview(f, 'E1', []);
    assert.doesNotMatch(f.start('E1', type).text, /has not passed yet/);
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test('a blocking finding without a stage duty goes back once and then no longer blocks', async () => {
  const f = await setup();
  try {
    const { duty: _duty, ...bare } = finding('tactical-data');
    const { agent, text } = f.start('E1');
    assert.match(text, /did each stage finish its own duties/);
    const reply = JSON.stringify({ verdict: 'revise', findings: [bare] });
    const sent = f.hook('E1', 'SubagentStop', agent, 'tactical_contract_reviewer', reply);
    assert.equal(sent.decision, 'block');
    assert.match(sent.reason, /name no unfulfilled duty/);
    f.stop('E1', agent, { verdict: 'revise', findings: [bare] });
    fullReview(f, 'E1', []);
    assert.equal(await f.gate('E1'), null);
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test('the first consistency conflict is judged before any fix: an upstream owner ends the stage, and a conflict without a duty is dropped', async () => {
  const f = await setup();
  try {
    fullReview(f, 'E1', []);
    const statements = [{ path: DATA, owner_stage: 'tactical-data', ref: 'Ports', quote: 'order port keeps the total for AS-1' }];
    const conflict = { id: 'c1', kind: 'contradiction', statements, recorded_decision: 'the order is saved', user_decision_needed: false, options: [], owner_stage: 'tactical-design', duty: 'business-result' };
    const consistency = async () => (await tacticalSubmissionGate({ root: f.root, session: join(f.root, '.io'), planSetId: 'set', executionId: 'E1', input: { skill: 'interface', context }, raw: { status: 'completed', code: 'OK' }, phase: 'consistency' })).rejection;
    assert.equal((await consistency()).errors[0].code, 'MISSING');
    const first = f.start('E1', 'design_consistency_reviewer');
    f.stop('E1', first.agent, { conflicts: [conflict] }, 'design_consistency_reviewer');
    assert.match((await consistency()).instruction, /Do not edit the design\. Return blocked .*tactical-design/);
    const second = f.start('E1', 'design_consistency_reviewer');
    const bare = JSON.stringify({ conflicts: [{ ...conflict, duty: 'field-type' }] });
    assert.equal(f.hook('E1', 'SubagentStop', second.agent, 'design_consistency_reviewer', bare).decision, 'block');
    f.stop('E1', second.agent, JSON.parse(bare), 'design_consistency_reviewer');
    assert.equal(await consistency(), null);
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});
