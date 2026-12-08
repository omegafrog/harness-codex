import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { validate, isTicketsJsonPath, ticketDone, readyTickets, nextReadyTicket } from '../.harness/src/workflow/tickets-json.mjs';
import { writeStructureError } from '../.harness/src/workflow/write-structure.mjs';
import { planDependencies } from '../.harness/src/tracker/publication.mjs';
import { GATE_ERROR_CODES } from '../.harness/src/workflow/gate-error.mjs';

const ticket = (id, biz, depends = []) => ({ id, title: `${id} title`, biz_ids: biz, depends_on: depends, done_when: ['observable'] });
const doc = (tickets) => ({ schema_version: 1, plan_set_id: 'set-a', tickets });
const reqs = (passes) => ({ schema_version: 1, plan_set_id: 'set-a', items: Object.entries(passes).map(([id, pass]) => ({ id, passes: pass })) });
const codes = (errors) => errors.map((error) => error.code);

test('a valid tickets.json has no errors and its codes are registered', () => {
  assert.deepEqual(validate(doc([ticket('t1', ['BIZ-01']), ticket('t2', ['BIZ-02'], ['t1'])]), { requirements: reqs({ 'BIZ-01': false, 'BIZ-02': false }) }), []);
  for (const code of ['TICKETS_JSON_INVALID', 'TICKETS_DEPENDENCY_UNKNOWN', 'TICKETS_DEPENDENCY_CYCLE', 'TICKETS_BIZ_UNKNOWN', 'TICKETS_BIZ_UNCOVERED']) assert.ok(GATE_ERROR_CODES[code] ?? (Array.isArray(GATE_ERROR_CODES) ? GATE_ERROR_CODES.includes(code) : GATE_ERROR_CODES.has?.(code)), code);
});

test('duplicate ids, unknown dependencies and malformed tickets are rejected with why and fix', () => {
  const errors = validate(doc([ticket('t1', ['BIZ-01']), ticket('t1', ['BIZ-01'])]));
  assert.deepEqual(codes(errors), ['TICKETS_JSON_INVALID']);
  assert.match(errors[0].why, /used twice/); assert.ok(errors[0].fix);
  assert.deepEqual(codes(validate(doc([ticket('t1', ['BIZ-01'], ['nope'])]))), ['TICKETS_DEPENDENCY_UNKNOWN']);
  assert.deepEqual(codes(validate(doc([{ id: 't1', title: 'x' }]))), ['TICKETS_JSON_INVALID', 'TICKETS_JSON_INVALID', 'TICKETS_JSON_INVALID']);
});

test('a dependency cycle is rejected', () => {
  const errors = validate(doc([ticket('t1', ['BIZ-01'], ['t3']), ticket('t2', ['BIZ-01'], ['t1']), ticket('t3', ['BIZ-01'], ['t2'])]));
  assert.deepEqual(codes(errors), ['TICKETS_DEPENDENCY_CYCLE']);
  assert.match(errors[0].why, /t1 -> t3 -> t2 -> t1/);
});

test('biz_ids must exist in requirements.json and every BIZ item must be covered', () => {
  const errors = validate(doc([ticket('t1', ['BIZ-01', 'BIZ-09'])]), { requirements: reqs({ 'BIZ-01': false, 'BIZ-02': false }) });
  assert.deepEqual(codes(errors), ['TICKETS_BIZ_UNKNOWN', 'TICKETS_BIZ_UNCOVERED']);
  assert.match(errors[1].why, /BIZ-02/);
  assert.deepEqual(validate(doc([ticket('t1', ['BIZ-09'])])), [], 'without requirements.json the BIZ checks are skipped');
});

test('write-structure rejects an invalid tickets.json at write time', () => {
  assert.ok(isTicketsJsonPath('docs/plans/set-a/tickets.json'));
  assert.equal(writeStructureError('docs/plans/set-a/tickets.json', JSON.stringify(doc([ticket('t1', ['BIZ-01'])]))), null);
  assert.equal(writeStructureError('docs/plans/set-a/tickets.json', JSON.stringify(doc([ticket('t1', ['BIZ-01'], ['t1x'])])))?.code, 'TICKETS_DEPENDENCY_UNKNOWN');
});

