import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { UNFILLED, callerLocations, checkReview, callerLabels, recordsToFill, reviewResultTemplate, symbolFoundFor } from '../.harness/src/workflow/tactical-contract-review.mjs';

const start = (extra = {}) => ({ event: 'SubagentStart', agent_id: 'a', session_id: 's', contract_snapshot: 'x', required_ids: ['AS-19', 'AS-20'], requirement_ids: [], known_requirement_ids: [], checked_evidence: true, checked_paths: true, checked_procedures: true, unchangeable_ids: [], ...extra });
const entry = (id, extra = {}) => ({ id, result: 'ok', paths: ['a.py'], evidence: 'a.py:1', flow: [{ value: 'settings', from: 'step 1' }], ...extra });
const finding = (summary, extra = {}) => ({ category: 'blocking', owner_stage: 'tactical-design', summary, evidence: 'e', rationale: 'r', ...extra });
const run = (review, s = start(), mode = 'interface') => checkReview({ start: s, stop: { session_id: 's', provenance_verified: true, contract_snapshot: 'x', result: JSON.stringify({ traces: [], ...review }) }, ledger: true, mode });

test('valid flow and calls pass', () => {
  const r = run({ verdict: 'pass', findings: [], checked: [entry('AS-19', { calls: [{ at: 'D1:4 AS-20', match: 'yes' }] }), entry('AS-20')] }, start({ caller_labels: { 'AS-19': ['D1:4 AS-20'] } }));
  assert.equal(r.problem, undefined);
});

test('missing or malformed flow on an AS entry is invalid', () => {
  const { flow, ...bare } = entry('AS-19');
  assert.match(run({ verdict: 'pass', findings: [], checked: [bare, entry('AS-20')] }).problem, /AS-19 needs a non-empty flow/);
  assert.match(run({ verdict: 'pass', findings: [], checked: [entry('AS-19', { flow: [] }), entry('AS-20')] }).problem, /non-empty flow/);
  assert.match(run({ verdict: 'pass', findings: [], checked: [entry('AS-19', { flow: [{ value: 'x', from: '' }] }), entry('AS-20')] }).problem, /invalid flow item/);
  assert.doesNotMatch(run({ verdict: 'pass', findings: [], checked: [entry('AS-19', { flow: [{ value: 'public state', from: 'SessionRepository.find' }] }), entry('AS-20')] }).problem || '', /invalid flow item/);
});

test('ok with from none is invalid and gap needs a [C-FLOW] finding naming the id', () => {
  const none = { flow: [{ value: 'target ServiceSettings', from: 'none' }] };
  assert.match(run({ verdict: 'pass', findings: [], checked: [entry('AS-19', none), entry('AS-20')] }).problem, /marked ok but a flow value has from "none"/);
  assert.match(run({ verdict: 'revise', findings: [finding('unrelated problem')], checked: [entry('AS-19', { ...none, result: 'gap' }), entry('AS-20')] }).problem, /no blocking finding/);
  const ok = run({ verdict: 'revise', findings: [finding('[C-FLOW] AS-19 reads ServiceSettings no one produces')], checked: [entry('AS-19', { ...none, result: 'gap' }), entry('AS-20')] });
  assert.equal(ok.problem, undefined);
  assert.equal(ok.unresolvedFindings.length, 1);
});

test('blocking [C-FLOW] without a none record is downgraded to nonblocking', () => {
  const r = run({ verdict: 'revise', findings: [finding('[C-FLOW] AS-19 settings missing')], checked: [entry('AS-19'), entry('AS-20')] });
  assert.equal(r.problem, undefined);
  assert.equal(r.review.verdict, 'pass');
  assert.equal(r.review.findings[0].category, 'nonblocking');
  assert.match(r.review.findings[0].rationale, /no procedure record/);
});

