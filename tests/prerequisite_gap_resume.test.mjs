import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SETUP } from './support/consumer-workflow.mjs';
import { isPrerequisiteGapResume } from '../.harness/src/workflow/tactical-tickets.mjs';

function fixture(statuses) {
  const root = mkdtempSync(join(tmpdir(), 'gapresume-'));
  mkdirSync(join(root, 'docs/plans/ps'), { recursive: true });
  mkdirSync(join(root, '.harness'), { recursive: true });
  writeFileSync(join(root, '.harness/harness.yaml'), `${SETUP}`);
  writeFileSync(join(root, 'docs/plans/ps/plans.md'), '# plans\n');
  for (const [id, status] of Object.entries(statuses)) writeFileSync(join(root, 'docs/plans/ps', `${id}.md`), `---\nstatus: ${status}\n---\n# ${id}\n\n## 의존성\n\n${id === 'dep' ? '선행 티켓: `a`.' : '없음'}\n`);
  return root;
}
const call = (root, planId) => isPrerequisiteGapResume({ root, planSetId: 'ps', planId });

test('completed ticket with an incomplete dependent is a gap resume', async () => {
  assert.equal(await call(fixture({ a: 'completed', dep: 'planned' }), 'a'), true);
});
test('completed ticket whose dependents are completed is not', async () => {
  assert.equal(await call(fixture({ a: 'completed', dep: 'completed' }), 'a'), false);
});
test('non-completed ticket is not', async () => {
  assert.equal(await call(fixture({ a: 'planned', dep: 'planned' }), 'a'), false);
});