test('a ticket is done when every biz_id passes; without requirements.json the rule is unknown', () => {
  assert.equal(ticketDone(ticket('t1', ['BIZ-01', 'BIZ-02']), reqs({ 'BIZ-01': true, 'BIZ-02': false })), false);
  assert.equal(ticketDone(ticket('t1', ['BIZ-01', 'BIZ-02']), reqs({ 'BIZ-01': true, 'BIZ-02': true })), true);
  assert.equal(ticketDone(ticket('t1', ['BIZ-01']), null), null);
});

test('ready tickets are not done and have every dependency done', () => {
  const tickets = [ticket('t1', ['BIZ-01']), ticket('t2', ['BIZ-02'], ['t1']), ticket('t3', ['BIZ-03'])];
  assert.deepEqual(readyTickets(tickets, new Map([['t1', false], ['t2', false], ['t3', false]])), ['t1', 't3']);
  assert.deepEqual(readyTickets(tickets, new Map([['t1', true], ['t2', false], ['t3', true]])), ['t2']);
});

test('nextReadyTicket reads both files and planDependencies prefers tickets.json', async () => {
  const root = await mkdtemp(join(tmpdir(), 'tickets-json-'));
  await mkdir(join(root, 'docs/plans/set-a'), { recursive: true });
  await mkdir(join(root, 'docs/specs/set-a'), { recursive: true });
  await writeFile(join(root, 'docs/plans/set-a/tickets.json'), JSON.stringify(doc([ticket('t1', ['BIZ-01']), ticket('t2', ['BIZ-02'], ['t1'])])));
  await writeFile(join(root, 'docs/plans/set-a/plans.md'), '# Plans\n');
  assert.equal(nextReadyTicket(root, 'set-a'), null, 'without requirements.json today\'s rule applies');
  await writeFile(join(root, 'docs/specs/set-a/requirements.json'), JSON.stringify(reqs({ 'BIZ-01': true, 'BIZ-02': false })));
  assert.equal(nextReadyTicket(root, 'set-a'), 't2');
  await writeFile(join(root, 'docs/specs/set-a/requirements.json'), JSON.stringify(reqs({ 'BIZ-01': true, 'BIZ-02': true })));
  assert.equal(nextReadyTicket(root, 'set-a'), null);
  assert.deepEqual([...await planDependencies(root, 'set-a', ['t1', 't2'])], [['t1', []], ['t2', ['t1']]]);
});

test('a completed to-ticket finish without a valid tickets.json is refused with a gate-error', async () => {
  const { evaluateTicketsJsonGate } = await import('../.harness/src/workflow/tickets-json.mjs');
  const root = await mkdtemp(join(tmpdir(), 'tickets-gate-'));
  const args = { root, input: { skill: 'to-ticket' }, envelope: { status: 'completed' }, planSetId: 'set-a' };
  const shape = (gate) => { assert.equal(gate.ok, false); for (const error of gate.errors) { assert.ok(GATE_ERROR_CODES[error.code]); assert.ok(error.why && error.fix); } return gate.errors.map((error) => error.code); };
  assert.deepEqual(shape(await evaluateTicketsJsonGate(args)), ['TICKETS_JSON_INVALID']);
  await mkdir(join(root, 'docs/plans/set-a'), { recursive: true });
  await writeFile(join(root, 'docs/plans/set-a/tickets.json'), '{ not json');
  assert.deepEqual(shape(await evaluateTicketsJsonGate(args)), ['TICKETS_JSON_INVALID']);
  await writeFile(join(root, 'docs/plans/set-a/tickets.json'), JSON.stringify(doc([ticket('t1', ['BIZ-01'], ['t9'])])));
  assert.ok(shape(await evaluateTicketsJsonGate(args)).includes('TICKETS_DEPENDENCY_UNKNOWN'));
  await writeFile(join(root, 'docs/plans/set-a/tickets.json'), JSON.stringify(doc([ticket('t1', ['BIZ-01'])])));
  assert.deepEqual(await evaluateTicketsJsonGate(args), { ok: true });
  assert.equal(await evaluateTicketsJsonGate({ ...args, envelope: { status: 'blocked' } }), null);
  assert.equal(await evaluateTicketsJsonGate({ ...args, input: { skill: 'requirements' } }), null);
});
