import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { DESIGN_PARTS_GUIDE, acceptDesignPart, designByPart, designPartStep, openDesignPart, partDocument, partQuestion, staleIds, startDesignParts } from '../.harness/src/workflow/design-parts.mjs';
import { askedKeepers, contextModels, designWithModels, keeperInput, keepersOf, reliedOn, groupProblems, handedTypes, keptModel, mergedReply, modelDocument, completedReply, missingTypes, modelInput, settledGroups, modelProblems, modelTask, near, numberedGroups, receivedTypes, settled } from '../.harness/src/workflow/design-model.mjs';
import { openFindings, reviewInput, reviewProblems } from '../.harness/src/workflow/model-review.mjs';
import { activities } from '../.harness/src/stakeholders/event-storming.mjs';
import { checkRuleCoverage, evaluateTacticalDesignGate, readContextDesign } from '../.harness/src/workflow/domain-model-gate.mjs';
import { questionContextProblems } from '../.harness/src/workflow/questions.mjs';

const GUIDE = '.harness/internal-skills/tactical-design/GUIDE.md';
const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' });
function workspace() {
  const primary = mkdtempSync(join(tmpdir(), 'parts-')), root = join(primary, 'linked');
  git(primary, 'init', '-q'); git(primary, 'commit', '-qm', 'a', '--allow-empty'); git(primary, 'worktree', 'add', '-qb', 'feature/x', root);
  const put = (path, text) => { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), text); };
  put('.io/worktree.json', JSON.stringify({ plan_set_id: 'p1' })); put(DESIGN_PARTS_GUIDE, 'x'); put(GUIDE, readFileSync(GUIDE, 'utf8'));
  mkdirSync(join(root, '.io/runtime/executions/e1'), { recursive: true });
  return { root, put };
}

