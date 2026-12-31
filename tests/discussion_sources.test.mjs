import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { chaptersOf, listBaseline, rulesOfRead, uncoveredChapters, writeBaseline } from '../.harness/src/stakeholders/baseline.mjs';
import { awaited, checkDiscussion, checkInput, confirmIntent, recordDecisions, recordReply, renderSections, roundInput, setIssues } from '../.harness/src/stakeholders/discussion.mjs';
import { rolePrompt } from '../.harness/src/stakeholders/run-roles.mjs';
import { unconfirmedIntentDecision } from '../.harness/src/stakeholders/start-guard.mjs';
import { INTENT, opinions, started } from './support/discussion.mjs';

const CLI = resolve('.harness/scripts/harness-stakeholder-discussion.mjs');
const SPEC = 'docs/specs/search/product-spec.md';
const MATERIAL = '# 학습\n\n## 1. 검색\n\n결합 검색\n\n```\n## 코드\n```\n\n## 2. 압축\n\n문맥 압축\n';

function project(t) {
  const root = mkdtempSync(join(tmpdir(), 'discussion-sources-')); t.after(() => rmSync(root, { recursive: true, force: true }));
  const put = (path, text) => { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), text); };
  const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: root, stdio: 'pipe' });
  git('init', '-q', '-b', 'main');
  put('CONTEXT.md', '# 용어\n'); put(SPEC, '# 검색\n\n지금은 추가 검색을 두 번 한다.\n\n- BR-HR-007: 추가 검색은 최대 2회다.\n');
  put('docs/specs/search/architecture-spec.md', '# 설계\n'); put('docs/adr/1.md', '# 결정\n'); put('docs/specs/play/product-spec.md', '# 진행\n\n장면을 말한다.\n\n- **G-4** 선택은 강제하지 않는다.\n');
  git('add', '.'); git('commit', '-qm', 'base'); git('checkout', '-qb', 'work');
  put(SPEC, '# 작업 중인 문서\n'); put('docs/specs/plan-a/requirements.md', '# 이번 작업의 요구사항\n'); put('material.md', MATERIAL);
  return { root, put, material: join(root, 'material.md') };
}

test('the roles get terms, boundaries and requirement documents of the base branch only', async (t) => {
  const { root, material } = project(t);
  const found = await listBaseline(root);
  assert.deepEqual([found.branch, found.always, found.specs.map((item) => item.path)], ['main', ['CONTEXT.md'], ['docs/specs/play/product-spec.md', SPEC]]);
  assert.match(found.specs[1].about, /두 번/);
  const write = (specs) => writeBaseline({ root, directory: join(root, '.io'), specs, attachments: [material] });
  await assert.rejects(write(['docs/specs/search/architecture-spec.md']), /not a requirement document/);
  await assert.rejects(write(['docs/specs/plan-a/requirements.md']), /not a requirement document/);
  await assert.rejects(write(undefined), /specs is required/);
  const { sources } = await write([SPEC]);
  assert.match(readFileSync(sources.documents[1].file, 'utf8'), /최대 2회/, 'the copy is the base branch, not the workspace');
  assert.deepEqual(sources.rules, ['BR-HR-007']);
});

test('every chapter of the attached material needs a feature or a reason', () => {
  assert.deepEqual(chaptersOf(MATERIAL).map(({ title, line }) => [title, line]), [['1. 검색', 3], ['2. 압축', 11]]);
  const open = (...sources) => uncoveredChapters([{ path: '/m.md', text: MATERIAL }], sources.map((source) => ({ source })));
  assert.deepEqual(open('/m.md:5'), ['/m.md:11 2. 압축']);
  assert.deepEqual(open('`/m.md:5`, `/m.md`:13'), []);
  assert.equal(open('요청 원문').length, 2);
});

