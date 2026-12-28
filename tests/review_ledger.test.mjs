import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { newLedger, ledgerState, recheckBundles, definitionLines, applyRecheck, disputeFinding, writeLedger, readLedger, openFindings } from '../.harness/src/workflow/review-ledger.mjs';

const docs = (design, data) => ({ 'docs/tactical-design.md': design, 'docs/data.md': data });

const BASE = docs('## S\nOrderService AS-1 calls OrderPort.save(id)\n\nunrelated paragraph one\n', '## D\nOrderPort.save(id) stores AS-1\n\nunrelated table text\n');
const finding = (owner_stage = 'tactical-data') => ({ category: 'blocking', owner_stage, summary: 'AS-1 OrderPort.save(id) return differs', evidence: 'docs/data.md:2', rationale: 'r' });
const make = (owner) => newLedger({ criteria: 'c1', texts: BASE, findings: [finding(owner)], executionId: 'e1' });
const edited = docs(BASE['docs/tactical-design.md'], BASE['docs/data.md'].replace('stores AS-1', 'stores AS-1 and returns Saved'));
const answer = (status) => ({ answers: [{ id: 'F1', status, reason: 'why', evidence: 'docs/data.md:2' }], findings: [] });

test('an unchanged finding stays open without a reviewer, and survives another reviewer pass', () => {
  const ledger = make();
  assert.equal(ledgerState(ledger, BASE, 'e1').action, 'open');
  applyRecheck(ledger, { reviews: [{ answers: [], findings: [] }], texts: BASE, executionId: 'e1' });
  assert.equal(openFindings(ledger).length, 1);
});

test('recheck bundle holds changed and related lines only; resolved closes, second open stops', () => {
  const ledger = make();
  const state = ledgerState(ledger, edited, 'e1');
  assert.equal(state.action, 'recheck');
  const [bundle] = recheckBundles({ state, texts: edited, maxBytes: 100000 });
  assert.match(bundle.text, /after docs\/data\.md:2/);
  assert.doesNotMatch(bundle.text, /unrelated/);
  const solved = applyRecheck(make(), { reviews: [answer('resolved')], texts: edited, executionId: 'e1' });
  assert.equal(ledgerState(solved, edited, 'e1').action, 'pass');
  applyRecheck(ledger, { reviews: [answer('open')], texts: edited, executionId: 'e1' });
  assert.equal(ledgerState(ledger, edited, 'e1').action, 'stopped');
  assert.notEqual(ledgerState(ledger, edited, 'e2').action, 'stopped');
});

test('upstream findings end the execution without review; the next one rechecks after the change', () => {
  const ledger = make('tactical-design');
  assert.equal(ledgerState(ledger, edited, 'e1').action, 'upstream');
  assert.equal(ledgerState(ledger, edited, 'e2').action, 'recheck');
});

test('one dispute per finding; the baseline persists; other criteria keep what passed and judge open findings again', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ledger-'));
  assert.equal(readLedger(root, 'p', 'c1'), null);
  await writeLedger(root, 'p', make());
  const other = readLedger(root, 'p', 'c2');
  assert.deepEqual([other.criteria_digest, other.baseline], ['c2', BASE]);
  const state = ledgerState(other, BASE, 'e2');
  assert.deepEqual([state.action, state.targets.map((f) => f.id)], ['recheck', ['F1']], 'an open finding is judged by the new criteria without an edit');
  applyRecheck(other, { reviews: [{ answers: [{ id: 'F1', status: 'open', reason: 'r', evidence: 'docs/data.md:2' }], findings: [] }], texts: BASE, executionId: 'e2' });
  assert.notEqual(ledgerState(other, BASE, 'e3').action, 'recheck', 'and only once');
  await writeLedger(root, 'p', { ...make(), findings: [] });
  assert.equal(ledgerState(readLedger(root, 'p', 'c2'), BASE, 'e2').action, 'pass', 'a passed review stays passed');
  await writeLedger(root, 'p', make());
  assert.deepEqual(readLedger(root, 'p', 'c1').baseline, BASE);
  const args = { root, planSetId: 'p', id: 'F1', reason: 'declared elsewhere', evidence: 'docs/data.md:2' };
  await disputeFinding(args);
  assert.equal(ledgerState(readLedger(root, 'p', 'c1'), BASE, 'e1').action, 'recheck');
  await assert.rejects(disputeFinding(args), /already disputed/);
  await writeLedger(root, 'p', { old: true });
  assert.equal(readLedger(root, 'p', 'c1'), null);
});

test('a changed port row brings the lines that use the port, although the table keeps port and method in separate cells', () => {
  const path = 'docs/specs/set/tactical-design.md';
  const text = (results) => `| AnswerCheckPort | verify(draft: String) → ${results} |\n| AS-05 | calls AnswerCheckPort and publishes a passed answer |\n| AS-06 | unrelated |\n`;
  const ledger = { ...newLedger({ criteria: null, texts: { [path]: text('repair 또는 hold') }, executionId: 'e', findings: [{ category: 'blocking', owner_stage: 'application-service', summary: 'AnswerCheckPort cannot return a pass', evidence: `${path}:1`, rationale: 'r' }] }), mode: 'design', execution_id: 'e' };
  const texts = { [path]: text('pass 또는 repair 또는 hold') };
  const [bundle] = recheckBundles({ state: ledgerState(ledger, texts, 'e'), texts, maxBytes: 100000 });
  assert.match(bundle.text, /related .*AS-05/);
  assert.doesNotMatch(bundle.text, /AS-06/);
});

test('a recheck shows the full definition of a named result and of what it is built from', () => {
  const design = docs('| StageResults | Value Object | <ul><li>stages: StageMeasure</li></ul> |\n| StageMeasure | Value Object | <ul><li>tokens</li><li>tool usage</li></ul> |\n| StagePort | getResults(id) → StageResults(tokens) | read |\n', 'StagePort.getResults(id) returns StageResults with tool usage\n');
  assert.deepEqual(definitionLines(design, new Set(['StageResults'])).map((line) => line.split('|')[1].trim()), ['StageResults', 'StageMeasure']);
  const ledger = newLedger({ criteria: 'c1', texts: design, findings: [{ ...finding(), summary: 'the results lack tool usage', evidence: 'docs/tactical-design.md:3' }], executionId: 'e1' });
  const after = { ...design, 'docs/data.md': 'StagePort.getResults(id) returns StageResults\n' };
  assert.match(recheckBundles({ state: ledgerState(ledger, after, 'e2'), texts: after, maxBytes: 1e6 })[0].text, /definition .*StageMeasure .*tool usage/);
});
