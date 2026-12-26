import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { designRuleReplyProblems, designRuleProblemText, missingDesignRules, ruleLineRanges, designRuleRejection, designRules, designRuleStatus, designRuleLine, recordDesignRuleReview, ruleShards, startDesignRuleReview } from '../.harness/src/workflow/design-rule-check.mjs';
import { ownedFinding } from '../.harness/src/workflow/plan-ticket-review.mjs';

const REQUIREMENTS = '- EX-11 [SC-06] a failed search makes the whole question unavailable\n- EX-12 [SC-06] missing evidence is recorded\n- INV-01 only an admin runs it\n- INV-99 never cited\n';
const DESIGN = '| rule | place |\n|---|---|\n| EX-11 only that question and condition is unavailable | Run.mark |\n| EX-12 missing evidence is recorded | Run.mark |\n| INV-01 admin only | Run.start |\n| AS-11 | evaluate: every condition of the question is unavailable (EX-11) |\n';
const DESIGN_PATH = 'docs/specs/set/tactical-design.md';
const setup = async (t, design = DESIGN) => {
  const root = await mkdtemp(join(tmpdir(), 'design-rule-check-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q', root]);
  for (const dir of ['docs/specs/set', '.codex', '.harness', '.io/runtime/executions/e1', '.io/runtime/executions/e2']) await mkdir(join(root, dir), { recursive: true });
  await writeFile(join(root, 'docs/specs/set/requirements.md'), REQUIREMENTS);
  await writeFile(join(root, DESIGN_PATH), design);
  return root;
};
const ids = (rules) => rules.map((rule) => rule.id);
const run = { planSetId: 'set', executionId: 'e1' };
const start = (root, agentId, executionId = 'e1') => startDesignRuleReview({ root, session: join(root, '.io'), planSetId: 'set', executionId, agentId });
const notes = (started, conflicts) => Object.entries(started.fields.rule_statements).map(([id, keys]) => ({ id, says: Object.fromEntries(keys.map((key) => [key, 'noted'])), differs: [], verdict: conflicts.some((item) => item.id === id) ? 'conflict' : 'same' }));
const stop = async (root, started, agentId, conflicts, executionId = 'e1') => { await appendFile(join(root, '.io/runtime/executions', executionId, 'subagents.jsonl'), `${JSON.stringify({ event: 'SubagentStop', agent_id: agentId })}\n`); return stopped(root, started, agentId, conflicts, executionId); };
const stopped = (root, started, agentId, conflicts, executionId = 'e1') => recordDesignRuleReview({ root, planSetId: 'set', executionId, agentId, start: started.fields, resultText: typeof conflicts === 'string' ? conflicts : JSON.stringify({ rules: notes(started, conflicts), conflicts }) });
const statement = (quote) => ({ path: DESIGN_PATH, owner_stage: 'tactical-design', ref: 'row', quote });
const EX11 = { id: 'EX-11', kind: 'contradiction', statements: [statement('only that question and condition is unavailable'), statement('every condition of the question is unavailable (EX-11)')], recorded_decision: null, user_decision_needed: false, options: [] };

test('every design statement of a rule is collected next to its requirement', () => {
  const rules = designRules({ requirements: REQUIREMENTS, design: DESIGN });
  assert.deepEqual(ids(rules), ['EX-11', 'EX-12', 'INV-01']);
  assert.deepEqual(rules[0].statements.map((item) => item.line), [3, 6]);
  assert.equal(designRules({ requirements: '- EX-1 a\n', design: 'EX-11 b\n' }).length, 0);
});

test('a long row gives the sentences around the rule only, and a change elsewhere in the row keeps the digest', () => {
  const row = (tail) => `| AS-11 | ${'Filler sentence here. '.repeat(60)}Before it. The whole question fails (EX-11). After it. ${'Other text. '.repeat(40)}${tail} |\n`;
  const [first] = designRules({ requirements: REQUIREMENTS, design: row('x') });
  assert.match(first.statements[0].text, /The whole question fails \(EX-11\)\. After it\./);
  assert.ok(first.statements[0].text.length < 200);
  assert.equal(designRules({ requirements: REQUIREMENTS, design: row('y') })[0].digest, first.digest);
});