test('an instruction instead of an answer can confirm the intent, an invented question cannot', async (t) => {
  const { root, put, material } = project(t);
  const id = 'run-9', ledger = '.io/runtime/stakeholders/plan-a/discussion.json';
  put(`.io/runtime/executions/${id}/feedback.json`, JSON.stringify({ inbound: '정답률 95%로 다시 토의' }));
  const run = (command, input, ...more) => { put('in.json', JSON.stringify(input)); return execFileSync('node', [CLI, command, '--ledger', ledger, '--input', 'in.json', ...more], { cwd: root, encoding: 'utf8', stdio: 'pipe' }); };
  const begin = (source, settled = [{ rule: 'BR-HR-007', text: '두 번' }]) => run('start', { request: '검색 개선', specs: [SPEC], attachments: [material], ideas: [{ name: '검색', source: `${material}:5`, offered: true, settled }], topics_left_out: source ? [{ topic: '압축', source, why: '뒤로 미룬다' }] : [], intent: { items: INTENT } }, '--root', root);
  assert.throws(() => begin(null), /2\. 압축/);
  assert.throws(() => begin(`${material}:13`, []), /settled is empty for every idea/);
  assert.throws(() => begin(`${material}:13`, [{ rule: 'BR-HR-999', text: 'x' }]), /not in the chosen documents: BR-HR-999/);
  begin(`${material}:13`);
  const before = readFileSync(join(root, ledger), 'utf8');
  // Before the first question the documents of the other features are looked at, and what is chosen is read before anything is recorded.
  const talk = (input) => run('interview', { moments: [], ...input }, '--execution-id', id);
  assert.throws(() => talk({}), /specs is required before the interview goes on[\s\S]*docs\/specs\/play\//);
  const chosen = JSON.parse(talk({ specs: ['docs/specs/play/product-spec.md'] }));
  assert.ok(chosen.documents.some((item) => item.lines.includes('- **G-4** 선택은 강제하지 않는다.')), 'the rules come with the choice, so they are seen without another read');
  const moments = ['연다', '듣는다', '말한다'].map((name, index) => ({ id: `M-0${index + 1}`, name, state: 'open' }));
  assert.throws(() => talk({ moments }), /M-01 연다: settled needs the goals or rules/);
  assert.throws(() => talk({ moments: moments.map((item) => ({ ...item, settled: [{ rule: 'G-9', text: '없는 규칙' }] })) }), /G-9, which is in none/);
  assert.throws(() => talk({ moments: moments.map((item) => ({ ...item, settled: [{ rule: 'G-4', text: '강제하지 않는다' }] })) }), (error) => !/settled/.test(error.message) && /still open/.test(error.message));
  const none = { moments: moments.map((item) => ({ ...item, no_rule: '찾지 못함' })) }, other = (input) => run('interview', input, '--execution-id', 'run-10');
  assert.ok(JSON.parse(other(none)).documents.length, 'a worker that has not seen the rules gets them instead of writing that there is none');
  assert.throws(() => other(none), (error) => !/settled/.test(error.message) && /still open/.test(error.message));
  put(ledger, before);
  put(ledger, JSON.stringify({ ...JSON.parse(readFileSync(join(root, ledger), 'utf8')), interview: { moments: [], items: [], answers: [], asked: [], confirmed_by: 'run-8:1' } })); // the user was interviewed before
  const confirm = (source, extra = {}) => run('confirm', { source, changes: [], handled: [{ input: 'feedback', why: '목표에 있다' }], ...extra }, '--execution-id', id);
  assert.throws(() => confirm(`${id}:1`), /Here: run-9:feedback/);
  assert.match(confirm('feedback'), /"confirmed": true/);
  const saved = JSON.parse(readFileSync(join(root, ledger), 'utf8'));
  assert.equal(saved.intent.confirmed_by, 'run-9:feedback');
  assert.deepEqual(roundInput(saved, 'LENS-TECH', 1).read.map((item) => item.path), ['CONTEXT.md', SPEC, material]);
  const verdict = (recorded) => checkDiscussion({ ledger: saved, analysis: renderSections(saved), status: 'action_required', recorded }).filter((item) => item.code === 'INTENT_UNCONFIRMED');
  assert.equal(verdict((ref) => (ref === 'run-9:feedback' ? { answer: 'x' } : null)).length, 0);
  assert.match(verdict(() => null)[0].fix, /confirm/);
});

const reply = (id, proposals = []) => ({ persona_id: id, opinions: opinions(started()), proposals });
const change = { statement: '추가 검색은 최대 4회다', intent_id: 'INT-01', ideas: ['IDEA-01'], changes: ['INV-01'], reason: '빠진 규칙을 더 찾는다', risk: '정답률이 오르지 않는다', cost: '답이 느려진다' };
const option = (option_id, extra) => ({ option_id, label: `${option_id} 안`, example: `환불 한 건에 ${option_id}`, statement: option_id, gain: 'g', cost: 'c', risk: 'r', ...extra });
const issue = (options) => ({ issues: [{ issue_id: 'ISS-01', name: '추가 검색', question: '몇 번?', intent_ids: ['INT-01'], ideas: ['IDEA-01'], proposals: ['LENS-TECH-1'], options }] });

test('a decided rule can be changed, as an issue in which keeping it is one option', () => {
  const ledger = started();
  assert.match(recordReply(structuredClone(ledger), 'LENS-TECH', 1, reply('LENS-TECH', [{ ...change, changes: ['INV-99'] }])).problems[0], /changes must name/);
  assert.match(recordReply(structuredClone(ledger), 'LENS-TECH', 1, reply('LENS-TECH', [{ ...change, cost: null }])).problems[0], /needs risk/);
  for (const id of ['LENS-DOMAIN', 'LENS-SECURITY', 'LENS-FINANCE']) recordReply(ledger, id, 1, reply(id));
  assert.equal(recordReply(ledger, 'LENS-TECH', 1, reply('LENS-TECH', [change])).status, 'recorded');
  assert.throws(() => setIssues(ledger, { issues: [], not_discussed: [{ proposal_id: 'LENS-TECH-1', why: '이미 정했다', settled_by: 'INV-01' }] }), /make it an issue/);
  assert.throws(() => setIssues(ledger, issue([option('O1'), option('O2')])), /keeps the current rule/);
  const ready = setIssues(ledger, issue([option('O1', { keeps: true }), option('O2')]));
  assert.deepEqual(roundInput(ready, 'LENS-TECH', 2).issues[0].changes, ['INV-01']);
  assert.match(renderSections(ready), /바꿀 수 있는 기존 결정: INV-01[\s\S]*지금 그대로: O1/);
  const decided = (option_id) => checkInput(recordDecisions(structuredClone(ready), [{ issue_id: 'ISS-01', option_id, source: 'run-1:2' }])).decisions[0].changes;
  assert.deepEqual([decided('O2'), decided('O1')], [['INV-01'], undefined]);
});

test('collecting waits for every role that still owes a message, and a review waits for the decisions', (t) => {
  const ledger = started();
  assert.deepEqual(awaited(ledger, 1, [{ agent_id: 'a', result: '{}' }]), { owing: 4, arrived: 1 });
  for (const id of ['LENS-DOMAIN', 'LENS-TECH', 'LENS-SECURITY']) recordReply(ledger, id, 1, reply(id));
  assert.equal(awaited(ledger, 1, []).owing, 1);
  const { root, put } = project(t);
  put('.io/runtime/orchestrator/state.json', JSON.stringify({ stages: { discover: { status: 'running', execution_id: 'run-9' } } }));
  mkdirSync(join(root, '.io/plan-a/discover/run-9'), { recursive: true });
  const review = () => { put('.io/runtime/stakeholders/plan-a/discussion.json', JSON.stringify(ledger)); return unconfirmedIntentDecision({ hook_event_name: 'PreToolUse', tool_input: { agent_type: 'requirements_gap_reviewer' }, cwd: root }); };
  assert.match(review(), /decided the issues/);
  recordReply(ledger, 'LENS-FINANCE', 1, reply('LENS-FINANCE'));
  assert.equal(review(), null);
  assert.deepEqual(confirmIntent(ledger, { source: 'run-9:feedback' }).proposals, ledger.proposals, 'confirming again without a change keeps the discussion');
});

test('a repeated discussion gets the numbered rules of what was read before, and new material whole', async (t) => {
  const { root, put, material } = project(t);
  const write = (attachments) => writeBaseline({ root, directory: join(root, '.io'), specs: [SPEC], attachments });
  const first = { ...started(), sources: (await write([material])).sources };
  const read = (ledger) => roundInput(ledger, 'LENS-DOMAIN', 1).read;
  assert.equal(read(first).some((item) => item.part), false, 'the first discussion reads everything whole');
  put('new.md', '# 새 자료\n');
  const later = { ...first, read_before: [...first.sources.documents.map((item) => item.path), `${material}@${first.sources.attachments[0].sha}`], sources: (await write([material, join(root, 'new.md')])).sources };
  const input = { ...roundInput(later, 'LENS-DOMAIN', 1), read: await rulesOfRead(read(later)) };
  assert.deepEqual(input.read.map(({ path, part }) => [path, part]), [[SPEC, 'rules'], [join(root, 'new.md'), undefined]]);
  put('input.json', JSON.stringify(input));
  const prompt = await rolePrompt(join(root, 'input.json'));
  assert.match(prompt, /part="rules">\n- BR-HR-007: 추가 검색은 최대 2회다\.\n<\/document>/);
  assert.doesNotMatch(prompt, /지금은 추가 검색을 두 번 한다/);
  assert.ok(prompt.indexOf('<document') < prompt.indexOf('<input>'), 'the common part comes first');
  put('material.md', `${MATERIAL}\n## 3. 추가\n`);
  const edited = { ...later, sources: (await write([material])).sources };
  assert.equal(read(edited).at(-1).part, undefined, 'edited material is new');
});