test('calls must cover every caller label; no needs a [C-CALL] finding and cannot be ok', () => {
  const s = start({ caller_labels: { 'AS-19': ['D1:4 AS-20', 'D1:9 AS-21'] } });
  assert.match(run({ verdict: 'pass', findings: [], checked: [entry('AS-19'), entry('AS-20')] }, s).problem, /needs calls/);
  assert.match(run({ verdict: 'pass', findings: [], checked: [entry('AS-19', { calls: [{ at: 'D1:4 AS-20', match: 'yes' }] }), entry('AS-20')] }, s).problem, /do not cover D1:9 AS-21/);
  const no = [{ at: 'D1:4 AS-20', match: 'no: passes id not name' }, { at: 'D1:9 AS-21', match: 'yes' }];
  assert.match(run({ verdict: 'pass', findings: [], checked: [entry('AS-19', { calls: no }), entry('AS-20')] }, s).problem, /marked ok but a call has match "no"/);
  assert.match(run({ verdict: 'revise', findings: [finding('unrelated problem')], checked: [entry('AS-19', { calls: no, result: 'gap' }), entry('AS-20')] }, s).problem, /no blocking finding/);
  assert.equal(run({ verdict: 'revise', findings: [finding('[C-CALL] AS-19 receives id, not name')], checked: [entry('AS-19', { calls: no, result: 'gap' }), entry('AS-20')] }, s).problem, undefined);
});

test('unchanged entries are exempt', () => {
  const r = run({ verdict: 'pass', findings: [], checked: [{ id: 'AS-19', result: 'unchanged', paths: [], evidence: 'same' }, entry('AS-20')] }, start({ scope_mode: 'incremental', unchangeable_ids: ['AS-19'] }));
  assert.equal(r.problem, undefined);
});

test('interface blocking on a tactical-design owner naming only design-passed unchanged ids is downgraded', () => {
  const s = start({ design_passed_ids: ['AS-19'] });
  const checked = [entry('AS-19'), entry('AS-20')];
  const r = run({ verdict: 'revise', findings: [finding('AS-19 contradicts the port', { evidence: 'AS-19 row' })], checked }, s, 'interface');
  assert.equal(r.review.findings[0].category, 'nonblocking');
  assert.match(r.review.findings[0].rationale, /passed tactical-design review, unchanged/);
  const kept = run({ verdict: 'revise', findings: [finding('AS-19 contradicts the port'), finding('AS-19 vs interface doc', { owner_stage: 'interface' })], checked: [entry('AS-19', { result: 'gap' }), entry('AS-20')] }, s, 'interface');
  assert.equal(kept.review.findings[1].category, 'blocking');
  const other = run({ verdict: 'revise', findings: [finding('AS-20 broken')], checked: [entry('AS-19'), entry('AS-20', { result: 'gap' })] }, s, 'interface');
  assert.equal(other.review.findings[0].category, 'blocking');
});

test('callerLabels matches the assignment labels', () => {
  assert.deepEqual(callerLabels({ 'AS-19': [{ path: '/a', line: 4, caller_id: 'AS-20' }, { path: '/b', line: 2, caller_id: 'P1' }] }), { 'AS-19': ['D1:4 AS-20', 'D2:2 P1'] });
});

const start2 = (extra = {}) => start({ checked_procedures: 2, ...extra });
const entry2 = (id, extra = {}) => entry(id, { state: [{ change: 'status->CLOSED', by: 'Order.close' }], failures: [{ port: 'PaymentPort.charge', handled: 'Declined keeps OPEN d.md:8' }], ...extra });
const pass2 = (checked, s = start2()) => run({ verdict: 'pass', findings: [], checked }, s);

test('v2 valid records pass; v1 starts ignore the new fields', () => {
  assert.equal(pass2([entry2('AS-19'), entry2('AS-20', { state: [], failures: [] })]).problem, undefined);
  assert.equal(run({ verdict: 'pass', findings: [], checked: [entry('AS-19'), entry('AS-20')] }).problem, undefined);
});