test('unchecked rules stop the design, and an empty result checks all assigned rules', async (t) => {
  const root = await setup(t);
  const rejection = await designRuleRejection({ root, ...run });
  assert.equal(rejection.gate, 'design_rule_check');
  assert.equal(rejection.errors[0].code, 'DESIGN_RULES_UNCHECKED');
  assert.match(rejection.instruction, /start 1 fresh design_consistency_reviewer helper /);
  const started = await start(root, 'a');
  assert.match(started.context, /only that question and condition[\s\S]*every condition of the question/);
  assert.equal(await stop(root, started, 'a', []), true);
  assert.equal(await designRuleRejection({ root, ...run }), null);
  assert.equal(await designRuleRejection({ root, planSetId: 'set', executionId: 'e2' }), null, 'results carry to the next execution');
  assert.match((await start(root, 'b')).context, /do not review anything/);
});

test('a conflict is reported with both quotes, and after the fix only the changed rule is judged again', async (t) => {
  const root = await setup(t);
  await stop(root, await start(root, 'a'), 'a', [EX11]);
  const rejection = await designRuleRejection({ root, ...run });
  assert.deepEqual(rejection.errors.map((item) => item.id), ['EX-11']);
  assert.match(rejection.errors[0].message, /only that question and condition[\s\S]*every condition of the question/);
  assert.ok(rejection.errors[0].message.length <= 500 && rejection.instruction.length <= 900, `${rejection.instruction.length}`);
  assert.match(await designRuleLine({ root, ...run }), /EX-11/);
  await writeFile(join(root, DESIGN_PATH), DESIGN.replace('only that question and condition', 'the whole question'));
  assert.deepEqual(ids((await designRuleStatus({ root, ...run })).pending), ['EX-11']);
  const again = await start(root, 'b');
  assert.deepEqual(again.fields.rule_ids, ['EX-11']);
  await stop(root, again, 'b', []);
  assert.equal(await designRuleRejection({ root, ...run }), null);
});

test('a second opinion can lift a conflict; two opinions stand until the text changes', async (t) => {
  const root = await setup(t);
  await stop(root, await start(root, 'a'), 'a', [EX11]);
  const second = await start(root, 'b');
  assert.deepEqual(second.fields.rule_ids, ['EX-11']);
  await stop(root, second, 'b', [EX11]);
  assert.deepEqual((await start(root, 'c')).fields.rule_ids, []);
  assert.ok(await designRuleRejection({ root, ...run }));
  const other = await setup(t);
  await stop(other, await start(other, 'a'), 'a', [EX11]);
  await stop(other, await start(other, 'b'), 'b', []);
  assert.equal(await designRuleRejection({ root: other, ...run }), null);
});

test('a rule that conflicts after three edited versions, or whose reviews are unusable three times, no longer blocks', async (t) => {
  const root = await setup(t);
  for (const n of [1, 2, 3]) {
    const design = DESIGN.replace('Run.mark', `Run.mark${n}`).replace('EX-11 only', `EX-11 v${n} only`);
    await writeFile(join(root, DESIGN_PATH), design);
    await stop(root, await start(root, `a${n}`), `a${n}`, [EX11]);
    assert.equal(Boolean(await designRuleRejection({ root, ...run })), n < 3);
  }
  const broken = await setup(t);
  for (const n of [1, 2, 3]) {
    assert.ok(await designRuleRejection({ root: broken, ...run }));
    assert.equal(await stop(broken, await start(broken, `b${n}`), `b${n}`, 'no json'), false);
  }
  assert.equal(await designRuleRejection({ root: broken, ...run }), null);
});

