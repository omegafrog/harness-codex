import test from 'node:test';
import { gitignoreIsOnlyManagedBlock, statusWithoutManagedGitignore } from './support/git-status.mjs';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { updateProject } from '../.harness/src/installer/update.mjs';
import { protectLocalInstallArtifacts } from '../.harness/src/installer/local-exclude.mjs';
import { runDoctor } from '../.harness/src/doctor/doctor.mjs';

const sourceRoot = fileURLToPath(new URL('../', import.meta.url));
const CLAUDE = ['.claude/harness/providers/claude-code.mjs', '.claude/harness/scripts/harness-claude-orchestrator.mjs', '.claude/harness/installer/claude-orchestrator-hook.mjs', '.claude/skills/orchestrator/SKILL.md', '.claude/agents/implementation_agent.md'];
const CODEX = ['.codex/skills/orchestrator/SKILL.md', '.codex/harness/providers/codex.mjs'];
const RECOVERY = '.harness/src/providers/workflow-recovery.mjs';
const SHARED = ['.harness/src/workflow/orchestrator-capabilities.mjs', '.harness/src/observability/workflow-timing.mjs', '.harness/internal-skills/implement/GUIDE.md', '.harness/scripts/harness-native-stage.mjs', '.codex/agents/implementation_agent.toml', '.codex/agents/pr_author.toml', '.github/PULL_REQUEST_TEMPLATE/plan-set.md', '.harness/src/workflow/providers/index.mjs', '.harness/src/workflow/stage-documents.mjs', RECOVERY];

async function install(provider) {
  const root = await mkdtemp(join(tmpdir(), `harness-provider-${provider || 'default'}-`));
  execFileSync('git', ['init', '-q', root]);
  await protectLocalInstallArtifacts(root, sourceRoot);
  const result = await updateProject({ sourceRoot, targetRoot: root, initialize: true, ...(provider ? { provider } : {}) });
  return { root, result };
}
const present = (root, paths) => paths.filter((path) => existsSync(join(root, path)));