for (const [field, tag, none, bad] of [
  ['state', 'C-STATE', { state: [{ change: 'x', by: 'none' }] }, { state: [{ change: 'x', by: 'somewhere' }] }],
  ['failures', 'C-FAIL', { failures: [{ port: 'P.f', handled: 'none' }] }, { failures: [{ port: 'P.f' }] }],
]) {
  test(`${tag}: missing, malformed, none`, () => {
    const { [field]: _gone, ...bare } = entry2('AS-19');
    assert.match(pass2([bare, entry2('AS-20')]).problem, new RegExp(`AS-19 needs ${field}`));
    assert.match(pass2([entry2('AS-19', bad), entry2('AS-20')]).problem, new RegExp(`invalid ${field} item`));
    assert.match(pass2([entry2('AS-19', none), entry2('AS-20')]).problem, /marked ok but/);
    assert.match(run({ verdict: 'revise', findings: [finding('unrelated')], checked: [entry2('AS-19', { ...none, result: 'gap' }), entry2('AS-20')] }, start2()).problem, /no blocking finding/);
    const ok = run({ verdict: 'revise', findings: [finding(`[${tag}] AS-19 gap`)], checked: [entry2('AS-19', { ...none, result: 'gap' }), entry2('AS-20')] }, start2());
    assert.equal(ok.problem, undefined);
    const down = run({ verdict: 'revise', findings: [finding(`[${tag}] AS-19 gap`)], checked: [entry2('AS-19'), entry2('AS-20')] }, start2());
    assert.equal(down.review.findings[0].category, 'nonblocking');
    assert.match(down.review.findings[0].rationale, /no procedure record/);
  });
}

test('C-EXISTING: required with symbol_facts, path invalid for found [], missing needs finding', () => {
  const s = start2({ symbol_found: { 'AS-19': { 'SettingsRepository': ['src/r.py:3'] }, 'AS-20': { 'Gone.run': [] } } });
  const mk = (a, b, extra) => [entry2('AS-19', a), entry2('AS-20', b)].map((e) => ({ ...e, ...extra?.[e.id] }));
  assert.match(pass2(mk({}, {}), s).problem, /AS-19 needs existing/);
  const good = { existing: [{ symbol: 'SettingsRepository', found: 'src/r.py:3' }] };
  assert.match(pass2(mk(good, { existing: [{ symbol: 'Gone.run', found: 'src/g.py:1' }] }), s).problem, /invalid existing item/);
  assert.equal(pass2(mk(good, { existing: [{ symbol: 'Gone.run', found: 'new' }] }), s).problem, undefined);
  const missing = { existing: [{ symbol: 'Gone.run', found: 'missing' }] };
  assert.match(pass2(mk(good, missing), s).problem, /marked ok but/);
  assert.match(run({ verdict: 'revise', findings: [finding('x')], checked: mk(good, { ...missing, result: 'gap' }) }, s).problem, /no blocking finding/);
  assert.equal(run({ verdict: 'revise', findings: [finding('[C-EXISTING] AS-20 Gone.run absent')], checked: mk(good, { ...missing, result: 'gap' }) }, s).problem, undefined);
});

test('v2 unchanged entries are exempt', () => {
  const r = pass2([{ id: 'AS-19', result: 'unchanged', paths: [], evidence: 'same' }, entry2('AS-20')], start2({ scope_mode: 'incremental', unchangeable_ids: ['AS-19'] }));
  assert.equal(r.problem, undefined);
});

const asg = {
  required_ids: ['AS-19', 'AS-20', 'SettingsRepository'],
  caller_locations: { 'AS-19': [{ path: '/a.md', line: 4, caller_id: 'AS-20' }, { path: '/b.md', line: 2, caller_id: 'AS-21' }], 'SettingsRepository': [{ path: '/a.md', line: 9, caller_id: 'AS-19' }] },
  symbol_facts: [{ symbol: 'SettingsRepository', found: ['src/r.py:3'] }],
};
const startOf = () => start2({ required_ids: asg.required_ids, caller_labels: callerLabels(asg.caller_locations), symbol_found: symbolFoundFor(asg) });
const fromSkeleton = (skip) => asg.required_ids.map((id) => {
  const labels = callerLabels(asg.caller_locations)[id] || [];
  const e = entry2(id, labels.length ? { calls: labels.map((at) => ({ at, match: 'yes' })) } : {});
  if (id === 'SettingsRepository') { delete e.flow; delete e.state; delete e.failures; e.existing = [{ symbol: 'SettingsRepository', found: 'src/r.py:3' }]; }
  if (skip && skip[0] === id) delete e[skip[1]];
  return e;
});