test('an invented quote does not count as a conflict and does not count as checked', async (t) => {
  const root = await setup(t);
  await stop(root, await start(root, 'a'), 'a', [{ ...EX11, statements: [statement('not in the design'), EX11.statements[1]] }]);
  assert.deepEqual(ids((await designRuleStatus({ root, ...run })).pending), ['EX-11']);
});

test('parallel reviewers get different shares, also when one starts after another ended', async (t) => {
  const requirements = Array.from({ length: 60 }, (_, i) => `- INV-${i + 1} rule ${i + 1}`).join('\n');
  const design = Array.from({ length: 60 }, (_, i) => `| INV-${i + 1} stated | x |`).join('\n');
  const root = await setup(t, design);
  await writeFile(join(root, 'docs/specs/set/requirements.md'), requirements);
  assert.deepEqual(ruleShards((await designRuleStatus({ root, ...run })).pending).map((ids_) => ids_.length), [25, 25, 10]);
  const [a, b] = await Promise.all([start(root, 'a'), start(root, 'b')]);
  await stop(root, a, 'a', []); await stop(root, b, 'b', []);
  const c = await start(root, 'c');
  await stop(root, c, 'c', 'broken');
  const d = await start(root, 'd');
  assert.deepEqual(d.fields.rule_ids, c.fields.rule_ids, 'the lost share is handed out again');
  await stop(root, d, 'd', []);
  assert.equal(new Set([a, b, d].flatMap((item) => item.fields.rule_ids)).size, 60);
  assert.equal(await designRuleRejection({ root, ...run }), null);
  assert.ok(JSON.parse(await readFile(join(root, '.io/runtime/reviews/design-rules-set/INV-1.json'), 'utf8')).digest);
});

test('quotes of documents that disagree give the finding to the design whatever stage the reviewer wrote', () => {
  const texts = { 'docs/specs/set/requirements.md': { owner: 'requirements', text: 'the whole question fails' }, [DESIGN_PATH]: { owner: 'tactical-design', text: 'only the condition fails' }, 'docs/implementation/set/data.md': { owner: 'tactical-data', text: 'every condition fails' } };
  const finding = (...quotes) => ({ ticket: 'a', severity: 'major', description: 'd owner_stage: to-ticket', design_statements: quotes.map((quote) => ({ path: 'x', quote })) });
  assert.equal(ownedFinding(finding('the whole question fails', 'only the condition fails'), texts).owner_stage, 'tactical-design');
  assert.equal(ownedFinding(finding('the whole question fails', 'every condition fails'), texts).owner_stage, 'tactical-data');
  assert.equal(ownedFinding(finding('only the condition fails', 'invented words here'), texts).owner_stage, undefined);
  assert.equal(ownedFinding(finding('only the condition fails', 'only the condition fails'), texts).owner_stage, undefined);
});

test('no conflict counts only for a rule whose every statement was read out', async (t) => {
  const root = await setup(t);
  const started = await start(root, 'a');
  assert.deepEqual(started.fields.rule_statements['EX-11'], ['R', 'D3', 'D6']);
  const rules = notes(started, []);
  delete rules.find((rule) => rule.id === 'EX-11').says.D6;
  rules.find((rule) => rule.id === 'EX-12').verdict = 'conflict';
  await stop(root, started, 'a', JSON.stringify({ rules, conflicts: [] }));
  assert.deepEqual(ids((await designRuleStatus({ root, ...run })).pending), ['EX-11', 'EX-12']);
  await stop(root, await start(root, 'b'), 'b', JSON.stringify({ conflicts: [] }));
  assert.deepEqual(ids((await designRuleStatus({ root, ...run })).pending), ['EX-11', 'EX-12'], 'an empty answer is no check');
});

test('a result of the earlier check form without notes is judged again unless it is a conflict', async (t) => {
  const root = await setup(t);
  const started = await start(root, 'a');
  delete started.fields.rule_statements;
  await recordDesignRuleReview({ root, ...run, agentId: 'a', start: started.fields, resultText: JSON.stringify({ conflicts: [EX11] }) });
  const status = await designRuleStatus({ root, ...run });
  assert.deepEqual(ids(status.pending), ['EX-12', 'INV-01']);
  assert.deepEqual(status.conflicts.map((item) => item.rule.id), ['EX-11']);
});

