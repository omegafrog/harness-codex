import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { missingTicketMethods, ticketMethodNames } from '../.harness/src/workflow/ticket-names.mjs';

function repo(files) {
  const root = mkdtempSync(join(tmpdir(), 'ticket-names-'));
  execFileSync('git', ['init', '-q'], { cwd: root });
  for (const [path, text] of Object.entries(files)) { mkdirSync(join(root, path, '..'), { recursive: true }); writeFileSync(join(root, path), text); }
  return root;
}

test('a one-word method named with its type and a parenthesis is checked in the file that declares the type', () => {
  const ticket = '| AS-05 | RuntimeEvaluationService.evaluate(input: Request) → Result | ... |\nThe service will evaluate each answer.';
  assert.deepEqual(ticketMethodNames(ticket), ['evaluate'], 'prose "evaluate" is not a method');
  const elsewhere = repo({ 'src/RuntimeEvaluationService.java': 'class RuntimeEvaluationService { Result verifyForEvaluation() { return null; } }\n', 'src/Other.java': 'class Other { void evaluate() {} }\n' });
  assert.deepEqual(missingTicketMethods(elsewhere, ticket), ['evaluate'], 'evaluate in another class does not count');
  const present = repo({ 'src/RuntimeEvaluationService.java': 'class RuntimeEvaluationService { Result evaluate(Request input) { return null; } }\n' });
  assert.deepEqual(missingTicketMethods(present, ticket), []);
  // A type no source file declares (a library type) keeps the whole-word search.
  assert.deepEqual(missingTicketMethods(repo({ 'src/A.java': 'class A { void x() { List.of(); } }\n' }), 'Call List.of(items).'), []);
});

test('name items match without gloss, backticks or first-letter case', async () => {
  const { normalizeNameItem } = await import('../.harness/src/workflow/ticket-checklist.mjs');
  assert.equal(normalizeNameItem('name:`Order.Place` (주문)'), normalizeNameItem('name:order.place'));
});
