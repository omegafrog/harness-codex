import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { applicationServiceErrors } from '../.harness/src/workflow/tickets-json.mjs';

test('tickets own every tactical-design Application Service once, at most two per ticket', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'ticket-size-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'docs/specs/set'), { recursive: true });
  await writeFile(join(root, 'docs/specs/set/tactical-design.md'), '| AS id | method |\n|---|---|\n| AS-01 | A.a() |\n| AS-02 | A.b() |\n| AS-03 | A.c() |\n');
  const codes = async (tickets) => (await applicationServiceErrors({ root, planSetId: 'set', tickets: { tickets } })).map((error) => error.code).sort();
  assert.deepEqual(await codes([{ id: 'big', application_services: ['AS-01', 'AS-02', 'AS-03'] }]), ['TICKETS_TOO_LARGE']);
  assert.deepEqual(await codes([{ id: 'a', application_services: ['AS-01', 'AS-02'] }, { id: 'b', application_services: ['AS-03'] }]), []);
  assert.deepEqual(await codes([{ id: 'a', application_services: ['AS-01', 'AS-09'] }, { id: 'b', application_services: ['AS-01'] }, { id: 'c' }]), ['TICKETS_AS_DUPLICATE', 'TICKETS_AS_INVALID', 'TICKETS_AS_UNCOVERED', 'TICKETS_AS_UNCOVERED', 'TICKETS_AS_UNKNOWN']);
});

test('a design without an Application Service table adds no ticket size rule', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'ticket-size-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  assert.deepEqual(await applicationServiceErrors({ root, planSetId: 'set', tickets: { tickets: [{ id: 'a' }] } }), []);
});