test('rules that became open again for the same text get their own shares', async (t) => {
  const root = await setup(t);
  await stop(root, await start(root, 'a'), 'a', []);
  await writeFile(join(root, DESIGN_PATH), DESIGN.replace('admin only', 'administrators only'));
  const one = await start(root, 'b');
  assert.deepEqual(one.fields.rule_ids, ['INV-01']);
  await stop(root, one, 'b', []);
  await rm(join(root, '.io/runtime/reviews/design-rules-set'), { recursive: true });
  assert.deepEqual((await start(root, 'c')).fields.rule_ids, ['EX-11', 'EX-12', 'INV-01']);
});

test('a share whose reviewer still runs is not handed out again, and is open once that reviewer stopped', async (t) => {
  const root = await setup(t);
  const [first, second] = await Promise.all([start(root, 'a'), start(root, 'b')]);
  const winners = [first, second].filter((started) => started.fields.rule_ids.length);
  assert.equal(winners.length, 1);
  const loser = [first, second].find((started) => !started.fields.rule_ids.length);
  assert.match(loser.context, /being reviewed by running reviewers[\s\S]*End immediately/);
  const winnerId = first === winners[0] ? 'a' : 'b';
  await appendFile(join(root, '.io/runtime/executions/e1/subagents.jsonl'), `${JSON.stringify({ event: 'SubagentStop', agent_id: winnerId })}\n`);
  assert.ok((await start(root, 'c')).fields.rule_ids.length > 0);
});

test('a reply that leaves rules out is reported with the missing ids and their start-context lines', async (t) => {
  const root = await setup(t);
  const started = await start(root, 'a');
  const all = notes(started, []);
  const partial = JSON.stringify({ rules: all.slice(0, 1), conflicts: [] });
  const missing = missingDesignRules({ start: started.fields, resultText: partial });
  assert.deepEqual(missing, started.fields.rule_ids.slice(1));
  assert.deepEqual(missingDesignRules({ start: started.fields, resultText: JSON.stringify({ rules: all, conflicts: [] }) }), []);
  const ranges = ruleLineRanges({ text: started.context, ids: missing });
  assert.equal(ranges.length, missing.length);
  assert.ok(ranges.every((r) => r.from <= r.to));
});

test('reply problems name the absent rule, the missing key with its line and excerpt, and the extra key', async (t) => {
  const root = await setup(t);
  const started = await start(root, 'a');
  const [first, ...rest] = started.fields.rule_ids;
  const all = notes(started, []);
  const keys = started.fields.rule_statements[first];
  const dropped = keys.at(-1);
  const edited = all.map((n) => (n.id === first ? { ...n, says: { ...Object.fromEntries(Object.entries(n.says).filter(([k]) => k !== dropped)), D245: 'x' } } : n)).filter((n) => n.id === first);
  const problems = designRuleReplyProblems({ start: started.fields, resultText: JSON.stringify({ rules: edited, conflicts: [] }), startContextText: started.context });
  const p = problems.find((x) => x.id === first);
  assert.deepEqual(p.missing.map((m) => m.key), [dropped]);
  assert.ok(p.missing[0].line > 0 && p.missing[0].excerpt.length > 0 && p.missing[0].excerpt.length <= 120);
  assert.deepEqual(p.extra, ['D245']);
  const text = designRuleProblemText(problems, 'ctx.md');
  assert.match(text, new RegExp(`${first}: says has no entry for ${dropped} \\(ctx.md line ${p.missing[0].line}`));
  assert.match(text, new RegExp(`D245 is not a statement of ${first}; use exactly the keys R`));
  if (rest.length) assert.match(text, new RegExp(`${rest[0]}: not in your reply`));
});
