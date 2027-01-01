import assert from 'node:assert/strict';
import test from 'node:test';
import { aggregateDocument, aggregateInput, aggregateProblems, changedActivities, contextFacts, mergedDecision, modelChanges, readingProblems, stillOpen, tidied } from '../.harness/src/workflow/aggregate-design.mjs';

const rule = (ref, line) => ({ ref, rule: ref.split('.')[0], title: '대출', line });
const operation = (name, rules, steps, events = []) => ({ name, params: [{ name: 'at', type: 'Instant' }], returns: 'void', does: name, rules, judged: [], steps: steps.map((command) => ({ actor: '이용자', command })), events });
const model = (name, korean, operations, more = {}) => ({ name, korean, kind: 'aggregate', purpose: `${korean}을 지킨다`, fields: [{ name: 'items', type: 'List<String>', means: '목록' }], groups: [], operations, ...more });
const ENTRIES = [
  { biz: 'BIZ-01', name: '대출', context: 'library', reactions: [], models: [model('Loan', '대출', [operation('extend', [rule('INV-01.1', '한 번만 연장')], ['연장한다'], ['연장됨']), operation('close', [rule('INV-01.2', '반납하면 끝')], ['반납한다'])]), model('Extension', '연장 기록', [operation('add', [rule('INV-01.3', '연장 횟수 보존')], ['연장한다'])])] },
  { biz: 'BIZ-02', name: '알림', context: 'library', reactions: [], models: [model('Notice', '알림', [operation('send', [rule('INV-02.1', '한 번만 알림')], ['반납한다'])]), model('DueCheck', '기한 확인', [operation('check', [rule('INV-02.2', '기한 비교')], ['확인한다'])])] },
];
const facts = contextFacts(ENTRIES);
const GOOD = { aggregates: [
  { name: 'Loan', holds: ['Extension'], together: [{ rules: ['INV-01.1', 'INV-01.3'], why: '따로 저장되면 두 번 연장된다' }], at_once: '먼저 저장된 쪽이 남는다' },
  { name: 'Notice', together: [{ rules: ['INV-02.1'], why: '두 번 알린다' }], at_once: '하나씩 보낸다' }],
others: [{ name: 'DueCheck', becomes: 'service', why: '비교만 한다' }], between: [{ from: 'Loan.close', to: 'Notice.send', when: 'later', meanwhile: '잠시 뒤 알린다' }] };
const found = (change) => aggregateProblems(facts, { ...GOOD, ...change }).join('\n');

test('the input says which commands change several aggregates', () => {
  const input = aggregateInput('library', ENTRIES, facts);
  assert.deepEqual(input.touch_several_aggregates, ['이용자: 연장한다', '이용자: 반납한다']);
  assert.match(input.commands.join('\n'), /연장한다 → Loan\.extend, Extension\.add → 연장됨/);
  assert.equal(input.rules['INV-01.1'], '대출: 한 번만 연장');
});

test('every aggregate has a place and a rule that joins it, and no command changes two without saying how', () => {
  assert.equal(found({}), '');
  assert.match(found({ others: [] }), /DueCheck is placed 0 times/);
  assert.match(found({ aggregates: [{ ...GOOD.aggregates[0], together: [] }, GOOD.aggregates[1]] }), /Without any it is no aggregate/);
  assert.match(found({ aggregates: [{ ...GOOD.aggregates[0], together: [{ rules: ['INV-01.1'], why: '이유' }] }, GOOD.aggregates[1]] }), /Loan joins Extension, but no entry of `together` has a rule of it/);
  assert.match(found({ aggregates: [{ ...GOOD.aggregates[0], together: [{ rules: ['INV-02.1', 'INV-01.3'], why: '이유' }] }, GOOD.aggregates[1]] }), /INV-02\.1 is kept by Notice\.send, which is not in it/);
  assert.match(found({ between: [] }), /"이용자: 반납한다" changes Loan, Notice/);
  assert.match(found({ between: [{ ...GOOD.between[0], when: 'same' }] }), /only when a rule asks for it/);
  assert.match(found({ between: [{ ...GOOD.between[0], from: 'Loan.gone' }] }), /there is no Loan\.gone/);
  const apart = [{ ...GOOD.aggregates[0], holds: [] , together: [{ rules: ['INV-01.1'], why: '이유' }] }, { name: 'Record', korean: '기록', takes: ['Extension.add', 'Extension.items'], holds: [], together: [{ rules: ['INV-01.3'], why: '이유' }], at_once: '하나씩' }, GOOD.aggregates[1]];
  assert.match(found({ aggregates: apart }), /Extension is placed 0 times[\s\S]*"이용자: 연장한다" changes Loan, Record/);
});

