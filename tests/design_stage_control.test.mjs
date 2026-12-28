import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeExecutionInput } from '../.harness/src/workflow/execution-input.mjs';
import { designResearchLine, inspectedCommit } from '../.harness/src/workflow/design-code-research.mjs';
import { RERUN_FEEDBACK } from '../.harness/src/workflow/answer-text.mjs';

const HOOK = join(process.cwd(), '.harness/scripts/harness-agent-event.mjs');
const DESIGN = 'docs/specs/set/tactical-design.md';

async function setup(t) {
  const root = mkdtempSync(join(tmpdir(), 'design-control-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' }).trim();
  execFileSync('git', ['init', '-q', root]);
  for (const d of ['docs/specs/set', 'src', '.harness/internal-skills/tactical-contract-review/references']) mkdirSync(join(root, d), { recursive: true });
  writeFileSync(join(root, '.harness/internal-skills/tactical-contract-review/GUIDE.md'), 'criteria');
  writeFileSync(join(root, 'docs/specs/set/requirements.md'), '# R\n\n## BIZ-01\n\n- BIZ-01 orders\n');
  const rows = Array.from({ length: 8 }, (_, i) => `| AS-0${i + 1} | OrderService.save${i} | BIZ-01 | OrderPort saves the order once. | t | OrderPort |`);
  writeFileSync(join(root, DESIGN), `# D\n<!-- tactical-design: context-components-v1 -->\n## BC alpha\n\n| AS | 메서드 | 업무 | 호출 순서 | 트랜잭션 경계 | 사용 인터페이스 |\n| --- | --- | --- | --- | --- | --- |\n${rows.join('\n')}\n`);
  writeFileSync(join(root, 'src/a.js'), '1\n');
  git('add', '.'); git('commit', '-qm', 'one');
  const session = join(root, '.io');
  const execution = async (id, { feedback = null, extra = {} } = {}) => {
    await writeExecutionInput(root, { execution_id: id, skill: 'tactical-design', context: { plan_set_id: 'set', tactical_design_review_required: true, tactical_contract_review_ledger: true, ...extra } }, 'set');
    mkdirSync(join(session, 'runtime/executions', id), { recursive: true });
    if (feedback) writeFileSync(join(session, 'runtime/executions', id, 'feedback.json'), JSON.stringify({ feedback }));
  };
  let n = 0;
  const start = (id, type) => {
    const agent = `agent-${++n}`;
    const out = spawnSync(process.execPath, [HOOK], { cwd: root, encoding: 'utf8', input: JSON.stringify({ hook_event_name: 'SubagentStart', session_id: 's', agent_id: agent, agent_type: type, cwd: root }), env: { ...process.env, HARNESS_SESSION_DIR: session, HARNESS_STAGE_EXECUTION_ID: id } });
    assert.equal(out.status, 0, out.stderr);
    const record = readFileSync(join(session, `runtime/executions/${id}/subagents.jsonl`), 'utf8').trim().split('\n').map((l) => JSON.parse(l)).find((e) => e.agent_id === agent);
    return { record, text: JSON.parse(out.stdout).hookSpecificOutput.additionalContext };
  };
  return { root, session, git, execution, start, log: (id, events) => writeFileSync(join(session, `runtime/executions/${id}/subagents.jsonl`), `${events.map((e) => JSON.stringify(e)).join('\n')}\n`) };
}

test('a reviewer started while a section self-check fails gets nothing to review', async (t) => {
  const f = await setup(t);
  await f.execution('E1', { extra: { self_check_before_review: true } });
  for (const type of ['tactical_contract_reviewer', 'design_consistency_reviewer']) {
    const { record, text } = f.start('E1', type);
    assert.equal(record.review_refused, 'SECTION_CHECK_FAILED', type);
    assert.equal(record.denied, true); assert.equal(record.result_path, undefined);
    assert.match(text, /harness-check\.mjs --section/);
  }
  await f.execution('E2'); // prepared by an older Harness
  assert.notEqual(f.start('E2', 'tactical_contract_reviewer').record.denied, true);
});

