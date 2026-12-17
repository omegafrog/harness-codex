import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SETUP } from './support/consumer-workflow.mjs';
import { ticketOwnerErrors } from '../.harness/src/workflow/stage-reopen.mjs';
import { redirectToIncompletePrerequisite } from '../.harness/src/workflow/tactical-tickets.mjs';

const LAUNCHER = /prerequisite ticket ([A-Za-z0-9._-]+) is completed but its code lacks \d+ of \d+ promised symbols \(([^)]*)\)/;
const pendingFile = (root) => join(root, '.io/runtime/orchestrator/pending-ticket-gaps.json');
function seed(root, entries) {
  mkdirSync(join(root, '.io/runtime/orchestrator'), { recursive: true });
  writeFileSync(pendingFile(root), JSON.stringify({ 'ps/dep': entries }));
}

test('redirect consumes pending gaps one by one, then returns', async () => {
  const root = mkdtempSync(join(tmpdir(), 'gapchain-'));
  seed(root, [{ owner_ticket: 'a', gap: 'needs foo(x)\nand bar' }, { owner_ticket: 'b', gap: 'baz' }]);
  const ticket = { depends_on: ['a', 'b'] };
  const call = () => redirectToIncompletePrerequisite({ root, planSetId: 'ps', planId: 'dep', ticket });
  await assert.rejects(call, (e) => { const m = LAUNCHER.exec(e.message); assert.equal(m[1], 'a'); assert.ok(!/[()\n]/.test(m[2])); return true; });
  await assert.rejects(call, (e) => LAUNCHER.exec(e.message)?.[1] === 'b');
  await call();
  assert.equal(existsSync(pendingFile(root)) ? Object.keys(JSON.parse(readFileSync(pendingFile(root), 'utf8'))).length : 0, 0);
});

test('ticketOwnerErrors is null for a non-blocked result', async () => {
  assert.equal(await ticketOwnerErrors({ root: tmpdir(), input: { skill: 'other' }, raw: {} }), null);
});

test('ticketOwnerErrors checks other_dependency_gaps owners', async () => {
  const root = mkdtempSync(join(tmpdir(), 'gapown-'));
  mkdirSync(join(root, 'docs/plans/ps'), { recursive: true });
  mkdirSync(join(root, '.harness'), { recursive: true });
  writeFileSync(join(root, '.harness/harness.yaml'), `${SETUP}`);
  writeFileSync(join(root, 'docs/plans/ps/plans.md'), '# plans\n');
  for (const id of ['dep', 'a']) writeFileSync(join(root, 'docs/plans/ps', `${id}.md`), `---\nstatus: planned\n---\n# ${id}\n`);
  const input = { skill: 'tactical-code', context: { plan_set_id: 'ps', plan_id: 'dep' } };
  const raw = { status: 'blocked', code: 'DEPENDENCY_INCOMPLETE', result: { owner_stage: 'tactical-code', owner_ticket: 'a', other_dependency_gaps: [{ owner_ticket: 'dep', gap: 'x' }, { owner_ticket: 'a', gap: 'y' }, { owner_ticket: 'zzz', gap: 'z' }] } };
  const errors = await ticketOwnerErrors({ root, input, raw });
  assert.ok(errors.some((e) => e.path === '$.result.other_dependency_gaps[0].owner_ticket'));
  assert.ok(errors.some((e) => e.path === '$.result.other_dependency_gaps[2].owner_ticket'));
  assert.ok(errors.some((e) => e.path === '$.result.other_dependency_gaps[1].owner_ticket'));
});

test('a block handing ticket ordering to to-ticket is refused while every prerequisite ticket is completed', async () => {
  const root = mkdtempSync(join(tmpdir(), 'gaporder-'));
  mkdirSync(join(root, 'docs/plans/ps'), { recursive: true });
  mkdirSync(join(root, '.harness'), { recursive: true });
  writeFileSync(join(root, '.harness/harness.yaml'), `${SETUP}`);
  writeFileSync(join(root, 'docs/plans/ps/plans.md'), '# plans\n');
  writeFileSync(join(root, 'docs/plans/ps/a.md'), '---\nstatus: completed\n---\n# a\n');
  writeFileSync(join(root, 'docs/plans/ps/dep.md'), '---\nstatus: planned\ndepends_on: [a]\n---\n# dep\n');
  const input = { skill: 'tactical-code', context: { plan_set_id: 'ps', plan_id: 'dep' } };
  const raw = { status: 'blocked', code: 'DEPENDENCY_INCOMPLETE', result: { owner_stage: 'to-ticket', dependency_gap: 'a is missing' } };
  const errors = await ticketOwnerErrors({ root, input, raw });
  assert.equal(errors?.[0]?.path, '$.result.owner_stage');
});