test('install --provider claude-code carries no Codex skill root and registers the Claude hooks', async () => {
  const { root } = await install('claude-code');
  try {
    assert.deepEqual(present(root, CLAUDE), CLAUDE);
    assert.deepEqual(present(root, CODEX), []);
    assert.deepEqual(present(root, SHARED), SHARED);
    const skill = await readFile(join(root, '.claude/skills/orchestrator/SKILL.md'), 'utf8');
    assert.match(skill, /capabilities\.quick_fix/);
    assert.match(skill, /next --timing on\|off --timing-only/);
    const settings = JSON.parse(await readFile(join(root, '.claude/settings.local.json'), 'utf8'));
    for (const event of ['SubagentStart', 'SubagentStop']) assert.equal(settings.hooks[event].length, 1, event);
    assert.match(settings.hooks.SubagentStart[0].hooks[0].command, /harness-agent-event\.mjs/);
    for (const event of ['UserPromptSubmit', 'Stop']) assert.equal(settings.hooks[event], undefined);
    assert.match(settings.hooks.PostToolUse.find((entry) => entry.matcher === 'Agent').hooks[0].command, /harness-agent-result\.mjs/, 'a dispatched stage returns its recorded envelope');
    const admission = settings.hooks.PreToolUse.find((entry) => entry.matcher === 'Agent').hooks[0].command;
    const agent = (tool_input) => spawnSync('sh', ['-c', admission], {
      cwd: root, env: { ...process.env, CLAUDE_PROJECT_DIR: root }, encoding: 'utf8',
      input: JSON.stringify({ cwd: root, hook_event_name: 'PreToolUse', tool_name: 'Agent', tool_input }),
    });
    assert.equal(JSON.parse(agent({ subagent_type: 'workflow_stage', resume: 'old-agent' }).stdout).hookSpecificOutput.permissionDecision, 'deny');
    assert.equal(JSON.parse(agent({ subagent_type: 'code_researcher', fork_context: true }).stdout).hookSpecificOutput.permissionDecision, 'deny');
    assert.equal(agent({ subagent_type: 'workflow_stage', prompt: 'Use the assigned input' }).stdout, '');
    assert.equal(existsSync(join(root, '.codex/hooks.json')), false, 'no Codex hook file for a Claude-only install');
    execFileSync('git', ['-C', root, 'check-ignore', '-q', '.claude/harness/providers/claude-code.mjs']);
    const { loadProvider } = await import(`file://${join(root, '.harness/src/workflow/providers/index.mjs')}`);
    assert.equal((await loadProvider('claude-code')).id, 'claude-code');
    const { loadRecoveryPort } = await import(`file://${join(root, RECOVERY)}`);
    assert.equal(typeof (await loadRecoveryPort('codex')).verifyPreviousRunEnded, 'function');
    await writeFile(join(root, 'app.txt'), 'application change\n');
    assert.ok(existsSync(join(root, '.harness/scripts/harness.mjs')), 'the next/reply orchestrator script reaches the consumer');
    await rm(join(root, '.harness/scripts/harness.mjs'));
    assert.ok((await runDoctor({ root, sourceRoot })).diagnostics.some((item) => item.severity === 'error' && item.path?.endsWith('.harness/scripts/harness.mjs')), 'Doctor reports the missing orchestrator script');
    await rm(join(root, '.claude/harness/scripts/harness-agent-admission.mjs'));
    assert.ok((await runDoctor({ root, sourceRoot })).diagnostics.some((item) => item.code === 'execution_asset_missing' && item.path.endsWith('harness-agent-admission.mjs')));
    await updateProject({ sourceRoot, targetRoot: root });
    assert.deepEqual(present(root, ['.codex/skills/orchestrator/SKILL.md']), []);
    assert.equal(statusWithoutManagedGitignore(root, '-uall'), '?? app.txt\n');
    assert.ok(gitignoreIsOnlyManagedBlock(root), 'with no prior .gitignore the installer writes only the managed block');
    assert.equal(await readFile(join(root, 'app.txt'), 'utf8'), 'application change\n');
    assert.match(await readFile(join(root, '.claude/skills/orchestrator/references/dispatch.md'), 'utf8'), /`kind: spawn`을 주면[^\n]*서브에이전트 하나를 띄운다/);
    assert.equal(JSON.parse(agent({ subagent_type: 'workflow_stage', resume: 'old-agent' }).stdout).hookSpecificOutput.permissionDecision, 'deny');
    assert.match(execFileSync('git', ['-C', root, 'check-ignore', '-v', '.harness/contracts.mjs'], { encoding: 'utf8' }), /\.git\/info\/exclude:\d+:\/\.harness\/contracts\.mjs\t\.harness\/contracts\.mjs/, 'the contract runner is excluded like every other managed file');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('the default install carries both providers and an explicit provider on update switches the installation', async () => {
  const { root } = await install(null);
  try {
    assert.deepEqual(present(root, CLAUDE), CLAUDE);
    assert.deepEqual(present(root, CODEX), CODEX);
    assert.equal(existsSync(join(root, '.codex/hooks.json')), false);
    const doctor = await runDoctor({ root, sourceRoot });
    assert.deepEqual(doctor.diagnostics.filter((item) => item.code === 'installer_stale_lock_entry' || item.code === 'execution_asset_missing' || item.code.startsWith('plan_pr_template_')), [], 'Doctor recognizes the PR author profile and managed plan template');
    const result = await updateProject({ sourceRoot, targetRoot: root, provider: 'codex' });
    assert.ok(result.retired.some((path) => path.startsWith('.claude/')), 'Claude files are retired when the provider is switched');
    assert.deepEqual(present(root, CLAUDE), []);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('the install CLI accepts --provider and rejects unknown values', () => {
  const cli = join(sourceRoot, 'bin/harness-install.mjs');
  const bad = spawnSync(process.execPath, [cli, 'install', '--provider', 'gemini', '--project', tmpdir()], { encoding: 'utf8' });
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /--provider must be codex, claude-code or all/);
  const help = spawnSync(process.execPath, [cli, '--help'], { encoding: 'utf8' });
  assert.match(help.stdout, /--provider <codex\|claude-code\|all>/);
});

test('Doctor preserves tracked project files and no longer checks Wake', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'harness-no-wake-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q', root]);
  await mkdir(join(root, '.harness/scripts'), { recursive: true });
  const monitor = '.harness/scripts/codex-monitor.mjs';
  await writeFile(join(root, monitor), 'project owned');
  execFileSync('git', ['-C', root, 'add', monitor]);
  await protectLocalInstallArtifacts(root, sourceRoot);
  await updateProject({ sourceRoot, targetRoot: root, initialize: true });
  await writeFile(join(root, monitor), 'project edit');
  const result = spawnSync(process.execPath, [join(root, '.harness/scripts/harness-doctor.mjs'), '--project', root, '--json'], { encoding: 'utf8' });
  assert.equal(JSON.parse(result.stdout).diagnostics.some(({ code }) => code === 'codex_wake_unavailable'), false);
  assert.equal(await readFile(join(root, monitor), 'utf8'), 'project edit');
  assert.match(execFileSync('git', ['-C', root, 'status', '--short'], { encoding: 'utf8' }), /codex-monitor/);
  await assert.rejects(readFile(join(root, '.harness/src/workflow/codex-wake.mjs')), { code: 'ENOENT' });
});

// A user can start a Harness update from either CLI: the public skill reaches both provider skill roots, points at the
// maintenance procedure that exists in the consumer, and stays out of commits like every other managed asset.