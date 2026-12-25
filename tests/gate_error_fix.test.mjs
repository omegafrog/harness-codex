import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GATE_ERROR_CODES, gateError, withFix } from '../.harness/src/workflow/gate-error.mjs';
import { checkStakeholderAnalysis } from '../.harness/src/workflow/stakeholder-analysis-gate.mjs';
import { checkTacticalDesign, brokenRelativeLinks } from '../.harness/src/workflow/domain-model-gate.mjs';
import { checkApiPlaceholders } from '../.harness/src/workflow/design-freeze-gate.mjs';
import { displayCoverageErrors } from '../.harness/src/workflow/requirements-document-gate.mjs';
import { evaluateSystemTargetsComplete } from '../.harness/src/workflow/stage-gates.mjs';
import { gateErrorResult } from '../.harness/src/workflow/stage-cli.mjs';

const assertComplete = (error, label) => {
  for (const key of ['code', 'why', 'fix']) assert.ok(typeof error[key] === 'string' && error[key].trim(), `${label}: ${key} is empty in ${JSON.stringify(error)}`);
};

test('every registered gate error code yields code, why and fix', () => {
  const codes = Object.keys(GATE_ERROR_CODES);
  assert.ok(codes.length > 60);
  for (const code of codes) assertComplete(withFix({ code, message: `${code} triggered`, owner_stage: 'stage-x' }), code);
});

test('gateError refuses an error without fix', () => {
  assert.throws(() => gateError({ code: 'X', why: 'because', fix: '' }), /fix/);
  assert.equal(gateError({ code: 'X', why: 'because', fix: 'Edit a.md' }).fix, 'Edit a.md');
});

test('real gate failures carry a registered code and a concrete fix location', async () => {
  const root = await mkdtemp(join(tmpdir(), 'gate-fix-'));
  const cases = [
    ['stakeholder', checkStakeholderAnalysis({ request: 'x', analysis: '', status: 'completed' }).errors, 'stakeholder-analysis.md'],
    ['tactical', checkTacticalDesign({ requirements: '', tacticalDesign: '' }).errors, 'tactical-design.md'],
    ['api placeholder', checkApiPlaceholders('| a |\n|---|\n| TBD |'), 'api.md'],
    ['requirements 6.5', displayCoverageErrors({ requirements: '' }), 'requirements.md'],
    ['relative link', await brokenRelativeLinks({ root, path: 'tactical-design.md', text: '[x](missing.md)' }), 'tactical-design.md'],
    ['system targets', (await evaluateSystemTargetsComplete({ root, ticketId: 'T-1' })).violations, 'docs/'],
  ];
  for (const [label, errors, location] of cases) {
    assert.ok(errors?.length, `${label} produced no errors`);
    for (const raw of errors) {
      assert.ok(raw.code in GATE_ERROR_CODES, `${label}: unregistered code ${raw.code}`);
      const error = withFix(raw);
      assertComplete(error, label);
      assert.ok(error.fix.includes(location), `${label}: fix ${error.fix} does not name ${location}`);
    }
  }
  const placeholder = withFix(checkApiPlaceholders('| a |\n|---|\n| TBD |')[0]);
  assert.match(placeholder.fix, /api\.md at line 3/);
});

test('gateErrorResult hands the worker errors with fix and keeps recovery.next as an alias', () => {
  const result = gateErrorResult({ gate: 'g', executionId: 'e', stage: 's', errors: [{ code: 'PLACEHOLDER_REMAINS', message: 'm', id: 'line 2' }, 'plain text'], instruction: 'i', recovery: { code: 'C', why: 'w', next: 'run x' } });
  for (const error of result.errors) assertComplete(error, 'envelope');
  assert.equal(result.fix, 'run x');
  assert.equal(result.next, 'run x');
  const plain = gateErrorResult({ gate: 'g', executionId: 'e', stage: 's', errors: [{ code: 'SECTION_MISSING', message: 'm' }], instruction: 'i' });
  assert.match(plain.fix, /tactical-design\.md/);
});
