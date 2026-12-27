import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';
import { protectLocalInstallArtifacts } from '../.harness/src/installer/local-exclude.mjs';
import * as update from '../.harness/src/installer/update.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const review = '.harness/internal-skills/frontend-visual-review';
const files = [
  'vendor/frontend-design-deslop/SKILL.md', 'vendor/frontend-design-deslop/LICENSE', 'vendor/frontend-design-deslop/references/slop-checklist.md',
  'vendor/VENDOR.md', 'references/criteria.md',
];
const skill = '.harness/internal-skills/frontend-design/vendor/impeccable';
const skillFiles = ['SKILL.md', 'LICENSE', 'NOTICE.md', 'scripts/impeccable', 'scripts/impeccable.cmd', 'scripts/VERSION', 'scripts/engine-checksums.txt',
  ...['init', 'document', 'shape', 'new-work', 'craft-floor', 'critique', 'critique-rubric', 'audit', 'polish', 'harden', 'mode-operate'].map((name) => `reference/${name}.md`)];

test('vendored files exist and VENDOR.md names commits and licenses', () => {
  for (const file of files) assert.ok(existsSync(resolve(root, review, file)), file);
  const vendor = readFileSync(resolve(root, review, 'vendor/VENDOR.md'), 'utf8');
  for (const needle of ['e5d716ee487337a59875121469094e8fa0e84fbe', '6e7765487e0753ba4ac7fd9cd8af6b6086e7d78a', 'MIT', 'Apache-2.0']) assert.ok(vendor.includes(needle), needle);
});

test('the three guides reference existing paths', () => {
  const guides = ['frontend-visual-review', 'frontend-design', 'frontend-implement'].map((name) => readFileSync(resolve(root, `.harness/internal-skills/${name}/GUIDE.md`), 'utf8'));
  assert.match(guides[0], /references\/criteria\.md/);
  assert.match(guides[0], /vendor\/frontend-design-deslop\/references\/slop-checklist\.md/);
  assert.match(guides[0], /node \.harness\/scripts\/harness-impeccable\.mjs detect/);
  assert.match(guides[1], /frontend-visual-review\/references\/criteria\.md/);
  assert.match(guides[2], /frontend-visual-review\/references\/criteria\.md/);
  assert.match(guides[2], /vendor\/frontend-design-deslop\/references\/slop-checklist\.md/);
  assert.match(guides[2], /node \.harness\/scripts\/harness-impeccable\.mjs detect/);
  for (const guide of guides) assert.match(guide, /impeccable\.md/);
  const usage = readFileSync(resolve(root, '.harness/internal-skills/frontend-design/impeccable.md'), 'utf8');
  for (const [, name] of `${usage}\n${guides.join('\n')}`.matchAll(/`(?:[\w./-]*reference\/)?((?:init|document|shape|new-work|craft-floor|critique|critique-rubric|audit|polish|harden|mode-[a-z]+)\.md)`/g)) {
    assert.ok(existsSync(resolve(root, skill, 'reference', name)), name);
  }
});

test('installer ships the vendor files', async () => {
  const fn = update.discoverManagedAssetPaths;
  assert.ok(fn, `no exported source listing in ${Object.keys(update)}`);
  const result = await fn(root);
  const targets = result.map((entry) => entry.target_path ?? entry);
  for (const file of files) assert.ok(targets.includes(`${review}/${file}`), file);
  for (const file of skillFiles) assert.ok(targets.includes(`${skill}/${file}`), file);
  assert.ok(targets.includes('.harness/scripts/harness-impeccable.mjs'));
  assert.ok(!targets.some((target) => target.startsWith(`${review}/vendor/impeccable`)), 'old launcher-only copy is retired');
});

test('one unmodified copy of the skill exists and is not a public skill', () => {
  for (const file of skillFiles) assert.ok(existsSync(resolve(root, skill, file)), file);
  for (const path of [`${review}/vendor/impeccable`, '.agents/skills/impeccable', '.claude/skills/impeccable', '.codex/skills/impeccable']) assert.ok(!existsSync(resolve(root, path)), path);
});

test('the wrapper refuses verbs a stage must not run', () => {
  for (const verb of ['live', 'live-server', 'hooks', 'pin', 'serve-question', 'login', 'mcp', 'loop', 'designer', 'install', 'update', 'skills', 'critiques', 'taste']) {
    const run = spawnSync(process.execPath, [resolve(root, '.harness/scripts/harness-impeccable.mjs'), verb], { encoding: 'utf8' });
    assert.equal(run.status, 2, verb);
    assert.match(run.stderr, /not available inside a Harness stage/);
  }
});

test('impeccable runtime files are ignored while shared and product files stay visible', async (t) => {
  const project = mkdtempSync(join(tmpdir(), 'impeccable-exclude-'));
  t.after(() => rmSync(project, { recursive: true, force: true }));
  spawnSync('git', ['init', '-q'], { cwd: project });
  await protectLocalInstallArtifacts(project, root);
  const write = (path) => { mkdirSync(dirname(join(project, path)), { recursive: true }); writeFileSync(join(project, path), 'x\n'); };
  ['.impeccable/hook.cache.json', '.impeccable/critique/run.md', '.impeccable/live/sessions/a.json', '.impeccable/questions/roll.json', '.impeccable/config.local.json'].forEach(write);
  const shared = ['.impeccable/config.json', '.impeccable/critique/ignore.md', '.impeccable/design.json', 'docs/design/DESIGN.md', 'docs/design/PRODUCT.md'];
  shared.forEach(write);
  const seen = spawnSync('git', ['status', '--porcelain', '--untracked-files=all'], { cwd: project, encoding: 'utf8' }).stdout.trim().split('\n').map((line) => line.slice(3));
  assert.deepEqual(seen.filter((path) => /impeccable|docs\/design/.test(path)).sort(), shared.sort());
});