test('the reply shape and the result file are in the part of a reviewer assignment that is always shown', async (t) => {
  const f = await setup(t);
  await f.execution('E1');
  const { record, text } = f.start('E1', 'tactical_contract_reviewer');
  const shown = text.slice(0, text.indexOf('[Harness: your assignment continues.'));
  assert.ok(shown.length > 0, 'the assignment is long enough to be continued in a file');
  assert.ok(shown.startsWith('Harness result file contract'));
  for (const needle of [join(f.session, record.result_path), '"paths":[', '"flow":[', '"calls":[', '"unverified"']) assert.ok(shown.includes(needle), needle);
  const guide = readFileSync('.harness/internal-skills/tactical-contract-review/GUIDE.md', 'utf8');
  assert.doesNotMatch(guide, /"(?:verdict|checked|result)":/, 'the GUIDE states no second reply shape');
});

test('a rerun without a requested change starts no code research until a reviewer reports something', async (t) => {
  const f = await setup(t);
  await f.execution('E1', { feedback: RERUN_FEEDBACK });
  assert.match(await designResearchLine({ root: f.root, session: f.session, planSetId: 'set', executionId: 'E1' }), /start no code_researcher/);
  assert.equal(f.start('E1', 'code_researcher').record.research_refused, 'NO_CHANGE_REQUESTED');
  const review = { agent_type: 'tactical_contract_reviewer', agent_id: 'r', session_id: 's', contract_snapshot: 'x' };
  f.log('E1', [{ ...review, event: 'SubagentStart' }, { ...review, event: 'SubagentStop', result: JSON.stringify({ verdict: 'revise', findings: [{ category: 'blocking', owner_stage: 'application-service', summary: '[C-EXISTING] OrderPort is missing', evidence: 'e', rationale: 'r' }] }) }]);
  assert.notEqual(f.start('E1', 'code_researcher').record.denied, true);
  await f.execution('E2', { feedback: 'Add a refund' });
  assert.notEqual(f.start('E2', 'code_researcher').record.denied, true);
});

test('a later run with a change gets the earlier research with the source files changed since', async (t) => {
  const f = await setup(t);
  const ask = () => designResearchLine({ root: f.root, session: f.session, planSetId: 'set', executionId: 'tactical-design-2' });
  await f.execution('tactical-design-2', { feedback: 'Add a refund' });
  assert.equal(await ask(), '', 'a first design researches as the GUIDE says');
  const commit = f.git('rev-parse', 'HEAD');
  await f.execution('tactical-design-1');
  const body = `OrderPort lives in src/a.js\n${'fact '.repeat(300)}`;
  f.log('tactical-design-1', [{ event: 'SubagentStop', agent_type: 'code_researcher', agent_id: 'c1', recorded_at: '1', result: `Inspected commit: ${commit}\n${body}` }, { event: 'SubagentStop', agent_type: 'code_researcher', agent_id: 'c2', recorded_at: '2', result: 'Sent to the parent.' }]);
  writeFileSync(join(f.root, 'src/a.js'), '2\n'); writeFileSync(join(f.root, 'docs/n.md'), 'n\n');
  f.git('add', '.'); f.git('commit', '-qm', 'two');
  assert.match(await ask(), /prior-code-research\.md[\s\S]*otherwise start none/);
  const lines = readFileSync(join(f.session, 'runtime/executions/tactical-design-2/prior-code-research.md'), 'utf8').split('\n');
  const [, from, to] = lines[2].match(/^- lines (\d+)-(\d+): tactical-design-1, .*changed since: src\/a\.js\. /);
  assert.equal(lines[from - 1], `Inspected commit: ${commit}`);
  assert.match(lines[to - 1], /^fact /);
  assert.equal(inspectedCommit('확인한 커밋은 `c3e00fe04f22`입니다'), 'c3e00fe04f22');
});