test('records skeleton lists exactly what the validator requires', () => {
  const text = recordsToFill(asg);
  assert.match(text, /AS-19: flow, state, failures; calls D1:4 AS-20 \| D2:2 AS-21/);
  assert.match(text, /AS-20: flow, state, failures/);
  assert.match(text, /SettingsRepository: calls D1:9 AS-19; existing SettingsRepository/);
  assert.equal(pass2(fromSkeleton(), startOf()).problem, undefined);
  for (const drop of [['AS-19', 'flow'], ['AS-19', 'state'], ['AS-19', 'failures'], ['AS-19', 'calls'], ['AS-20', 'flow'], ['SettingsRepository', 'calls'], ['SettingsRepository', 'existing']]) {
    assert.ok(pass2(fromSkeleton(drop), startOf()).problem, `dropping ${drop} must fail`);
  }
});

test('rejection lists every problem at once', () => {
  const checked = fromSkeleton(['AS-19', 'flow']).map((e) => (e.id === 'AS-20' ? (({ state, ...r }) => r)(e) : e)).map((e) => (e.id === 'SettingsRepository' ? (({ calls, ...r }) => r)(e) : e));
  const problem = pass2(checked, startOf()).problem;
  assert.match(problem, /AS-19 needs a non-empty flow/);
  assert.match(problem, /AS-20 needs state/);
  assert.match(problem, /SettingsRepository needs calls/);
});

test('a by in the project language and an n/a call pass', () => {
  assert.equal(pass2([entry2('AS-19', { state: [{ change: '근거 기록', by: 'RuntimeTurn.근거판정기록 / RuntimeTurnRepository.save (T1)' }] }), entry2('AS-20')]).problem, undefined);
  const s = start({ caller_labels: { 'AS-19': ['D1:4 AS-20', 'D2:7 DocumentPort'] } });
  const calls = [{ at: 'D1:4 AS-20', match: 'yes' }, { at: 'D2:7 DocumentPort', match: 'n/a: the port row only declares what AS-19 uses' }];
  assert.equal(run({ verdict: 'pass', findings: [], checked: [entry('AS-19', { calls }), entry('AS-20')] }, s).problem, undefined);
  assert.match(run({ verdict: 'pass', findings: [], checked: [entry('AS-19', { calls: [calls[0], { at: 'D2:7 DocumentPort', match: 'n/a' }] }), entry('AS-20')] }, s).problem, /invalid calls item/);
});

