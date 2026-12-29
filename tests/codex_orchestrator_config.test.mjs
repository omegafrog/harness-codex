import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ORCHESTRATOR_COMPACT_WINDOW } from '../.claude/harness/installer/claude-orchestrator-hook.mjs';
import { ORCHESTRATOR_COMPACT_TOKENS } from '../.harness/src/workflow/compaction-boundary.mjs';
import { hasCompactLimit, syncCodexOrchestratorConfig, withCompactLimit } from '../.harness/src/installer/codex-orchestrator-config.mjs';

async function fixture(t, { worktree = true } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'harness-codex-compact-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q', root]);
  if (worktree) { await mkdir(join(root, '.io')); await writeFile(join(root, '.io/worktree.json'), '{}'); }
  return root;
}
const config = (root) => readFile(join(root, '.codex/config.toml'), 'utf8');

test('one constant serves Claude and Codex at 100000', () => {
  assert.equal(ORCHESTRATOR_COMPACT_TOKENS, 100000);
  assert.equal(ORCHESTRATOR_COMPACT_WINDOW, ORCHESTRATOR_COMPACT_TOKENS);
});

test('the key goes before the first table and keeps every other line', () => {
  const text = '# mine\nmodel = "x"\n\n[features]\nhooks = true # keep\n';
  const next = withCompactLimit(text);
  assert.equal(next, '# mine\nmodel = "x"\n\nmodel_auto_compact_token_limit = 100000\n\n[features]\nhooks = true # keep\n');
  assert.equal(hasCompactLimit(next), true);
  assert.equal(hasCompactLimit('[x]\nmodel_auto_compact_token_limit = 5\n'), false, 'a key inside a table is not the top-level key');
  assert.equal(hasCompactLimit('# model_auto_compact_token_limit = 5\n'), false);
});

test('a worktree gets the limit once, keeps a user value, and excludes a file it created', async (t) => {
  const root = await fixture(t);
  assert.equal(await syncCodexOrchestratorConfig(root), 'created');
  assert.equal(await config(root), 'model_auto_compact_token_limit = 100000\ntool_output_token_limit = 200000\ninclude_apps_instructions = false\ninclude_collaboration_mode_instructions = false\n\n[features]\napps = false\nplugins = false\nimage_generation = false\ngoals = false\n');
  assert.equal(execFileSync('git', ['-C', root, 'status', '--porcelain'], { encoding: 'utf8' }).includes('.codex'), false);
  assert.equal(await syncCodexOrchestratorConfig(root), 'user_value', 'idempotent');
  await writeFile(join(root, '.codex/config.toml'), 'model_auto_compact_token_limit = 400000\n[features]\nhooks = true\n');
  assert.equal(await syncCodexOrchestratorConfig(root), 'updated', 'the lean keys are added beside a user limit');
  assert.match(await config(root), /= 400000/);
  assert.match(await config(root), /\[features\]\napps = false\nplugins = false\nimage_generation = false\ngoals = false\nhooks = true\n/);
  await writeFile(join(root, '.codex/config.toml'), 'include_apps_instructions = true\n[features]\napps = true\n');
  await syncCodexOrchestratorConfig(root);
  assert.match(await config(root), /include_apps_instructions = true/, 'a value the user wrote is kept');
  assert.doesNotMatch(await config(root), /apps = false/);
});

test('an existing untracked config is extended and a tracked one is left alone', async (t) => {
  const root = await fixture(t);
  await mkdir(join(root, '.codex'));
  await writeFile(join(root, '.codex/config.toml'), '[features]\nhooks = true\n');
  assert.equal(await syncCodexOrchestratorConfig(root), 'updated');
  assert.equal(await config(root), 'model_auto_compact_token_limit = 100000\ntool_output_token_limit = 200000\ninclude_apps_instructions = false\ninclude_collaboration_mode_instructions = false\n\n[features]\napps = false\nplugins = false\nimage_generation = false\ngoals = false\nhooks = true\n');
  await rm(join(root, '.codex/config.toml'));
  await writeFile(join(root, '.codex/config.toml'), '[features]\nhooks = true\n');
  execFileSync('git', ['-C', root, 'add', '-f', '.codex/config.toml']);
  assert.equal(await syncCodexOrchestratorConfig(root), 'tracked');
  assert.equal(await config(root), '[features]\nhooks = true\n');
});

test('a checkout that is not a workflow worktree is not changed', async (t) => {
  const root = await fixture(t, { worktree: false });
  assert.equal(await syncCodexOrchestratorConfig(root), 'not_worktree');
  await assert.rejects(config(root));
});
