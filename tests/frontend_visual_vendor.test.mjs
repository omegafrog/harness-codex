import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import * as update from '../.harness/src/installer/update.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const review = '.harness/internal-skills/frontend-visual-review';
const files = [
  'vendor/frontend-design-deslop/SKILL.md', 'vendor/frontend-design-deslop/LICENSE', 'vendor/frontend-design-deslop/references/slop-checklist.md',
  'vendor/impeccable/impeccable', 'vendor/impeccable/impeccable.cmd', 'vendor/impeccable/VERSION', 'vendor/impeccable/engine-checksums.txt',
  'vendor/impeccable/LICENSE', 'vendor/impeccable/NOTICE.md', 'vendor/VENDOR.md', 'references/criteria.md',
];

test('vendored files exist and VENDOR.md names commits and licenses', () => {
  for (const file of files) assert.ok(existsSync(resolve(root, review, file)), file);
  const vendor = readFileSync(resolve(root, review, 'vendor/VENDOR.md'), 'utf8');
  for (const needle of ['e5d716ee487337a59875121469094e8fa0e84fbe', 'e5dff61ece40654c2c8e7eb0b8149eab3c3b25f7', 'MIT', 'Apache-2.0']) assert.ok(vendor.includes(needle), needle);
});

test('the three guides reference existing paths', () => {
  const guides = ['frontend-visual-review', 'frontend-design', 'frontend-implement'].map((name) => readFileSync(resolve(root, `.harness/internal-skills/${name}/GUIDE.md`), 'utf8'));
  assert.match(guides[0], /references\/criteria\.md/);
  assert.match(guides[0], /vendor\/frontend-design-deslop\/references\/slop-checklist\.md/);
  assert.match(guides[0], /sh \.harness\/internal-skills\/frontend-visual-review\/vendor\/impeccable\/impeccable detect/);
  assert.match(guides[1], /frontend-visual-review\/references\/criteria\.md/);
  assert.match(guides[2], /frontend-visual-review\/references\/criteria\.md/);
  assert.match(guides[2], /vendor\/frontend-design-deslop\/references\/slop-checklist\.md/);
  assert.match(guides[2], /vendor\/impeccable\/impeccable detect/);
});

test('installer ships the vendor files', async () => {
  const fn = update.discoverManagedAssetPaths;
  assert.ok(fn, `no exported source listing in ${Object.keys(update)}`);
  const result = await fn(root);
  const targets = result.map((entry) => entry.target_path ?? entry);
  for (const file of files.filter((name) => name.startsWith('vendor/') || name.startsWith('references/'))) assert.ok(targets.includes(`${review}/${file}`), file);
});