test('a correction changes only what it names', () => {
  const merged = mergedDecision(GOOD, { changed: { between: [{ ...GOOD.between[0], meanwhile: '실패하면 다시 보낸다' }], others: [{ name: 'Notice', becomes: 'service', why: '보내기만 한다' }] }, removed: ['Notice'], answers: [{ finding: 'F1', how: '뺐다' }] });
  assert.deepEqual([merged.aggregates.map((item) => item.name), merged.others.map((item) => item.name), merged.between[0].meanwhile, merged.answers.length], [['Loan'], ['DueCheck', 'Notice'], '실패하면 다시 보낸다', 1]);
});

test('a reader finds broken rules once and then looks only at those', () => {
  const first = { findings: [{ rules: ['INV-01.1'], at: 'Loan', case: '두 번', needs: '묶는다' }] };
  assert.deepEqual(readingProblems(facts, first), []);
  assert.match(readingProblems(facts, { findings: [{ rules: ['INV-99'], case: 'x', needs: 'y' }] }).join(), /ids of rules/);
  const open = stillOpen(first);
  assert.match(readingProblems(facts, { findings: [] }, open).join(), /misses F1/);
  assert.deepEqual(stillOpen({ findings: [{ id: 'F1', closed: true }], broken: [{ rules: ['INV-02.1'], case: 'a', needs: 'b' }] }, open, 1).map((item) => item.id), ['F2']);
});

test('the models of an activity are told only what changes for them, and the user sees it', () => {
  assert.match(modelChanges(ENTRIES, facts, GOOD, 'BIZ-01'), /Extension을\(를\) Loan 하나로 합쳐/);
  assert.doesNotMatch(modelChanges(ENTRIES, facts, GOOD, 'BIZ-01'), /DueCheck/);
  assert.match(modelChanges(ENTRIES, facts, GOOD, 'BIZ-02'), /DueCheck은\(는\) aggregate가 아니라 상태 없는 service/);
  assert.deepEqual(changedActivities(ENTRIES, facts, GOOD), ['BIZ-01', 'BIZ-02']);
  const text = aggregateDocument([{ context: 'library', entries: ENTRIES, facts, decision: GOOD, open: [] }]);
  assert.match(text, /어그리거트 4개 → 2개[\s\S]*\*\*합침\*\*: 연장 기록 \(Extension\) → 대출 \(Loan\)[\s\S]*\*\*어그리거트 아님\*\*: 기한 확인 \(DueCheck\) → 상태 없는 서비스/);
  assert.match(text, /INV-01\.3 대출: 연장 횟수 보존[\s\S]*- 이용자: 연장한다 → 연장됨[\s\S]*`Loan\.close` → `Notice\.send`: \*\*나중에 이어서\*\*/);
});

test('what can be meant one way only is put right without asking again', () => {
  const loan = { ...GOOD.aggregates[0], together: [{ rules: ['INV-01.1', 'INV-01.3', 'INV-02.1'], why: '이유' }] };
  const done = tidied(facts, { ...GOOD, aggregates: [loan, GOOD.aggregates[1]], between: [...GOOD.between, { from: 'Loan.add', to: 'Notice.send', when: 'later', meanwhile: '잠시 뒤' }, { from: 'Loan.extend', to: 'Extension.add', when: 'same', meanwhile: '한 번에' }] });
  assert.deepEqual(done.aggregates[0].together[0].rules, ['INV-01.1', 'INV-01.3'], 'a rule another one keeps goes');
  assert.deepEqual(done.between.map((item) => item.from), ['Loan.close', 'Extension.add'], 'the name inside is found, a link within one aggregate goes');
  assert.match(tidied(facts, { ...GOOD, aggregates: [{ ...loan, together: [{ rules: ['INV-02.1'], why: '이유' }] }] }).aggregates[0].together[0].rules.join(), /INV-02\.1/, 'an entry that would be empty stays for the check');
});