test('the design stops after each part until the user goes on, and only when it started from event storming', async () => {
  const { root } = workspace(), gate = () => evaluateTacticalDesignGate({ root, input: { skill: 'tactical-design', context: { plan_set_id: 'p1', design_by_part: true } }, envelope: { status: 'completed', code: 'OK' } });
  assert.equal(designByPart(root, 'p1'), false, 'a design without that record is never held up');
  startDesignParts(root, 'p1', 'r:1');
  assert.equal(openDesignPart(root, 'p1'), 'domain-model');
  assert.equal((await gate()).errors[0].code, 'DESIGN_PART_OPEN');
  assert.throws(() => acceptDesignPart(root, 'p1', 'application-service'), /domain-model is/);
  acceptDesignPart(root, 'p1', 'domain-model');
  assert.equal(openDesignPart(root, 'p1'), 'aggregate-design', 'what is saved as one is looked at on its own');
  acceptDesignPart(root, 'p1', 'aggregate-design');
  const step = designPartStep(root, 'p1'), [from, to] = step.read_lines[0].split('-').map(Number), lines = readFileSync(join(root, GUIDE), 'utf8').split('\n').slice(from - 1, to);
  assert.deepEqual([step.parts, step.read_lines.length, lines[0], lines.filter((line) => /^## /.test(line)).length], [['application-service'], 1, '## Section `application-service`', 1]);
  startDesignParts(root, 'p1', 'r:1');
  assert.equal(openDesignPart(root, 'p1'), 'application-service', 'the same confirmation keeps what was accepted');
  acceptDesignPart(root, 'p1', 'application-service', { whole: true });
  assert.equal(designByPart(root, 'p1'), false);
  assert.deepEqual(designPartStep(root, 'p1').parts, ['context-boundary']);
  assert.notEqual((await gate()).errors[0].code, 'DESIGN_PART_OPEN');
  startDesignParts(root, 'p1', 'r:2');
  assert.equal(openDesignPart(root, 'p1'), 'domain-model', 'a new result starts the parts anew');
});

test('the last part has no stop of its own, and each question explains itself', () => {
  const { root } = workspace();
  startDesignParts(root, 'p1', 'r:1');
  for (const part of ['domain-model', 'aggregate-design', 'application-service']) {
    assert.deepEqual(questionContextProblems(partQuestion('r-1', part, '/x/design.md')[0]), []);
    acceptDesignPart(root, 'p1', part);
  }
  assert.equal(openDesignPart(root, 'p1'), null);
  assert.deepEqual(designPartStep(root, 'p1').parts, ['context-boundary']);
});

test('the user sees the tables of the part alone', () => {
  const design = '# 전술 설계\n\n머리말\n\n## BC a\n\n### 도메인 모델\n\n| A |\n\n### Application Service\n\n| B |\n\n## BC b\n\n### 도메인 모델\n\n| C |\n\n## 구현 의존 방향\n\n끝\n';
  assert.equal(partDocument(design, 'domain-model'), '# 도메인 모델\n\n## BC a\n\n### 도메인 모델\n\n| A |\n\n## BC b\n\n### 도메인 모델\n\n| C |\n');
  assert.equal(partDocument('# 전술 설계\n', 'domain-model'), null);
  assert.deepEqual(staleIds('INV-01, INV-02, INV-02', '##### INV-01 규칙\n##### INV-020 규칙'), ['INV-02']);
});

const REQUIREMENTS = `# 요구사항 명세

### BIZ-01 대출 (SD-01)

#### 핵심 규칙: 대출

##### INV-01 연장
- 연체가 없으면 연장
- 연장은 한 번만

#### 완료 조건

##### AC-01 연장
- 연장된다

### BIZ-02 반납 (SD-01)

#### 핵심 규칙: 반납

##### INV-02 반납
- 반납하면 대출 종료
`;
const line = (rule, title, text) => ({ rule, title, line: text });
const flowOf = (name, steps) => ({ name, starts: '시작', ends: '끝남', decisions: [], meets: [], rules: [], left_out: [], paths: [{ name, each: '', steps }] });
const STORM = { version: 1, work: {}, notes: [], confirmed_by: 'r:1', gaps: [{ kind: 'design', biz: 'BIZ-01', refs: ['INV-01'], case: '재시도', problem: '횟수' }], activities: {
  'BIZ-01': { name: '대출', method: 4, flows: [flowOf('연장', [
    { actor: '이용자', command: '연장을 요청한다', information: ['기한'], rules: [line('INV-01', '연장', '연체가 없으면 연장'), line('INV-02', '반납', '반납하면 대출 종료')], events: [{ event: '연장됨', when: '연체 없음', next: '', rules: [line('INV-01', '연장', '연장은 한 번만')] }, { event: '거절됨', when: '연체 있음', next: '끝', rules: [] }] },
    { policy: '연장되면 알린다', rules: [] }])] },
  'BIZ-02': { name: '반납', method: 4, flows: [flowOf('반납', [{ actor: '이용자', command: '책을 돌려준다', information: [], rules: [line('INV-02', '반납', '반납하면 대출 종료')], events: [{ event: '반납됨', rules: [] }] }])] } } };
const operation = (name, extra) => ({ name, params: [{ name: 'days', type: 'Integer' }], returns: 'LoanPeriod', does: '한다', ...extra });
const PERIOD = { name: 'LoanPeriod', korean: '대출 기간', kind: 'value', purpose: '기한', part_of: 'Loan', fields: [{ name: 'due', type: 'Instant', means: '반납 기한' }], operations: [] };
const STATUS = { name: 'LoanStatus', korean: '대출 상태', kind: 'enum', purpose: '상태', part_of: 'Loan', values: [{ name: 'LENT', means: '빌림' }, { name: 'RETURNED', means: '반납됨' }] };
const LOAN = { name: 'Loan', korean: '대출', kind: 'aggregate', purpose: '대출 약속을 지킨다', identity: { name: 'loanId', meaning: '대출 한 건' }, together: '연체와 연장', instead: '책이 맡으면 연체를 모른다', states: [{ from: 'NEW', to: 'LENT', by: 'extend', when: '빌릴 때' }], fields: [{ name: 'period', type: 'LoanPeriod', means: '연체를 가린다' }, { name: 'status', type: 'LoanStatus', means: '상태' }] };
const EXTEND = operation('extend', { steps: ['C1'], rules: ['INV-01.1'], judged: [{ rules: ['INV-01.2'], by: '사서', how: '연장 횟수를 넘겨준다' }] });
const LOANS = (loan, ...more) => [loan, ...more, PERIOD, STATUS];
const parts = () => activities(REQUIREMENTS);

test('a model is taken only when every rule line, command, event and policy has its one place', () => {
  const task = modelTask(STORM, parts(), 'BIZ-01');
  assert.deepEqual([task.lines.map((item) => item.ref), task.commands.map((item) => item.id), task.events.map((item) => item.id), task.policies.map((item) => item.id)], [['INV-01.1', 'INV-01.2'], ['C1'], ['E1', 'E2'], ['P1']]);
  assert.deepEqual(task.elsewhere, { 'INV-02 반납': ['반납하면 대출 종료'] }, 'a rule of another activity is shown, not asked for');
  const good = { models: LOANS({ ...LOAN, operations: [EXTEND] }), reactions: [{ policy: 'P1', calls: 'Loan.extend' }] };
  assert.deepEqual(modelProblems(task, good), []);
  const found = (reply) => modelProblems(task, reply).join('\n');
  assert.match(found({ ...good, models: LOANS({ ...LOAN, operations: [operation('extend', { rules: ['INV-01.1', 'INV-09.1'] })] }), reactions: [] }), /no rule line INV-09\.1[\s\S]*No model keeps INV-01\.2[\s\S]*No operation takes C1[\s\S]*misses P1/);
  assert.match(found({ ...good, models: [...good.models.slice(0, 1), PERIOD, STATUS, { ...LOAN, name: 'Reader', korean: '이용자', operations: [operation('check', { rules: ['INV-01.1'] })] }] }), /is an actor[\s\S]*kept by Loan and Reader/);
  assert.match(found({ ...good, models: LOANS({ ...LOAN, together: '', operations: [EXTEND] }) }), /`together` is missing/);
  const shared = [EXTEND, operation('refuse', { steps: ['C1'], events: ['E2'] })];
  const both = { ...good, models: LOANS({ ...LOAN, operations: shared }) };
  assert.deepEqual(modelProblems(task, both), [], 'an event no operation claims comes from the first that takes its command');
  const twice = settled({ models: [{ name: 'Loan', groups: [{ id: 'G1' }], operations: [{ name: 'extend', rules: ['INV-01.1'] }] }, { name: 'Desk', groups: [], operations: [{ name: 'ask', rules: ['INV-01.1', 'INV-01.2'] }] }] }, [{ id: 'G1', rules: ['INV-01.1', 'INV-01.2'] }]);
  assert.deepEqual(twice.models.map((model) => model.operations[0].rules), [['INV-01.1'], ['INV-01.2']], 'the model that has the group keeps the line; what only the other names stays');
  // A correction that moves a line, drops a model and leaves out a reason given before is complete.
  const base = { models: [{ name: 'Loan', groups: [{ id: 'G1' }, { id: 'G2', why: '동시' }], refers: [{ model: 'Desk', why: '묻는다' }], operations: [] }, { name: 'Desk', operations: [] }], actor_steps: [{ step: 'C1', why: '말만 한다' }] };
  const moved = settled(mergedReply(base, { changed: [{ name: 'Loan', groups: [{ id: 'G1' }, { id: 'G2' }], refers: base.models[0].refers, operations: [{ name: 'extend', steps: ['C1'], rules: [] }] }], removed: ['Desk'] }), []);
  assert.deepEqual([moved.models.length, moved.models[0].groups[1].why, moved.models[0].refers, moved.actor_steps], [1, '동시', [], []]);
  const split = { ...good, models: LOANS({ ...LOAN, operations: [{ ...EXTEND, events: ['E1'] }, shared[1]] }) };
  assert.deepEqual(modelProblems(task, split), []);
  assert.deepEqual(keptModel(task, split, 'lending').models[0].operations.map((item) => item.events), [['연장됨'], ['거절됨']]);
});

test('the rules are grouped on their own, and a copy of the flows is no model', () => {
  const task = modelTask(STORM, parts(), 'BIZ-01'), group = (about, rules, extra) => ({ about, rules, facts: ['연체'], kept_by: 'fact', breaks: '어긋난다', ...extra });
  assert.deepEqual(groupProblems(task, { groups: [group('연장', ['INV-01.1', 'INV-01.2'])] }), []);
  assert.match(groupProblems(task, { groups: [group('연장', ['INV-01.1'], { facts: ['1', '2', '3', '4', '5', '6'], breaks: '' })] }).join('\n'), /6 facts[\s\S]*`breaks`[\s\S]*INV-01\.2 .* stands in 0 groups/);
  const groups = numberedGroups({ groups: [group('연체', ['INV-01.1']), group('횟수', ['INV-01.2'], { kept_by: 'judged' })] });
  const make = (taken, operations = [EXTEND]) => modelProblems(task, { models: LOANS({ ...LOAN, groups: taken, operations }), reactions: [{ policy: 'P1', calls: 'Loan.extend' }] }, [], groups).join('\n');
  assert.equal(make([{ id: 'G1', facts: ['Loan.period'] }, { id: 'G2', facts: ['Loan.status'], why: '동시에 두 번 연장된다' }]), '');
  assert.match(make([{ id: 'G1' }, { id: 'G2' }]), /`why` is missing for G2/);
  assert.match(make([{ id: 'G1' }]), /G2 \(횟수\) is taken by 0 models/);
  assert.match(make([{ id: 'G1' }, { id: 'G2', why: '동시' }], [{ ...EXTEND, does: '연장을 요청한다' }]), /only repeats the words of a command/);
  assert.match(make([{ id: 'G1' }, { id: 'G2', why: '동시' }], [EXTEND, operation('ask', { judged: [{ rules: ['INV-01.1'], by: '사서', how: '보여준다' }] })]), /INV-01\.1 stand in `rules` and in `judged`/);
  assert.match(modelProblems(task, { models: LOANS({ ...LOAN, groups: ['G1', 'G2', 'G3', 'G4'].map((id) => ({ id, why: '동시' })), operations: [EXTEND] }) }, [], [...groups, { id: 'G3', about: '셋', rules: [] }, { id: 'G4', about: '넷', rules: [] }]).join('\n'), /takes 4 groups \(연체 \/ 횟수 \/ 셋 \/ 넷\)/);
  const many = { ...task, commands: ['1', '2', '3', '4', '5'].map((n) => ({ id: `C${n}`, actor: '사서', command: `일 ${n}`, events: [] })), events: [], policies: [] };
  assert.match(modelProblems(many, { models: LOANS({ ...LOAN, groups: [{ id: 'G1' }, { id: 'G2', why: '동시' }], operations: many.commands.map((item, at) => operation(`op${at}`, { steps: [item.id], rules: ['INV-01.1'], judged: [{ rules: ['INV-01.2'], by: '사서', how: '넘겨준다' }] })) }) }, [], groups).join('\n'), /the same `how`/);
});

test('a model is a class: typed fields, signatures and states out of declared parts', () => {
  const task = modelTask(STORM, parts(), 'BIZ-01'), found = (models) => modelProblems(task, { models, reactions: [{ policy: 'P1', calls: 'Loan.extend' }] }).join('\n'), loan = { ...LOAN, operations: [EXTEND] };
  assert.equal(found(LOANS(loan)), '');
  assert.match(found([{ ...loan, fields: [{ name: 'due', type: 'String', means: '기한' }], states: [] }, PERIOD]), /no field is an entity or a value/);
  assert.match(found(LOANS({ ...loan, fields: [...LOAN.fields, { name: 'reader', type: 'Reader', means: '이용자' }, { name: 'note', type: '연장 기록', means: '글' }] })), /type Reader is declared nowhere[\s\S]*"연장 기록" is no type/);
  assert.equal(found(LOANS({ ...loan, fields: [...LOAN.fields, { name: 'reader', type: 'Optional<ReaderId>', means: '이용자' }], operations: [{ ...EXTEND, returns: 'LoanPeriod | LoanStatus' }] })), '');
  assert.match(found(LOANS({ ...loan, states: [{ from: 'LENT', to: 'LOST', by: 'lose', when: '잃을 때' }] })), /LENT → LOST by lose/);
  assert.match(found([...LOANS(loan), { ...PERIOD, name: 'Unused' }]), /Unused: no field, parameter or result has this type/);
  const view = modelDocument([keptModel(task, { models: LOANS({ ...loan, operations: [{ ...EXTEND, rejects: [{ when: '이미 연장했다', error: 'AlreadyExtended', by: ['period'] }] }] }), reactions: [{ policy: 'P1', calls: 'Loan.extend' }] }, 'lending')]);
  for (const text of ['Loan «Aggregate Root» 대출', 'loanId : LoanId', 'extend(days: Integer) → LoanPeriod', '거절 AlreadyExtended: 이미 연장했다', 'NEW → LENT : extend()', 'LoanStatus «Enum»']) assert.ok(view.includes(text), text);
});

test('what another activity made comes in as a typed object, and the reader says where', () => {
  const task = modelTask(STORM, parts(), 'BIZ-01'), flow = task.others[0].split(' (')[0], made = { ...PERIOD, part_of: undefined, from: flow }, taken = (value) => modelProblems(task, { models: LOANS({ ...LOAN, operations: [EXTEND] }).map((model) => (model.name === PERIOD.name ? value : model)), reactions: [{ policy: 'P1', calls: 'Loan.extend' }] }).join('\n');
  assert.match(flow, /^BIZ-02: /);
  assert.equal(taken(made), '');
  assert.match(taken({ ...made, from: 'BIZ-09: 없는 흐름' }), /`from` is the flow of another activity[\s\S]*one of: BIZ-02: /);
  const models = [{ ...LOAN, operations: [EXTEND] }], answer = (item, findings = []) => reviewProblems(task, models, { kept: Object.fromEntries(task.lines.map((line) => [line.ref, 'Loan.extend'])), findings, from_elsewhere: [item], unasked: [] }).join();
  const line = task.lines[0].ref;
  assert.equal(answer({ rules: [line], what: '등급', at: 'Loan.extend' }), '');
  assert.match(answer({ rules: [line], what: '등급', at: '' }), /make it a finding/);
  assert.equal(answer({ rules: [line], what: '등급', at: '' }, [{ rules: [line], at: 'Loan.extend', case: '아무 등급이나 쓴다', needs: '등급을 받는다' }]), '');
});

test('what no rule asks for any more is found and goes', () => {
  const task = modelTask(STORM, parts(), 'BIZ-01'), models = [{ ...LOAN, operations: [EXTEND] }], answer = { kept: Object.fromEntries(task.lines.map((line) => [line.ref, 'Loan.extend'])), findings: [], from_elsewhere: [] };
  assert.match(reviewProblems(task, models, answer).join(), /`unasked` is a list/);
  const left = { ...answer, unasked: [{ at: 'Loan.extend', what: '보증금' }] };
  assert.deepEqual(openFindings({ ...left, unasked: [{ at: 'Loan.extend', what: '보증금' }, { at: 'Desk, Desk.ask', what: '창구' }] }, null, [{ name: 'Desk', operations: [{ name: 'ask' }] }]).map((item) => item.at), ['Loan.extend'], 'what another activity gave to a shared model is not taken out');
  assert.deepEqual(reviewProblems(task, models, left), []);
  assert.deepEqual(openFindings(left).map(({ id, rules, at }) => ({ id, rules, at })), [{ id: 'F1', rules: [], at: 'Loan.extend' }]);
});

test('an operation that takes, gives and changes nothing is sent back', () => {
  const task = modelTask(STORM, parts(), 'BIZ-01'), found = (operations, more = [], states = LOAN.states) => modelProblems(task, { models: LOANS({ ...LOAN, states, operations }, ...more), reactions: [{ policy: 'P1', calls: 'Loan.extend' }] }).join('\n');
  const service = (name, extra) => ({ name, korean: '연체 확인', kind: 'service', purpose: '연체를 본다', why: `${name}만 두 모델의 사실을 안다`, operations: [operation('look', extra)] });
  assert.match(found([EXTEND], [service('Overdue', { params: [], returns: 'void' })]), /Overdue\.look returns void: a service holds no state[\s\S]*Overdue\.look\(\) takes nothing/);
  assert.equal(found([EXTEND], [service('Overdue')]), '');
  assert.match(found([EXTEND, operation('touch', { params: [], returns: 'void' })]), /Loan\.touch\(\) takes nothing, returns void and moves no state/);
  assert.match(found([{ ...EXTEND, returns: 'void' }], [], [{ from: 'NEW', to: 'LENT', by: 'extend', when: '빌릴 때' }]), /Loan\.extend: a command it takes can end in 2 ways/);
  assert.equal(found([{ ...EXTEND, returns: 'void', rejects: [{ when: '연체', error: 'Overdue', by: ['days'] }] }]), '');
  assert.match(found([{ ...EXTEND, rejects: [{ when: '근거 부족', error: 'Held' }, { when: '근거 부족', error: 'Short', by: ['evidence'] }] }]), /rejects Held: `by` names[\s\S]*rejects Short: .*evidence is neither/);
  assert.match(found([{ ...EXTEND, params: [{ name: 'overdue', type: 'Boolean' }], rejects: [{ when: '연체', error: 'Overdue', by: ['overdue'] }] }]), /rejects Overdue by overdue, which is only the word of the caller/);
  assert.match(found([EXTEND], [service('Overdue', {}), { ...service('Late', {}), why: 'Overdue만 두 모델의 사실을 안다' }]), /Overdue, Late: the same words for different ones/);
  const wide = { ...task, lines: [...task.lines, ...['3', '4'].map((n) => ({ ...task.lines[0], ref: `INV-01.${n}` }))] }, all = ['INV-01.1', 'INV-01.3', 'INV-01.4'];
  assert.match(modelProblems(wide, { models: LOANS({ ...LOAN, operations: [{ ...EXTEND, rules: all }, operation('a', { rules: all }), operation('b', { rules: all })] }), reactions: [] }).join('\n'), /Loan: extend, a, b all list INV-01\.1, INV-01\.3, INV-01\.4/);
});

test('activities that share a model make it one, and the tables hold what the checks of the design ask for', () => {
  const first = modelTask(STORM, parts(), 'BIZ-01'), second = modelTask(STORM, parts(), 'BIZ-02');
  const one = keptModel(first, { models: LOANS({ ...LOAN, operations: [EXTEND] }), reactions: [{ policy: 'P1', calls: 'Loan.extend' }] }, 'lending');
  const reply = { models: [{ name: 'Loan', kind: 'aggregate', operations: [operation('close', { steps: ['C1'], rules: ['INV-02.1'] })] }] };
  assert.notDeepEqual(modelProblems(second, reply), []);
  assert.deepEqual(modelProblems(second, reply, contextModels([one])), [], 'only what is added has to be said');
  const old = `# 전술 설계\n\n<!-- tactical-design: context-components-v1 -->\n\n## BC lending\n\n### 도메인 모델\n\n| 옛 표 |\n\n### Application Service\n\n그대로\n\n## 구현 의존 방향\n\n끝\n`;
  const design = designWithModels(old, [one, keptModel(second, reply, 'lending')], 'p1');
  assert.ok(!design.includes('옛 표') && design.includes('그대로') && design.endsWith('## 구현 의존 방향\n\n끝\n'));
  assert.equal(designWithModels(design, [one, keptModel(second, reply, 'lending')], 'p1'), design);
  const [context] = readContextDesign(design);
  assert.match(context.models[0]['필드·구성 값'], /period: LoanPeriod/);
  assert.match(design, /클래스 다이어그램: 없음/);
  assert.deepEqual([context.models.length, context.models[0]['업무'], context.aggregates[0].Root], [3, 'BIZ-01, BIZ-02', 'Loan']);
  assert.deepEqual(context.rules.map((row) => [row['소유 모델'], row['담당 메서드']]), [['Loan', 'Loan.extend'], ['Loan', 'Loan.close']]);
  assert.match(modelDocument([one]), /\| INV-01 연장 \| Loan\.extend \|/);
});

test('the command makes the models of one activity after the other, and stops early only when asked', () => {
  const { root, put } = workspace(), script = join(process.cwd(), '.harness/scripts/harness-design-part.mjs');
  const run = (...args) => { const done = spawnSync(process.execPath, [script, ...args, '--execution-id', 'e1'], { cwd: root, encoding: 'utf8' }); try { return { status: done.status, ...JSON.parse(done.stdout) }; } catch { return { status: done.status, error: done.stderr }; } };
  startDesignParts(root, 'p1', 'r:1');
  assert.match(run('next').error, /no event storming result/);
  put('.io/runtime/stakeholders/p1/event-storming/storm.json', JSON.stringify(STORM)); put('docs/specs/p1/requirements.md', REQUIREMENTS);
  put('CONTEXT-MAP.md', '| 요구사항 | SD | 포함 업무 |\n|---|---|---|\n| docs/specs/p1/requirements.md | SD-01 | lending(BIZ-01, BIZ-02) |\n');
  // Without a runner of the provider the worker starts the reader; its message is taken from the record of the helpers.
  put('CONTEXT.md', '- **연장**: 기한을 늦춤\n- **없는 말**: 안 쓰임\n');
  const read = (name, answer) => writeFileSync(join(root, '.io/runtime/executions/e1/subagents.jsonl'), `${JSON.stringify({ event: 'SubagentStop', agent_type: 'stakeholder_persona', result: JSON.stringify({ job: name, ...answer }) })}\n`, { flag: 'a' });
  const make = (biz, ...more) => run('model', '--biz', biz, ...more), input = (done) => JSON.parse(readFileSync(done.start.input, 'utf8')), groups = (...rules) => ({ groups: [{ about: '연장', rules, facts: ['연체'], kept_by: 'fact', breaks: '어긋난다' }] });
  assert.match(run('next').next, /`model --biz BIZ-01` until it says kept/);
  const rules = input(make('BIZ-01'));
  assert.deepEqual(Object.keys(rules), ['guide', 'sections', 'activity', 'rule_lines', 'job'], 'the flows are not shown before the rules are grouped');
  read('group-BIZ-01', groups('INV-01.1'));
  assert.match(make('BIZ-01').start.problems.join(), /INV-01\.2/);
  read('group-BIZ-01', groups('INV-01.1', 'INV-01.2'));
  const asked = input(make('BIZ-01'));
  assert.deepEqual([asked.sections, asked.context, asked.left_to_the_design, asked.words.length], [['models'], 'lending', ['BIZ-01 (INV-01): 재시도 — 횟수'], 1]);
  assert.equal(run('pause', '--part', 'domain-model', '--partly').status, 1, 'there is nothing to look at yet');
  const loan = { ...LOAN, groups: [{ id: 'G1', facts: ['Loan.period'] }], operations: [EXTEND] }, one = { models: LOANS(loan), reactions: [{ policy: 'P1', calls: 'Loan.extend' }] };
  read('model-BIZ-01', { models: LOANS({ ...LOAN, operations: [] }) });
  assert.ok(make('BIZ-01').start.problems.length);
  read('model-BIZ-01', one);
  const given = input(make('BIZ-01'));
  assert.deepEqual([given.sections, given.placed], [['first'], { 'Loan.extend': ['INV-01.1', 'INV-01.2'] }]);
  assert.match(given.classes, /extend\(days: Integer\) → LoanPeriod/);
  read('review-BIZ-01', { kept: { 'INV-01.1': 'Loan.extend' }, findings: [], from_elsewhere: [], unasked: [] });
  assert.match(make('BIZ-01').start.problems.join(), /INV-01\.2 is neither in kept nor in a finding/);
  read('review-BIZ-01', { kept: { 'INV-01.1': 'Loan.extend' }, findings: [{ rules: ['INV-01.2'], at: 'Loan.extend', case: '두 번 부르면 두 번 연장된다', needs: '연장 여부를 기억한다' }], from_elsewhere: [], unasked: [] });
  // Each correction is made by somebody fresh and looked at by another, who sees what was left; it ends after the last look.
  for (const [look, why] of [[2, '거절이 없다'], [3, '상태가 없다'], [4, '아직 두 번 연장된다']]) {
    const fix = input(make('BIZ-01'));
    assert.deepEqual([fix.job, fix.sections, fix.findings[0].still], [`model-BIZ-01-${look}`, ['models', 'change'], { 3: '거절이 없다', 4: '상태가 없다' }[look]]);
    read(fix.job, { changed: [{ ...loan, purpose: `고침 ${look}` }], removed: [], answers: [{ finding: 'F1', how: '고쳤다' }] });
    const again = input(make('BIZ-01'));
    assert.deepEqual([again.job, again.sections, again.answers.length], [`review-BIZ-01-${look}`, ['again'], 1]);
    assert.equal(run('pause', '--part', 'domain-model', '--partly').status, 1, 'a model with findings is not kept yet');
    read(again.job, { findings: [{ id: 'F1', closed: false, why }], broken: [] });
  }
  const kept = make('BIZ-01');
  assert.deepEqual([kept.status, kept.left, kept.still_open], [0, ['BIZ-02'], ['F1']]);
  assert.equal(run('pause', '--part', 'domain-model').errors[0].code, 'MODEL_MISSING');
  const question = join(root, '.io/runtime/executions/e1/issue-questions.json');
  assert.ok(!existsSync(question));
  const paused = run('pause', '--part', 'domain-model', '--partly');
  assert.match(readFileSync(paused.document, 'utf8'), /BIZ-01 대출[\s\S]*### 검토에서 남은 점\n\n- INV-01 \(`Loan\.extend`\): 아직 두 번 연장된다 → 연장 여부를 기억한다/);
  assert.deepEqual(questionContextProblems(JSON.parse(readFileSync(question, 'utf8'))[0]), []);
  assert.ok(!existsSync(join(root, 'docs/specs/p1/tactical-design.md')), 'the design is written when every activity has its model');
  read('group-BIZ-02', groups('INV-02.1'));
  assert.deepEqual(input(make('BIZ-02')).models_of_other_activities.map((model) => model.name).includes('Loan'), true);
  read('model-BIZ-02', { models: [{ name: 'Loan', kind: 'aggregate', groups: [{ id: 'G1', facts: ['Loan.status'] }], operations: [operation('close', { steps: ['C1'], rules: ['INV-02.1'] })] }] });
  assert.ok(input(make('BIZ-02')).models_of_other_activities.length, 'where two activities meet is looked at from both sides');
  read('review-BIZ-02', { kept: { 'INV-02.1': 'Loan.close' }, findings: [], from_elsewhere: [], unasked: [] });
  assert.deepEqual(make('BIZ-02').left, []);
  const whole = run('pause', '--part', 'domain-model');
  assert.deepEqual([whole.status, whole.errors], [0, undefined]);
  assert.match(readFileSync(join(root, 'docs/specs/p1/tactical-design.md'), 'utf8'), /## BC lending/);
  // A wish on a model that is there gets its own small look, by the execution that brings it.
  put('wish.txt', '연장 이유를 남긴다\n');
  mkdirSync(join(root, '.io/runtime/executions/e2'), { recursive: true });
  const later = (...args) => { const done = spawnSync(process.execPath, [script, ...args, '--execution-id', 'e2'], { cwd: root, encoding: 'utf8' }); return JSON.parse(done.stdout); }, tell = (answer) => writeFileSync(join(root, '.io/runtime/executions/e2/subagents.jsonl'), `${JSON.stringify({ event: 'SubagentStop', agent_type: 'stakeholder_persona', result: JSON.stringify(answer) })}\n`, { flag: 'a' });
  const wish = ['model', '--biz', 'BIZ-01', '--change', 'wish.txt'], change = input(later(...wish));
  assert.deepEqual([change.wish, change.sections, change.still_open.length], ['연장 이유를 남긴다', ['models', 'change'], 1]);
  tell({ job: change.job, changed: [{ ...loan, purpose: '연장 이유까지 지킨다' }], removed: [], answers: [] });
  const small = input(later(...wish));
  assert.deepEqual([small.sections, small.findings.map((item) => item.case)], [['again'], ['연장 이유를 남긴다', '아직 두 번 연장된다']]);
  tell({ job: small.job, findings: [{ id: 'F1', closed: true }, { id: 'F2', closed: true }], broken: [] });
  assert.deepEqual([later(...wish).kept, later(...wish).still_open], ['BIZ-01', undefined], 'done once, the same wish is not done again');
  assert.match(readFileSync(later('pause', '--part', 'domain-model').document, 'utf8'), /연장 이유까지 지킨다/);
  // One command takes the words of the user from the assignment, has them done and writes the question.
  put('.io/runtime/executions/e3/feedback.json', JSON.stringify({ feedback: 'x', inbound: '연장 날짜도 남겨 줘. 나머지는 그대로 둬.', from_user: true }));
  const third = (...args) => { const done = spawnSync(process.execPath, [script, 'model', '--biz', ...args, '--execution-id', 'e3'], { cwd: root, encoding: 'utf8' }); try { return JSON.parse(done.stdout); } catch { return done.stderr; } }, say = (answer) => writeFileSync(join(root, '.io/runtime/executions/e3/subagents.jsonl'), `${JSON.stringify({ event: 'SubagentStop', agent_type: 'stakeholder_persona', result: JSON.stringify(answer) })}\n`, { flag: 'a' });
  assert.match(third('없는 업무', '--change', 'user'), /takes one of: BIZ-01 대출/);
  const user = ['대출', '--change', 'user'], words = input(third(...user));
  assert.equal(words.wish, '연장 날짜도 남겨 줘. 나머지는 그대로 둬.');
  say({ job: words.job, against: [{ rules: ['INV-99'], why: '다르다' }] });
  assert.match(third(...user).start.problems.join(), /against: each needs/);
  say({ job: words.job, against: [{ rules: ['INV-01'], why: '한 번만 연장한다' }] });
  assert.match(third(...user).next, /owner_stage requirements/);
  say({ job: words.job, changed: [{ ...loan, purpose: '연장 날짜까지 지킨다' }], removed: [], answers: [] });
  const look = input(third(...user)), beside = { rules: ['INV-01.1'], at: 'Loan.extend', case: '연체를 늦게 본다', needs: '날짜를 받는다' };
  say({ job: look.job, findings: [{ id: 'F1', closed: false, why: '연체를 늦게 본다', not_done: '연체를 가린다' }], broken: [] });
  assert.match(third(...user).start.problems.join(), /copy into not_done the words/, 'a point outside the wish does not send the model back');
  say({ job: look.job, findings: [{ id: 'F1', closed: true }], broken: [], noticed: [beside] });
  const shown = third(...user);
  assert.deepEqual([shown.kept, shown.touched, shown.noticed, shown.left, existsSync(join(root, '.io/runtime/executions/e3/issue-questions.json'))], ['BIZ-01', ['Loan'], ['연체를 늦게 본다 → 날짜를 받는다'], undefined, true]);
  // An execution started after a failure goes on with the same request; a later one of its own does not.
  const retry = (name) => { put(`.io/runtime/executions/${name}/feedback.json`, JSON.stringify({ feedback: 'The previous execution failed: x', inbound: 'The previous execution failed: x' })); const done = spawnSync(process.execPath, [script, 'model', '--biz', ...user, '--execution-id', name], { cwd: root, encoding: 'utf8' }); try { return JSON.parse(done.stdout); } catch { return done.stderr; } };
  put('.io/runtime/executions/e3/result.json', JSON.stringify({ status: 'action_required' }));
  assert.match(retry('e4'), /not started by a request of the user/);
  put('.io/runtime/executions/e3/result.json', JSON.stringify({ status: 'failed' }));
  assert.deepEqual([retry('e4').kept, retry('e4').start], ['BIZ-01', undefined], 'what is done is not done again');
  put('.io/runtime/executions/e4/result.json', JSON.stringify({ status: 'failed' }));
  assert.equal(retry('e5').kept, 'BIZ-01', 'also after a second failure');
  put('.io/runtime/executions/e6/feedback.json', JSON.stringify({ inbound: words.wish, from_user: true }));
  const anew = JSON.parse(spawnSync(process.execPath, [script, 'model', '--biz', ...user, '--execution-id', 'e6'], { cwd: root, encoding: 'utf8' }).stdout);
  assert.equal(input(anew).wish, words.wish, 'the user asking again is a new request');
  assert.match(readFileSync(shown.document, 'utf8'), /### 요청 밖에서 보인 점\n\n- INV-01 \(`Loan\.extend`\)/);
  put('.io/runtime/stakeholders/p1/event-storming/storm.json', JSON.stringify({ ...STORM, activities: { ...STORM.activities, 'BIZ-02': { ...STORM.activities['BIZ-02'], flows: [flowOf('반납', [{ actor: '사서', command: '책을 받는다', rules: [], events: [{ event: '반납됨', rules: [] }] }])] } } }));
  assert.deepEqual(run('next').left, ['BIZ-02'], 'a flow that changed has its activity modelled again');
  put('.io/runtime/stakeholders/p1/event-storming/storm.json', JSON.stringify(STORM));
  const due = run('accept', '--part', 'domain-model');
  assert.deepEqual([due.parts, due.left], [['aggregate-design'], ['lending']]);
  // The models become aggregates: decided, read by somebody else, put right, shown, and then followed by the models.
  const divide = () => run('aggregates', '--context', 'lending'), lending = divide(), facts = input(lending);
  assert.deepEqual([facts.sections, Object.keys(facts.rules).length > 0], [['make'], true]);
  const ref = Object.keys(facts.rules)[0], boundary = { name: 'Loan', together: [{ rules: [ref], why: '두 번 연장된다' }], at_once: '먼저 저장된 쪽이 남는다' };
  read(facts.job, { aggregates: [{ ...boundary, together: [] }] });
  assert.match(divide().start.problems.join(), /Without any it is no aggregate/);
  read(facts.job, { aggregates: [boundary], others: [], between: [] });
  const reader = input(divide());
  assert.deepEqual([reader.sections, reader.decision.aggregates.length], [['review'], 1]);
  read(reader.job, { findings: [{ rules: [ref], at: 'Loan', case: '동시에 연장한다', needs: '한 번만 받는다' }] });
  const right = input(divide());
  assert.deepEqual([right.sections, right.findings.map((item) => item.id)], [['make', 'change'], ['F1']]);
  read(right.job, { changed: { aggregates: [{ ...boundary, at_once: '뒤쪽은 거절한다' }] }, answers: [{ finding: 'F1', how: '거절한다' }] });
  const last = input(divide());
  assert.equal(last.answers.length, 1);
  read(last.job, { findings: [{ id: 'F1', closed: true }], broken: [] });
  assert.deepEqual([divide().divided, divide().left], ['lending', []]);
  const view = run('pause', '--part', 'aggregate-design');
  assert.match(readFileSync(view.document, 'utf8'), /# 어그리거트[\s\S]*뒤쪽은 거절한다/);
  assert.equal(run('apply').applied, true, 'nothing changed for the models');
  assert.deepEqual(run('accept', '--part', 'aggregate-design').parts, ['application-service']);
});

test('a rule that is not about the business stands outside the models with its reason', () => {
  const task = modelTask(STORM, parts(), 'BIZ-01'), groups = [{ id: 'G1', about: '연체', rules: ['INV-01.1'] }, { id: 'G2', about: '시험', rules: ['INV-01.2'] }];
  const reply = (no_model, rules = ['INV-01.1']) => ({ models: LOANS({ ...LOAN, groups: [{ id: 'G1' }], operations: [{ ...EXTEND, rules, judged: [] }] }), reactions: [{ policy: 'P1', calls: 'Loan.extend' }], no_model });
  const aside = [{ rules: ['INV-01.2'], why: '출시 전 시험 방법이다' }], problems = (value) => modelProblems(task, settled(value, groups), [], groups).join('\n');
  assert.equal(problems(reply(aside)), '');
  assert.match(problems(reply([])), /G2 \(시험\) is taken by 0 models[\s\S]*No model keeps INV-01\.2/);
  assert.match(problems(reply([{ rules: ['INV-01.2'] }])), /no_model: each needs/);
  assert.deepEqual(settled(reply(aside, ['INV-01.1', 'INV-01.2']), groups).no_model, [], 'a line a model keeps is not outside');
  const models = reply(aside).models, answer = { kept: { 'INV-01.1': 'Loan.extend' }, findings: [], from_elsewhere: [], unasked: [] };
  assert.deepEqual(reviewProblems(task, models, answer, null, reply(aside)), []);
  assert.match(reviewProblems(task, models, answer).join(), /INV-01\.2 is neither/);
  assert.deepEqual(reviewInput(task, models, reply(aside), { context: 'lending' }).no_model, aside);
  assert.match(modelDocument([keptModel(task, reply(aside), 'lending', groups)]), /### 모델에 넣지 않은 규칙[\s\S]*출시 전 시험 방법이다/);
});

test('the last check of the design asks for no owner of a rule that stands outside the models', () => {
  const task = modelTask(STORM, parts(), 'BIZ-02'), entry = keptModel(modelTask(STORM, parts(), 'BIZ-01'), { models: LOANS({ ...LOAN, operations: [EXTEND] }), reactions: [] }, 'lending');
  const other = { ...keptModel(task, { models: [], no_model: [{ rules: ['INV-02.1'], why: '출시 전 시험 방법이다' }] }, 'lending') }, contexts = readContextDesign(designWithModels('', [entry, other], 'p1'));
  assert.match(contexts[0].outside[0]['모델에 넣지 않은 규칙'], /^INV-02 /);
  const requirements = '### BIZ-01 대출\n\n#### 핵심 규칙\n\n##### INV-01 연장\n- 한 번\n\n##### INV-02 반납\n- 종료\n';
  const missing = (given) => checkRuleCoverage({ requirements, contexts: given, coverage: [] }).filter((error) => error.code === 'RULE_COVERAGE_MISSING').map((error) => error.id).join();
  assert.doesNotMatch(missing(contexts), /INV-02/);
  assert.match(missing([{ ...contexts[0], outside: [] }]), /INV-02/);
});

test('the user may join more into one model than the maker would', () => {
  const task = modelTask(STORM, parts(), 'BIZ-01'), groups = ['G1', 'G2', 'G3', 'G4'].map((id) => ({ id, about: id, rules: [] }));
  const reply = { models: LOANS({ ...LOAN, groups: groups.map(({ id }) => ({ id, why: '동시' })), operations: [EXTEND] }) }, limit = (given) => /takes 4 groups/.test(modelProblems(task, reply, [], groups, given).join('\n'));
  assert.equal(limit(), true);
  assert.equal(limit({ wish: '하나로 합쳐 줘' }), false);
  assert.equal(limit({ base: reply }), false, 'a later correction does not take it apart');
});

test('one thing has one id', () => {
  const copy = { ...PERIOD, fields: [...PERIOD.fields, { name: 'of', type: 'Optional<LendingId>', means: 'LendingId로 찾는다' }] }, models = [{ ...LOAN, name: 'Lending', operations: [] }, copy];
  assert.equal(settled({ models }, []).models[1].fields.at(-1).type, 'Optional<LoanId>');
  assert.equal(settled({ models }, []).models[1].fields.at(-1).means, 'LoanId로 찾는다', 'also where a sentence names it');
});

test('a type of another context is used by its name there, and a correction gets only its neighbours', () => {
  const task = modelTask(STORM, parts(), 'BIZ-01'), source = { biz: 'BIZ-02', models: [{ name: 'ReturnSlip', korean: '반납 확인', kind: 'value', fields: [{ name: 'copy', type: 'BookCopy' }] }, { name: 'BookCopy', korean: '책', kind: 'value', fields: [{ name: 'no', type: 'String' }] }, { name: 'Shelf', korean: '서가', kind: 'aggregate', fields: [] }] }, handed = handedTypes([source]);
  assert.deepEqual(handed.map((item) => item.name), ['ReturnSlip', 'BookCopy']);
  const models = LOANS({ ...LOAN, fields: [...LOAN.fields, { name: 'slip', type: 'Optional<ReturnSlip>', means: '반납 확인' }], operations: [EXTEND] }), reply = { models, reactions: [{ policy: 'P1', calls: 'Loan.extend' }] };
  assert.match(modelProblems(task, reply).join(), /ReturnSlip is declared nowhere/);
  assert.deepEqual(modelProblems(task, reply, [], null, { handed }), []);
  assert.deepEqual(receivedTypes(models, handed).map((item) => item.name), ['ReturnSlip', 'BookCopy'], 'with what it is made of');
  assert.match(modelDocument([keptModel(task, reply, 'lending', [], handed)]), /### 다른 업무에서 받는 타입\n\n- `ReturnSlip` 반납 확인 \(BIZ-02\): copy: BookCopy/);
  const copy = { name: 'Slip', korean: '확인', kind: 'value', purpose: '받은 확인', from: task.others[0].split(' (')[0], fields: [{ name: 'no', type: 'String', means: '번호' }], operations: [] };
  assert.match(modelProblems(task, { ...reply, models: [...models, copy] }, [], null, { handed }).join(), /Slip: BIZ-02 has types of its own/);
  assert.doesNotMatch(modelProblems(task, { ...reply, models: [...models, copy] }, [], null, { handed, base: { models: [copy] } }).join(), /types of its own/, 'one that was there before is no reason to send another correction back');
  const only = { ...LOAN, fields: [{ name: 'slip', type: 'ReturnSlip', means: '반납 확인' }, { name: 'status', type: 'LoanStatus', means: '상태' }], operations: [{ ...EXTEND, returns: 'void', params: [] }] };
  assert.doesNotMatch(modelProblems(task, { ...reply, models: [only, STATUS] }, [], null, { handed }).join(), /no field is an entity or a value/, 'what comes from there is an object too');
  assert.deepEqual(missingTypes([{ biz: 'BIZ-01', models: [only, STATUS] }]), ['BIZ-01: ReturnSlip']);
  assert.deepEqual(missingTypes([{ biz: 'BIZ-01', models: [only, STATUS] }, source]), []);
  const named = handed.map((item) => ({ ...item, activity: '책 반납' }));
  assert.deepEqual([near(named, { models: [LOAN] }, '연장만 고쳐 줘').length, near(named, { models: [LOAN] }, '책 반납 업무의 타입을 써').length, near(named, { models }, '').length], [0, 2, 1]);
  assert.deepEqual(modelInput(task, { handed }).types_of_other_contexts, { 'BIZ-02': ['ReturnSlip 반납 확인: copy: BookCopy', 'BookCopy 책: no: String'] });
});

test('a correction gives only what changes, and a shared operation stays callable', () => {
  const base = { models: LOANS({ ...LOAN, operations: [EXTEND, operation('close', {})] }) }, after = (model) => mergedReply(base, { changed: [{ name: 'Loan', ...model }], removed: [] }).models.find((item) => item.name === 'Loan');
  const fixed = after({ purpose: '새 책임', operations: [{ ...EXTEND, does: '고쳤다' }], drop: ['status'] });
  assert.deepEqual([fixed.purpose, fixed.operations.map((item) => `${item.name} ${item.does}`), fixed.fields.map((item) => item.name), fixed.together, 'drop' in fixed], ['새 책임', ['extend 고쳤다', 'close 한다'], ['period'], LOAN.together, false]);
  assert.deepEqual(after({ drop: ['close'] }).operations.map((item) => item.name), ['extend']);
  // Three things each from two activities are one too many; one object of an earlier step takes their place.
  const task = modelTask(STORM, parts(), 'BIZ-01'), params = (...names) => names.map((name) => ({ name, type: 'String' })), there = { ...LOAN, biz: ['BIZ-02'], operations: [{ ...EXTEND, params: params('a', 'b', 'c') }] };
  const said = (extra) => modelProblems(task, { models: LOANS({ ...LOAN, operations: [{ ...EXTEND, params: params('d', 'e', 'f'), ...extra }] }), reactions: [{ policy: 'P1', calls: 'Loan.extend' }] }, [there, PERIOD, STATUS]).join();
  assert.match(said({}), /Loan\.extend takes 6 things with what other activities gave it/);
  assert.doesNotMatch(said({ whole: true }), /takes 6 things/);
  const entry = (biz, operations) => ({ ...keptModel(modelTask(STORM, parts(), 'BIZ-01'), { models: LOANS({ ...LOAN, operations: [{ ...EXTEND, ...operations }] }) }, 'lending'), biz });
  const shown = modelDocument([entry('BIZ-01', { params: params('a', 'b') }), entry('BIZ-02', { params: params('proof'), whole: true })]);
  assert.equal(shown.match(/extend\(proof: String\)/g)?.length, 2, 'the same signature in both activities');
});

test('a message that was sent back is put right in part', () => {
  const first = { job: 'x', models: [...LOANS({ ...LOAN, operations: [EXTEND] }), { kind: 'value' }], reactions: [] }, whole = completedReply(null, first, { changed: [{ name: 'Loan', purpose: '고침' }], reactions: [{ policy: 'P1', calls: 'Loan.extend' }] });
  assert.deepEqual([whole.models.map((model) => model.name), whole.models[0].purpose, whole.models[0].operations.length, whole.reactions.length], [['Loan', 'LoanPeriod', 'LoanStatus'], '고침', 1, 1]);
  const change = completedReply({ models: LOANS({ ...LOAN, operations: [EXTEND] }) }, { changed: [{ name: 'Loan', purpose: '하나' }], removed: ['LoanStatus'], answers: [{ finding: 'F1', how: '고침' }] }, { changed: [{ name: 'LoanPeriod', korean: '기간' }] });
  assert.deepEqual([change.models.map((model) => model.name), change.models[0].purpose, change.models[1].korean, change.changed.map((model) => model.name), change.removed, change.answers.length], [['Loan', 'LoanPeriod'], '하나', '기간', ['Loan', 'LoanPeriod'], ['LoanStatus'], 1]);
  assert.deepEqual(settledGroups({ groups: [{ rules: ['A', 'B'] }, { rules: ['B', 'C'] }] }).groups.map((group) => group.rules), [['A', 'B'], ['C']]);
  assert.equal(settled({ models: [LOAN, PERIOD, { ...STATUS, purpose: undefined }, { ...PERIOD, name: 'Unused' }] }, []).models.map((model) => model.purpose).slice(2).join(), '대출 상태 구분');
  const task = modelTask(STORM, parts(), 'BIZ-01');
  assert.deepEqual(modelInput(task, { present: { models: [] } }).other_flows, ['BIZ-02: 반납'], 'a correction can still say where something comes from');
});

test('each fact of a group has a place, and what is handed over has somebody who made it', () => {
  const task = modelTask(STORM, parts(), 'BIZ-01'), groups = [{ id: 'G1', about: '연장', rules: ['INV-01.1', 'INV-01.2'], facts: ['연체'], kept_by: 'fact', breaks: '어긋난다' }];
  const CHECK = { name: 'Desk', korean: '창구', kind: 'service', purpose: '연체를 본다', why: '둘을 본다', operations: [operation('check', { params: [{ name: 'period', type: 'LoanPeriod' }], returns: 'LoanPeriod', steps: [], rules: [] })] };
  const at = (place, params = []) => modelProblems(task, { models: LOANS({ ...LOAN, groups: [{ id: 'G1', facts: place }], operations: [{ ...EXTEND, params }] }, CHECK), reactions: [{ policy: 'P1', calls: 'Loan.extend' }] }, [], groups).filter((text) => /G1/.test(text)).join('\n');
  const late = [{ name: 'late', type: 'Boolean' }], checked = [{ name: 'checked', type: 'Optional<LoanPeriod>' }], other = [{ name: 'checked', type: 'LoanStatus' }];
  assert.deepEqual([at(['Loan.period']), at(['Loan.loanId']), at(['Loan.extend(late) < C1'], late), at(['Loan.extend(checked) < Desk.check'], checked), at(['Loan.extend(checked) < BIZ-02'], checked)], ['', '', '', '', '']);
  assert.deepEqual([at(['Loan.extend']), at(['Loan.extend(checked) < LoanPeriod'], checked), at(['Loan.extend(checked) < Loan.period'], checked), at(['Loan.extend(checked) < Desk.check()'], checked)], ['', '', '', ''], 'every way to say it that can be followed will do');
  assert.match(at([]), /one place for each of its 1 facts/);
  assert.match(at(['Loan.late']), /no field and no operation late/);
  assert.match(at(['Loan.extend(late) < Desk.check'], late), /only the word of the caller/);
  assert.match(at(['Loan.extend(checked) < Desk.check'], other), /gives back nothing of LoanStatus/);
  assert.match(at(['Loan.extend(checked) < Desk.look'], checked), /no operation Desk\.look/);
  const two = (...place) => modelProblems(task, { models: LOANS({ ...LOAN, groups: [{ id: 'G1', facts: place }], operations: [{ ...EXTEND, params: checked }] }, CHECK), reactions: [{ policy: 'P1', calls: 'Loan.extend' }] }, [], [{ ...groups[0], facts: ['시작', '기한'] }]).filter((text) => /G1/.test(text)).join('\n'), part = PERIOD.fields[0].name;
  assert.match(two('Loan.period', 'Loan.period'), /stands at the same place/);
  assert.match(two('Loan.extend(checked) < Desk.check', 'Loan.extend(checked) < Desk.check'), /stands at the same place/);
  assert.equal(two(`Loan.period.${part}`, `Loan.extend(checked.${part}) < Desk.check`), '');
  assert.equal(two('Loan.status', 'Loan.status'), '', 'one state may tell two facts');
  assert.match(two('Loan.period.nothing', 'Loan.extend(checked.nothing) < Desk.check'), /has no part nothing[\s\S]*has no part nothing/);
  const named = settled({ models: [{ name: 'Loan', groups: [{ id: 'G1' }], operations: [{ name: 'extend', rules: ['INV-01.1', 'INV-77'] }] }] }, groups);
  assert.deepEqual(named.models[0].operations[0].rules, ['INV-01.1'], 'a rule only named in passing is no reason to send the message back');
});

test('a rule may be kept by the model of another context that holds the fact', () => {
  const task = modelTask(STORM, parts(), 'BIZ-01'), groups = [{ id: 'G1', about: '연장', rules: ['INV-01.1'], facts: ['연체'], kept_by: 'fact', breaks: '어긋난다' }, { id: 'G2', about: '횟수', rules: ['INV-01.2'], facts: ['횟수'], kept_by: 'fact', breaks: '어긋난다' }];
  const there = [{ biz: 'BIZ-02', name: '반납', context: 'other', models: [{ name: 'Counter', korean: '횟수', kind: 'aggregate', purpose: '횟수를 센다', fields: [{ name: 'count', type: 'Integer' }], operations: [operation('add', { does: '한 번만 늘린다' })] }, { ...PERIOD }] }], keepers = keepersOf(there);
  const reply = (by) => ({ models: LOANS({ ...LOAN, groups: [{ id: 'G1', facts: ['Loan.period'] }], operations: [{ ...EXTEND, judged: [] }] }), reactions: [{ policy: 'P1', calls: 'Loan.extend' }], actor_steps: [], kept_by_others: [{ rules: ['INV-01.2'], by }] });
  const found = (by) => modelProblems(task, settled(reply(by), groups), [], groups, { keepers }).join('\n');
  assert.equal(found('BIZ-02 Counter.add'), '');
  assert.match(found('BIZ-02 Counter.drop'), /kept_by_others: `by` names an operation/);
  const all = { ...reply('BIZ-02 Counter.add'), models: LOANS({ ...LOAN, groups: [{ id: 'G1', facts: ['Loan.period'] }], refers: [{ model: 'BIZ-02 Counter', why: '횟수를 묻는다' }], operations: [{ ...EXTEND, judged: [], steps: [] }] }), reactions: [{ policy: 'P1', calls: 'BIZ-02 Counter.add' }] };
  assert.equal(modelProblems(task, settled(all, groups), [], groups, { keepers }).join('\n'), '', 'the command, the policy and the reference go to that model too');
  assert.match(modelDocument([keptModel(task, all, 'library', groups, [], keepers)]), /`Counter\.add` \(BIZ-02 반납\)\n {2}- 커맨드: 이용자 — 연장을 요청한다/);
  assert.match(JSON.stringify(keeperInput(keepers)), /holds count; add"/);
  assert.match(JSON.stringify(keeperInput(keepers, keepers)), /count: Integer; add\(.*한 번만 늘린다/);
  const made = { ...keptModel(task, reply('BIZ-02 Counter.add'), 'library', groups, [], keepers) }, entries = [made, { ...there[0], reactions: [], actor_steps: [], elsewhere: {}, models: there[0].models.map((model) => ({ ...model, groups: [], operations: model.operations.map((item) => ({ ...item, rules: [], judged: [], steps: [], events: [] })) })) }];
  assert.deepEqual(reliedOn(entries, 'BIZ-02'), { 'Counter.add': ['INV-01.2 연장: 연장은 한 번만'] });
  assert.deepEqual([missingTypes(entries).filter((item) => /Counter/.test(item)), missingTypes([made]).filter((item) => /Counter/.test(item))], [[], ['BIZ-01: Counter.add']]);
  const document = modelDocument(entries);
  assert.match(document, /### 다른 업무의 모델이 지키는 규칙\n\n- `Counter\.add` \(BIZ-02 반납\)[\s\S]*### 다른 업무를 위해 지키는 규칙\n\n- `Counter\.add` \(BIZ-01 대출\)/);
  assert.match(designWithModels('', [made], 'p1'), /반납\(BIZ-02\)의 Counter\.add이 지킨다|INV-01/);
  assert.deepEqual(askedKeepers(made.reply, keepers).length, 1);
  const input = reviewInput(task, made.models, made.reply, { context: 'library', keepers });
  assert.deepEqual([input.kept_by_others.length, Object.keys(input.models_of_other_contexts)], [1, ['BIZ-02 반납']]);
  const answer = (kept) => reviewProblems(task, made.models, { kept, findings: [], from_elsewhere: [], unasked: [] }, null, made.reply, keepers).join();
  assert.equal(answer({ 'INV-01.1': 'Loan.extend', 'INV-01.2': 'BIZ-02 Counter.add' }), '');
  assert.match(answer({ 'INV-01.1': 'Loan.extend' }), /INV-01\.2 is neither/, 'what is left to another model is judged too');
});

test('a reader is told which parts of a shared model another activity gave', () => {
  const task = modelTask(STORM, parts(), 'BIZ-01'), reply = { models: LOANS({ ...LOAN, operations: [EXTEND] }) }, there = [{ name: 'Loan', biz: ['BIZ-02'], fields: [LOAN.fields[0], { name: 'closedAt', type: 'Instant' }], operations: [operation('close')] }];
  assert.deepEqual(reviewInput(task, reply.models, reply, { context: 'library', others: there }).given_by_others, { 'Loan (BIZ-02)': ['closedAt', 'close'] });
  assert.equal(reviewInput(task, reply.models, reply, { context: 'library' }).given_by_others, undefined);
});
