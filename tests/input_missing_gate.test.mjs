import assert from 'node:assert/strict';
import test from 'node:test';
import { inputMissingErrors } from '../.harness/src/workflow/output-schema.mjs';

const claim = (summary) => ({ status: 'blocked', code: 'INPUT_MISSING', result: { status: 'blocked', code: 'INPUT_MISSING', summary } });
const root = process.cwd();

test('INPUT_MISSING without a missing file is sent back: a truncated read or an existing path is not missing input', () => {
  assert.equal(inputMissingErrors(claim('Assignment output was truncated before the ticket was available'), root)[0].rule, 'input_missing_unverified');
  assert.equal(inputMissingErrors(claim('cannot read .harness/scripts/harness.mjs'), root)[0].rule, 'input_missing_unverified');
});

test('INPUT_MISSING naming a file that does not exist is accepted, and other codes are not checked', () => {
  assert.equal(inputMissingErrors(claim('not found: docs/plans/none/absent.md'), root), null);
  assert.equal(inputMissingErrors({ status: 'blocked', code: 'DEPENDENCY_INCOMPLETE' }, root), null);
});
