import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { prerequisiteCodeGaps } from '../.harness/src/workflow/prerequisite-code-check.mjs';

const ticket = (names) => `# T\n\n## 모듈·API 등록\n\n${names.map((n) => `- \`${n}\``).join('\n')}\n\n## 완료 기준\n\`Ignored1Name\`\n`;
function repo(source) {
  const root = mkdtempSync(join(tmpdir(), 'prereq-'));
  mkdirSync(join(root, 'src'));
  writeFileSync(join(root, 'src/a.ts'), source);
  for (const args of [['init', '-q'], ['add', '.'], ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'x']]) spawnSync('git', args, { cwd: root });
  return root;
}

test('gap when at least half of three or more names are missing', () => {
  const r = prerequisiteCodeGaps({ root: repo('class AlphaIndex {}'), ticketText: ticket(['AlphaIndex', 'BetaSearch', 'GammaStore']) });
  assert.deepEqual(r.missing, ['BetaSearch', 'GammaStore']);
  assert.equal(r.checked.length, 3);
});
test('no gap when symbols exist', () => {
  assert.deepEqual(prerequisiteCodeGaps({ root: repo('AlphaIndex BetaSearch GammaStore'), ticketText: ticket(['AlphaIndex', 'BetaSearch', 'GammaStore']) }).missing, []);
});
test('no gap with fewer than three identifiers', () => {
  assert.deepEqual(prerequisiteCodeGaps({ root: repo(''), ticketText: ticket(['AlphaIndex', 'BetaSearch']) }).missing, []);
});
test('no gap without the section', () => {
  assert.deepEqual(prerequisiteCodeGaps({ root: repo(''), ticketText: '# T\n' }).missing, []);
});
test('no gap when git fails', () => {
  assert.deepEqual(prerequisiteCodeGaps({ root: mkdtempSync(join(tmpdir(), 'nogit-')), ticketText: ticket(['AlphaIndex', 'BetaSearch', 'GammaStore']) }).missing, []);
});

test('redirect to the prerequisite happens once, then the dependent launches', async () => {
  const { redirectToIncompletePrerequisite } = await import('../.harness/src/workflow/tactical-tickets.mjs');
  const root = repo('class Unrelated {}');
  mkdirSync(join(root, 'docs/plans/ps'), { recursive: true });
  writeFileSync(join(root, 'docs/plans/ps/pre.md'), ticket(['AlphaIndex', 'BetaSearch', 'GammaStore']));
  const args = { root, planSetId: 'ps', planId: 'dep', ticket: { depends_on: ['pre'] } };
  await assert.rejects(redirectToIncompletePrerequisite(args), /resume pre/);
  await redirectToIncompletePrerequisite(args);
});
