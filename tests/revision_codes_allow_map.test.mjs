import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { disallowedRevisionErrors, revisionAllowed } from '../.harness/src/workflow/revision-codes.mjs';
import { writeOutputSchema } from '../.harness/src/workflow/output-schema.mjs';

async function codesOf(skill) {
  const directory = await mkdtemp(join(tmpdir(), 'harness-revision-codes-'));
  try {
    const path = join(directory, 'schema.json');
    await writeOutputSchema({ root: process.cwd(), input: { execution_id: 'check', skill }, prefix: 'runtime/executions/check', path });
    const schema = JSON.parse(await readFile(path, 'utf8'));
    return [schema.properties.code.enum ?? [], schema.properties.result.properties.code?.enum ?? []];
  } finally { await rm(directory, { recursive: true, force: true }); }
}

test('allow-map: interface may not return a revision code, implement may return SPEC only', () => {
  for (const code of ['SPEC_REVISION_REQUIRED', 'PLAN_REVISION_REQUIRED', 'IMPLEMENTATION_REVISION_REQUIRED']) assert.equal(revisionAllowed('interface', code), false);
  assert.equal(revisionAllowed('interface', 'OK'), true);
  assert.equal(revisionAllowed('implement', 'SPEC_REVISION_REQUIRED'), true);
  assert.equal(revisionAllowed('implement', 'PLAN_REVISION_REQUIRED'), false);
});

test('receive gate rejects a disallowed revision code with feedback and accepts an allowed one', () => {
  const errors = disallowedRevisionErrors('interface', { status: 'action_required', code: 'SPEC_REVISION_REQUIRED' });
  assert.equal(errors.length, 1);
  assert.match(errors[0].expected, /SPEC_REVISION_REQUIRED is not a result of interface: it would send the workflow back to requirements\. If your work is unfinished/);
  assert.match(errors[0].expected, /DEPENDENCY_INCOMPLETE/);
  assert.equal(disallowedRevisionErrors('implement', { status: 'action_required', code: 'SPEC_REVISION_REQUIRED' }), null);
  assert.equal(disallowedRevisionErrors('interface', { status: 'completed', code: 'OK' }), null);
});

test('worker schema offers revision codes only to allowed stages', async () => {
  const interfaceCodes = (await codesOf('interface')).flat();
  assert.ok(interfaceCodes.length > 0);
  assert.equal(interfaceCodes.some((code) => /_REVISION_REQUIRED$/.test(code)), false);
  assert.ok((await codesOf('implement')).flat().includes('SPEC_REVISION_REQUIRED'));
});