test('a requirement, rule or prose line that mentions an id is not its caller', async () => {
  const { mkdtempSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { callerLocations } = await import('../.harness/src/workflow/tactical-contract-review.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'callers-'));
  writeFileSync(join(dir, 'd.md'), ['| AS-02 | 검색 | x |', '| BIZ-02 | AS-02 가 답한다 |', '평가 자료 승인은 AS-02 결과를 본다', '| AS-07 | AS-02 를 부른다 |', '| SearchPort | AS-02 가 쓴다 |'].join('\n'));
  const out = await callerLocations({ documents: { d: join(dir, 'd.md') }, ids: ['AS-02'] });
  assert.deepEqual(out['AS-02'].map((c) => c.caller_id), ['AS-07']);
});

test('a by may list several methods', () => {
  assert.equal(pass2([entry2('AS-19', { state: [{ change: 'x', by: 'RulebookIndexRepository.publish, RulebookRegistrationRepository.completePreparation, CatalogPreparationOutbox.append' }] }), entry2('AS-20')]).problem, undefined);
  assert.equal(pass2([entry2('AS-19', { state: [{ change: 'x', by: 'Run.시작; Run.완료' }] }), entry2('AS-20')]).problem, undefined);
  assert.equal(pass2([entry2('AS-19', { state: [{ change: 'x', by: '평가 자료.원문대조승인 / EvaluationCaseRepository.save' }] }), entry2('AS-20')]).problem, undefined);
  assert.match(pass2([entry2('AS-19', { state: [{ change: 'x', by: 'somewhere' }] }), entry2('AS-20')]).problem, /invalid state item/);
});

test('row ids, method steps, bare D refs and a noted yes are accepted and normalized', () => {
  const s = start({ caller_labels: { 'AS-19': ['D1:102 DocumentPort'] } });
  const state = ['AS-25.recoverInterruptedPreparation', 'AS-25', 'step retryFailedPreparation 3-4', 'D1:102'].map((by) => ({ change: 'x', by }));
  const calls = [{ at: 'D1:102', match: 'yes: the input is passed' }];
  const out = pass2([entry2('AS-19', { state, calls }), entry2('AS-20', { flow: [{ value: 'v', from: 'AS-25.복구' }] })], start2({ caller_labels: s.caller_labels }));
  assert.equal(out.problem, undefined);
  assert.deepEqual(out.review.checked[0].calls, [{ at: 'D1:102 DocumentPort', match: 'yes' }]);
});

test('every invalid item of every row and the missing ids are listed at once', () => {
  const problem = pass2([entry2('AS-19', { state: [{ change: 'x', by: 'somewhere' }, { change: 'y', by: 'in the service' }, { change: 'z', by: '' }] })]).problem;
  for (const text of ['somewhere', 'in the service', '"change":"z"', 'missing ids AS-20']) assert.ok(problem.includes(text), text);
});

const prefilled = (s) => ({ ...s, result_template: 'digest' });
const filled = () => ({ verdict: 'pass', findings: [], checked: [entry('AS-19', { calls: [{ at: 'D1:4 AS-20', match: 'yes' }] }), entry('AS-20')], traces: [] });

test('the template holds every demanded slot and prefills no judgement', () => {
  const s = start({ required_ids: ['AS-19', 'P'], requirement_ids: ['BIZ-01'], caller_labels: { 'AS-19': ['D1:4 AS-20'] }, checked_procedures: 2, symbol_found: { P: { 'P.save': ['src/P.java:3'], 'P.drop': [] } } });
  const t = JSON.parse(reviewResultTemplate(s));
  assert.equal(t.verdict, UNFILLED);
  assert.deepEqual(t.findings, []);
  assert.deepEqual(t.checked[0], { id: 'AS-19', result: UNFILLED, evidence: UNFILLED, paths: [UNFILLED], flow: [{ value: UNFILLED, from: UNFILLED }], state: [{ change: UNFILLED, by: UNFILLED }], failures: [{ port: UNFILLED, handled: UNFILLED }], calls: [{ at: 'D1:4 AS-20', match: UNFILLED }] });
  assert.deepEqual(t.checked[1].existing, [{ symbol: 'P.save', found: 'src/P.java:3' }, { symbol: 'P.drop', found: UNFILLED }]);
  assert.deepEqual(t.traces, [{ requirement_id: 'BIZ-01', path: UNFILLED, evidence: UNFILLED }]);
});

test('an untouched or partly filled template is rejected with every unfilled id listed once', () => {
  const s = prefilled(start({ requirement_ids: ['BIZ-01'], caller_labels: { 'AS-19': ['D1:4 AS-20'] } }));
  const check = (review) => checkReview({ start: s, stop: { session_id: 's', provenance_verified: true, contract_snapshot: 'x', result: JSON.stringify(review) }, ledger: true, mode: 'design' });
  const template = JSON.parse(reviewResultTemplate(s));
  const untouched = check(template);
  assert.equal(untouched.reason, 'INCOMPLETE');
  for (const head of ['verdict:', 'AS-19:', 'AS-20:', 'BIZ-01:']) assert.equal(untouched.detail.split('\n').filter((line) => line.startsWith(head)).length, 1, head);
  assert.doesNotMatch(untouched.detail, /Run a fresh reviewer/);
  assert.match(untouched.problem, /Run a fresh reviewer again\.$/);
  const partly = check({ ...filled(), checked: [filled().checked[0], template.checked[1]], traces: [{ requirement_id: 'BIZ-01', path: 'a -> b', evidence: 'a.py:1' }] });
  assert.match(partly.detail, /AS-20: unfilled result, evidence/);
  assert.doesNotMatch(partly.detail, /AS-19|BIZ-01|missing/);
  const skipped = check({ ...filled(), checked: [filled().checked[0], { ...template.checked[1], result: 'unverified', evidence: 'not read', paths: [] }], traces: [{ requirement_id: 'BIZ-01', path: 'a -> b', evidence: 'a.py:1' }] });
  assert.equal(skipped.problem, undefined);
});

test('pass with a blocking finding becomes revise; revise is never turned into pass', () => {
  const r = run({ verdict: 'pass', findings: [finding('AS-19 broken')], checked: [entry('AS-19'), entry('AS-20')] });
  assert.equal(r.review.verdict, 'revise');
  assert.match(run({ verdict: 'revise', findings: [], checked: [entry('AS-19'), entry('AS-20')] }).problem, /inconsistent/);
});

test('arrays, extra keys and source paths without a line are accepted, and every problem is listed at once', () => {
  const s = start({ checked_procedures: 2, caller_labels: { 'AS-19': ['D1:4 AS-20'] }, symbol_found: { 'AS-20': { 'P.save': ['src/a/P.java:3'] } } });
  const more = { state: [['save', 'src/a/P.java']], failures: [{ port: 'none', handled: 'none needed', note: 'x' }] };
  const checked = [entry('AS-19', { ...more, flow: [['v', 'input']], calls: [['D1:4 AS-20', 'yes']] }), entry('AS-20', { ...more, existing: [{ symbol: 'P.save', found: 'a/P.java' }] })];
  const r = run({ verdict: 'pass', findings: [], checked }, s);
  assert.doesNotMatch(r.problem || '', /invalid (flow|state|calls|existing)|do not cover/);
  assert.equal(JSON.parse(JSON.stringify(checked)).length, 2);
  const bad = run({ verdict: 'pass', findings: [], checked: [entry('AS-19', { flow: [] })] }, start({ requirement_ids: ['BIZ-01'] })).detail;
  assert.match(bad, /AS-19 needs a non-empty flow/);
  assert.match(bad, /missing ids AS-20/);
  assert.match(bad, /missing end-to-end traces for BIZ-01/);
});

test('a port row without an id token is not listed as its own caller, and old labels still validate', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'callers-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const design = join(dir, 'd.md');
  await writeFile(design, '| SearchPort | find() |\n| UsePort | calls SearchPort |\n');
  const found = await callerLocations({ documents: { design }, ids: ['SearchPort'] });
  assert.deepEqual(found.SearchPort.map((c) => c.caller_id), ['UsePort']);
  const old = run({ verdict: 'pass', findings: [], checked: [entry('AS-19', { calls: [{ at: 'D1:1 AS-19', match: 'yes' }] }), entry('AS-20')] }, start({ caller_labels: { 'AS-19': ['D1:1 AS-19'] } }));
  assert.equal(old.problem, undefined);
});

test('a revise whose only tagged finding has no record says which finding was downgraded', () => {
  const r = run({ verdict: 'revise', findings: [finding('[C-EXISTING] AS-19 cannot be reused')], checked: [entry2('AS-19', { result: 'gap' }), entry2('AS-20')] }, start2());
  assert.match(r.problem, /"\[C-EXISTING\] AS-19 cannot be reused" counts as nonblocking/);
});
