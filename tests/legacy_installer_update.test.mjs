import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { statusWithoutManagedGitignore } from './support/git-status.mjs';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { updateProject } from '../.harness/src/installer/update.mjs';
import { protectLocalInstallArtifacts } from '../.harness/src/installer/local-exclude.mjs';
import { inspectRetiredProjectHooks } from '../.harness/src/installer/orchestrator-hook.mjs';

const retiredTierDirectory = ['.codex', 'internal-skills', ['skill', 'execution'].join('-')].join('/');

test('installer makes project guidance visible under a broad Harness ignore', async () => {
  const sourceRoot = process.cwd();
  const session = resolve(tmpdir(), 'harness-legacy-installer-tests');
  await mkdir(session, { recursive: true });
  const root = await mkdtemp(`${session}/ignore-`);
  try {
    execFileSync('git', ['init', '-q', root]);
    await writeFile(resolve(root, '.gitignore'), '/.harness/\n/build/\n');
    await mkdir(resolve(root, '.harness/agents'), { recursive: true });
    await writeFile(resolve(root, '.harness/agents/EXEC.md'), 'project commands');
    await protectLocalInstallArtifacts(root, sourceRoot);
    const result = await updateProject({ sourceRoot, targetRoot: root, initialize: true });
    assert.equal(await readFile(resolve(root, '.harness/agents/EXEC.md'), 'utf8'), 'project commands');
    assert.ok((await readFile(resolve(result.backup_directory, '.gitignore'), 'utf8')).startsWith('/.harness/\n/build/\n'), 'the backup keeps the project-owned ignore rules');
    assert.throws(() => execFileSync('git', ['-C', root, 'check-ignore', '-q', '.harness/agents/EXEC.md']));
    execFileSync('git', ['-C', root, 'check-ignore', '-q', '.harness/src/workflow/stage-commit.mjs']);
    const once = await readFile(resolve(root, '.gitignore'), 'utf8');
    await updateProject({ sourceRoot, targetRoot: root });
    assert.equal(await readFile(resolve(root, '.gitignore'), 'utf8'), once);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('legacy Doctor is backed up and updated while project files remain visible', async () => {
  const sourceRoot = process.cwd();
  const session = resolve(tmpdir(), 'harness-legacy-installer-tests');
  await mkdir(session, { recursive: true });
  const root = await mkdtemp(`${session}/consumer-`);
  try {
    execFileSync('git', ['init', '-q', root]);
    await mkdir(resolve(root, '.codex/scripts'), { recursive: true });
    await mkdir(resolve(root, 'docs/agents'), { recursive: true });
    await mkdir(resolve(root, '.harness/agents'), { recursive: true });
    const legacy = await readFile(resolve(sourceRoot, 'tests/fixtures/legacy/harness-doctor.mjs'));
    await writeFile(resolve(root, '.codex/scripts/harness-doctor.mjs'), legacy);
    await mkdir(resolve(root, '.harness/src/workflow'), { recursive: true });
    for (const [fixture, path] of [['project-readiness.mjs', '.harness/src/workflow/project-readiness.mjs'], ['harness-codex-run.mjs', '.codex/scripts/harness-codex-run.mjs']]) {
      await writeFile(resolve(root, path), await readFile(resolve(sourceRoot, `tests/fixtures/legacy/${fixture}`)));
    }
    await writeFile(resolve(root, 'docs/agents/EXEC.md'), 'project owned');
    await writeFile(resolve(root, 'docs/agents/testing-guidance.md'), 'legacy tests');
    await writeFile(resolve(root, '.harness/agents/testing-guidance.md'), 'current tests');
    const budget = '{"schema_version":1,"context_window_tokens":20000,"max_plan_tokens":12000,"handoff_reserve_tokens":4000}\n';
    await writeFile(resolve(root, '.codex/context-budget.json'), budget);
    const schemaPath = `${retiredTierDirectory}/schemas/flows/to-ticket-plan_finalize.schema.json`;
    await mkdir(resolve(root, `${retiredTierDirectory}/schemas/flows`), { recursive: true });
    const schema = await readFile(resolve(sourceRoot, 'tests/fixtures/legacy/to-ticket-plan.schema.json'));
    await writeFile(resolve(root, schemaPath), schema);
    const unknownSchema = `${retiredTierDirectory}/schemas/flows/to-ticket-plan_revision.schema.json`;
    await writeFile(resolve(root, unknownSchema), 'user schema');
    const releasedSchema = `${retiredTierDirectory}/schemas/flows/to-ticket-plan_split.schema.json`;
    const releasedContent = await readFile(resolve(sourceRoot, 'tests/fixtures/legacy/to-ticket-plan-released.schema.json'));
    await writeFile(resolve(root, releasedSchema), releasedContent);
    const retiredPath = '.codex/scripts/old-managed.mjs';
    const modifiedPath = '.codex/scripts/old-modified.mjs';
    const retiredClaudePath = '.claude/agents/plan_reviewer.md';
    const oldHash = createHash('sha256').update('old managed').digest('hex');
    await writeFile(resolve(root, retiredPath), 'old managed');
    await writeFile(resolve(root, modifiedPath), 'user modified');
    await mkdir(resolve(root, '.claude/agents'), { recursive: true });
    await writeFile(resolve(root, retiredClaudePath), 'old managed');
    const files = Object.fromEntries([retiredPath, modifiedPath].map((path) => [path, { installed_sha256: oldHash, upstream_sha256: oldHash, source_path: path }]));
    files[retiredClaudePath] = { installed_sha256: oldHash, upstream_sha256: oldHash, source_path: '.codex/agents/plan_reviewer.toml', source_transform: 'claude-agent-v1' };
    await writeFile(resolve(root, '.codex/harness-lock.json'), JSON.stringify({ schema_version: 1, files }));
    const sourceDoctor = spawnSync(process.execPath, [resolve(sourceRoot, 'bin/harness-doctor.mjs'), '--project', root, '--json'], { encoding: 'utf8' });
    assert.ok(JSON.parse(sourceDoctor.stdout).diagnostics.some((item) => item.code === 'installer_layout_legacy'));
    const result = await updateProject({ sourceRoot, targetRoot: root });
    await protectLocalInstallArtifacts(root, sourceRoot);
    assert.equal(await readFile(resolve(root, '.harness/agents/EXEC.md'), 'utf8'), 'project owned');
    await assert.rejects(stat(resolve(root, 'docs/agents/EXEC.md')), { code: 'ENOENT' });
    assert.equal(await readFile(resolve(result.backup_directory, 'docs/agents/EXEC.md'), 'utf8'), 'project owned');
    assert.deepEqual(result.retired_legacy_guidance, ['docs/agents/EXEC.md']);
    assert.deepEqual(result.diverged_legacy_guidance, ['docs/agents/testing-guidance.md']);
    assert.equal(await readFile(resolve(root, 'docs/agents/testing-guidance.md'), 'utf8'), 'legacy tests');
    assert.equal(await readFile(resolve(root, '.harness/agents/testing-guidance.md'), 'utf8'), 'current tests');
    await assert.rejects(stat(resolve(root, '.codex/harness-lock.json')), { code: 'ENOENT' });
    assert.equal(await readFile(resolve(root, '.harness/context-budget.json'), 'utf8'), budget);
    await assert.rejects(stat(resolve(root, '.codex/context-budget.json')), { code: 'ENOENT' });

    for (const path of ['.harness/internal-skills/grill-with-docs/GUIDE.md', '.harness/internal-skills/product-spec/GUIDE.md']) {
      assert.equal(await readFile(resolve(root, path), 'utf8'), await readFile(resolve(sourceRoot, path), 'utf8'));
      execFileSync('git', ['-C', root, 'check-ignore', '-q', path]);
    }
    const specPathScript = '.harness/scripts/harness-spec-path.mjs';
    assert.equal(await readFile(resolve(root, specPathScript), 'utf8'), await readFile(resolve(sourceRoot, specPathScript), 'utf8'));
    execFileSync('git', ['-C', root, 'check-ignore', '-q', specPathScript]);
    assert.deepEqual(await readFile(resolve(result.backup_directory, '.codex/scripts/harness-doctor.mjs')), legacy);
    assert.ok(result.updated.includes('.harness/src/workflow/project-readiness.mjs'));
    assert.ok(result.retired.includes('.codex/scripts/harness-codex-run.mjs'));
    await assert.rejects(readFile(resolve(root, '.codex/scripts/harness-codex-run.mjs')), { code: 'ENOENT' });
    assert.deepEqual(await readFile(resolve(result.backup_directory, '.codex/scripts/harness-codex-run.mjs')), await readFile(resolve(sourceRoot, 'tests/fixtures/legacy/harness-codex-run.mjs')));
    assert.match(await readFile(resolve(root, '.harness/src/workflow/project-readiness.mjs'), 'utf8'), /export async function inspectSetupConfiguration/);
    assert.deepEqual(await readFile(resolve(result.backup_directory, schemaPath)), schema);
    await assert.rejects(readFile(resolve(root, schemaPath)), { code: 'ENOENT' });
    assert.deepEqual(await readFile(resolve(result.backup_directory, releasedSchema)), releasedContent);
    await assert.rejects(readFile(resolve(root, releasedSchema)), { code: 'ENOENT' });
    assert.equal(await readFile(resolve(result.backup_directory, retiredPath), 'utf8'), 'old managed');
    await assert.rejects(readFile(resolve(root, retiredPath)), { code: 'ENOENT' });
    assert.ok(result.updated.includes(retiredClaudePath));
    assert.match(await readFile(resolve(root, retiredClaudePath), 'utf8'), /name: plan_reviewer/);
    assert.equal(await readFile(resolve(root, modifiedPath), 'utf8'), 'user modified');
    assert.equal(JSON.parse(await readFile(resolve(root, '.harness/harness-lock.json'), 'utf8')).files[modifiedPath].retired, true);
    assert.equal(await readFile(resolve(root, unknownSchema), 'utf8'), 'user schema');
    assert.ok(result.skipped.some((item) => item.path === unknownSchema && item.status === 'legacy_unrecognized'));
    const doctor = () => JSON.parse(spawnSync(process.execPath, [resolve(root, '.harness/scripts/harness-doctor.mjs'), '--project', root, '--json'], { encoding: 'utf8' }).stdout);
    const diagnostics = doctor().diagnostics;
    assert.ok(diagnostics.some((item) => item.code === 'installer_retired_file' && item.path === resolve(root, modifiedPath)));
    assert.equal(diagnostics.some((item) => item.code === 'project_preparation_required'), false, 'Doctor checks the Harness installation, not workflow preparation documents');
    assert.equal(execFileSync('node', [resolve(root, '.harness/scripts/harness-doctor.mjs'), '--help'], { encoding: 'utf8' }).includes('Usage:'), true);
    const status = execFileSync('git', ['-C', root, 'status', '--short', '--untracked-files=all'], { encoding: 'utf8' });
    assert.match(status, /\.harness\/agents\/EXEC.md/);
    assert.doesNotMatch(status, /\.harness\/contracts\.mjs/, 'the contract runner is ignored like every other managed file');
    assert.match(execFileSync('git', ['-C', root, 'check-ignore', '-v', '.harness/contracts.mjs'], { encoding: 'utf8' }), /\.git\/info\/exclude:\d+:\/\.harness\/contracts\.mjs\t\.harness\/contracts\.mjs/);
    assert.match(status, /to-ticket-plan_revision\.schema\.json/);
    assert.doesNotMatch(status, /\.harness\/scripts\/harness-doctor/);
    await rm(resolve(root, '.harness/agents/EXEC.md'));
    assert.equal(doctor().diagnostics.some((item) => item.code === 'project_preparation_required'), false, 'missing project guidance is checked when a workflow needs it');
    await writeFile(resolve(root, '.harness/scripts/harness-doctor.mjs'), 'custom doctor');
    const lock = JSON.parse(await readFile(resolve(root, '.harness/harness-lock.json'), 'utf8'));
    delete lock.files['.harness/scripts/harness-doctor.mjs'];
    await writeFile(resolve(root, '.harness/harness-lock.json'), JSON.stringify(lock));
    const second = await updateProject({ sourceRoot, targetRoot: root });
    assert.equal(await readFile(resolve(root, '.harness/scripts/harness-doctor.mjs'), 'utf8'), 'custom doctor');
    assert.ok(second.skipped.some((item) => item.path === '.harness/scripts/harness-doctor.mjs' && item.status === 'unlocked'));
    await writeFile(resolve(root, '.harness/scripts/harness-doctor.mjs'), await readFile(resolve(sourceRoot, 'bin/harness-doctor.mjs')));
    const runtime = '.harness/src/workflow/stage-runtime.mjs';
    const secondLock = JSON.parse(await readFile(resolve(root, '.harness/harness-lock.json'), 'utf8'));
    delete secondLock.files[runtime];
    await writeFile(resolve(root, '.harness/harness-lock.json'), JSON.stringify(secondLock));
    let report;
    try { report = execFileSync('node', [resolve(root, '.harness/scripts/harness-doctor.mjs'), '--project', root, '--json'], { encoding: 'utf8', stdio: 'pipe' }); }
    catch (error) { report = error.stdout; }
    assert.ok(JSON.parse(report).diagnostics.some((item) => item.code === 'installer_unlocked_file' && item.severity === 'error' && item.path === resolve(root, runtime)));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('update retires legacy guidance identical to .harness/agents, tracked or not, and removes the emptied directory', async () => {
  const sourceRoot = process.cwd();
  const session = resolve(tmpdir(), 'harness-legacy-installer-tests');
  await mkdir(session, { recursive: true });
  for (const tracked of [false, true]) {
    const root = await mkdtemp(`${session}/consumer-`);
    try {
      execFileSync('git', ['init', '-q', root]);
      await mkdir(resolve(root, 'docs/agents'), { recursive: true });
      await writeFile(resolve(root, 'docs/agents/EXEC.md'), 'exec');
      await writeFile(resolve(root, 'docs/agents/execution.json'), '{}\n');
      await writeFile(resolve(root, 'docs/keep.md'), 'keep');
      if (tracked) execFileSync('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@t', 'add', 'docs']);
      const result = await updateProject({ sourceRoot, targetRoot: root, initialize: true });
      assert.deepEqual(result.copied_guidance, ['.harness/agents/EXEC.md', '.harness/agents/execution.json']);
      assert.deepEqual(result.retired_legacy_guidance, ['docs/agents/EXEC.md', 'docs/agents/execution.json']);
      assert.deepEqual(result.diverged_legacy_guidance, []);
      await assert.rejects(stat(resolve(root, 'docs/agents')), { code: 'ENOENT' });
      assert.equal(await readFile(resolve(root, 'docs/keep.md'), 'utf8'), 'keep');
      assert.equal(await readFile(resolve(result.backup_directory, 'docs/agents/EXEC.md'), 'utf8'), 'exec');
      assert.equal(await readFile(resolve(root, '.harness/agents/EXEC.md'), 'utf8'), 'exec');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
});

test('Doctor reports a missing runtime without throwing', async () => {
  const session = resolve(tmpdir(), 'harness-legacy-installer-tests');
  await mkdir(session, { recursive: true });
  const root = await mkdtemp(`${session}/broken-`);
  try {
    await mkdir(resolve(root, '.harness/scripts'), { recursive: true });
    await writeFile(resolve(root, '.harness/scripts/harness-doctor.mjs'), await readFile(resolve(process.cwd(), 'bin/harness-doctor.mjs')));
    let output;
    try { execFileSync('node', [resolve(root, '.harness/scripts/harness-doctor.mjs'), '--json'], { encoding: 'utf8', stdio: 'pipe' }); }
    catch (error) { assert.equal(error.status, 1); output = error.stdout; }
    assert.equal(JSON.parse(output).diagnostics[0].code, 'doctor_runtime_unavailable');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('installed E2E cleanup preserves session evidence and removes new external artifacts', async () => {
  const session = resolve(tmpdir(), 'harness-legacy-installer-tests');
  await mkdir(session, { recursive: true });
  const root = await mkdtemp(`${session}/guard-`);
  try {
    execFileSync('git', ['init', '-q', root]);
    await protectLocalInstallArtifacts(root, process.cwd());
    await updateProject({ sourceRoot: process.cwd(), targetRoot: root, initialize: true });
    await mkdir(resolve(root, '.harness/agents'), { recursive: true });
    await writeFile(resolve(root, '.harness/agents/EXEC.md'), 'project owned');
    await updateProject({ sourceRoot: process.cwd(), targetRoot: root });
    for (const [path, pattern] of [
      ['.harness/internal-skills/product-spec/GUIDE.md', /Ask about an ambiguity only when it is necessary to deliver the requested core behavior/],
      ['.harness/internal-skills/product-spec/GUIDE.md', /collect all currently answerable independent material decisions/],
      ['.harness/internal-skills/grill-with-docs/GUIDE.md', /gather all currently identifiable material decisions/],
    ]) {
      assert.match(await readFile(resolve(root, path), 'utf8'), pattern);
      execFileSync('git', ['-C', root, 'check-ignore', '-q', path]);
    }
    assert.equal(await readFile(resolve(root, '.harness/agents/EXEC.md'), 'utf8'), 'project owned');
    assert.match(execFileSync('git', ['-C', root, 'status', '--short', '--untracked-files=all'], { encoding: 'utf8' }), /\.harness\/agents\/EXEC\.md/);
    const dir = resolve(root, '.io/runtime/e2e/run');
    await mkdir(dir, { recursive: true });
    const manifest = resolve(dir, 'artifacts.json');
    const guard = resolve(root, '.harness/internal-skills/e2e-test/scripts/artifact-guard.mjs');
    await writeFile(resolve(root, 'existing.txt'), 'existing');
    execFileSync('node', [guard, 'snapshot', '--root', root, '--manifest', manifest]);
    await writeFile(resolve(dir, 'receipt.json'), 'evidence');
    const generatedDoc = '.harness/agents/generated-workflow-spec.md';
    await mkdir(resolve(root, '.harness/agents'), { recursive: true });
    await writeFile(resolve(root, generatedDoc), 'project workflow output');
    await writeFile(resolve(root, 'temporary.txt'), 'temporary');
    await writeFile(resolve(root, 'owned.tmp'), 'owned');
    const result = JSON.parse(execFileSync('node', [guard, 'cleanup', '--root', root, '--manifest', manifest], { encoding: 'utf8' }));
    assert.equal(result.status, 'passed');
    assert.equal(await readFile(resolve(dir, 'receipt.json'), 'utf8'), 'evidence');
    assert.equal(await readFile(resolve(root, 'existing.txt'), 'utf8'), 'existing');
    assert.equal(await readFile(resolve(root, generatedDoc), 'utf8'), 'project workflow output');
    assert.equal(await readFile(resolve(root, 'temporary.txt'), 'utf8'), 'temporary');
    assert.ok(result.preserved.includes(generatedDoc));
    const status = execFileSync('git', ['-C', root, 'status', '--short', '--untracked-files=all'], { encoding: 'utf8' });
    assert.match(status, /\.harness\/agents\/generated-workflow-spec\.md/);
    const cleanup = (path) => execFileSync('node', [guard, 'cleanup', '--root', root, '--manifest', manifest, '--owned', path], { encoding: 'utf8' });
    const removed = JSON.parse(cleanup('owned.tmp'));
    assert.deepEqual(removed.removed, ['owned.tmp']);
    await assert.rejects(readFile(resolve(root, 'owned.tmp')), { code: 'ENOENT' });
    assert.throws(() => cleanup('existing.txt'), /newly created untracked path/);
    assert.throws(() => cleanup('../outside.txt'), /outside worktree/);
    assert.equal(await readFile(resolve(root, 'existing.txt'), 'utf8'), 'existing');
    assert.equal(await readFile(resolve(root, generatedDoc), 'utf8'), 'project workflow output');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('update can replace managed skills without creating backups when explicitly requested', async () => {
  const sourceRoot = process.cwd();
  const session = resolve(tmpdir(), 'harness-legacy-installer-tests');
  await mkdir(session, { recursive: true });
  const root = await mkdtemp(`${session}/no-backup-`);
  try {
    await updateProject({ sourceRoot, targetRoot: root, initialize: true });
    const path = '.harness/internal-skills/context-boundary/GUIDE.md';
    await writeFile(resolve(root, path), 'local content to replace');
    await writeFile(resolve(root, '.codex/hooks.json'), '{}');
    await writeFile(resolve(root, '.claude/settings.local.json'), '{}');
    const result = await updateProject({ sourceRoot, targetRoot: root, noBackup: true });
    assert.equal(result.backup_directory, null);
    assert.deepEqual(await readFile(resolve(root, path)), await readFile(resolve(sourceRoot, path)));
    await assert.rejects(readFile(resolve(root, '.harness/installer-backups'), 'utf8'), { code: 'ENOENT' });
    await assert.rejects(readFile(resolve(root, '.claude/installer-backups'), 'utf8'), { code: 'ENOENT' });
    assert.equal((await inspectRetiredProjectHooks(root)).startup, 0);
    assert.match(await readFile(resolve(root, '.claude/settings.local.json'), 'utf8'), /harness-agent-event\.mjs/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('update deletes retired skill files with their empty directories and keeps project files', async () => {
  const sourceRoot = process.cwd();
  const session = resolve(tmpdir(), 'harness-legacy-installer-tests');
  await mkdir(session, { recursive: true });
  const root = await mkdtemp(`${session}/retired-dirs-`);
  const exists = (path) => stat(resolve(root, path)).then(() => true, () => false);
  try {
    execFileSync('git', ['init', '-q', root]);
    await protectLocalInstallArtifacts(root, sourceRoot);
    await updateProject({ sourceRoot, targetRoot: root, initialize: true });
    const orchestratorSkill = '.codex/skills/orchestrator/SKILL.md';
    const assertWaitContract = async () => {
      const skill = await readFile(resolve(root, orchestratorSkill), 'utf8');
      assert.match(skill, /collaboration\.wait_agent/);
      assert.match(skill, /timeout이나 중간 메시지라면 다시 기다린다/);
      assert.match(skill, /실행기가 실제 `ask`를 반환한 경우에만/);
    };
    await assertWaitContract();
    // A retired public skill file that is still in the lock.
    const retiredFile = '.agents/skills/code-review/references/old.md';
    await mkdir(resolve(root, '.agents/skills/code-review/references'), { recursive: true });
    await writeFile(resolve(root, retiredFile), 'old managed');
    const lockPath = resolve(root, '.harness/harness-lock.json');
    const lock = JSON.parse(await readFile(lockPath, 'utf8'));
    const oldHash = createHash('sha256').update('old managed').digest('hex');
    lock.files[retiredFile] = { installed_sha256: oldHash, upstream_sha256: oldHash, source_path: '.codex/skills/code-review/references/old.md', source_transform: 'project-local-paths-v1' };
    await writeFile(lockPath, JSON.stringify(lock));
    // Empty directories left by earlier updates, plus project-owned skills that must survive.
    await mkdir(resolve(root, '.claude/skills/spec-me/references'), { recursive: true });
    await mkdir(resolve(root, '.harness/internal-skills/static-caller'), { recursive: true });
    await mkdir(resolve(root, '.agents/skills/my-skill'), { recursive: true });
    await mkdir(resolve(root, '.agents/skills/my-notes'), { recursive: true });
    await writeFile(resolve(root, '.agents/skills/my-notes/SKILL.md'), 'project owned');
    await writeFile(resolve(root, 'app.txt'), 'app');

    const result = await updateProject({ sourceRoot, targetRoot: root });

    await assertWaitContract();
    assert.match(execFileSync('git', ['-C', root, 'check-ignore', '-v', orchestratorSkill], { encoding: 'utf8' }), /orchestrator|\.codex/);

    assert.deepEqual(result.retired, [retiredFile]);
    assert.equal(await readFile(resolve(result.backup_directory, retiredFile), 'utf8'), 'old managed');
    for (const path of ['.agents/skills/code-review', '.claude/skills/spec-me', '.harness/internal-skills/static-caller']) assert.equal(await exists(path), false, path);
    assert.ok(result.removed_directories.includes('.agents/skills/code-review'));
    assert.equal(await exists('.agents/skills/my-skill'), true, 'unknown empty skill directories are not Harness-owned');
    assert.equal(await readFile(resolve(root, '.agents/skills/my-notes/SKILL.md'), 'utf8'), 'project owned');
    assert.equal(await exists('.codex/skills/orchestrator/SKILL.md'), true);
    const status = execFileSync('git', ['-C', root, 'status', '--short', '-uall', '.agents', '.claude', '.codex', 'app.txt'], { encoding: 'utf8' });
    assert.equal(status, '?? .agents/skills/my-notes/SKILL.md\n?? app.txt\n');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// The contract runner used to be the one managed file left visible to Git. It is ignored like the others now, and an
// update must also repair a consumer whose exclude file predates that.
test('the contract runner is excluded like every managed file, repaired on update, and still committable with -f', async () => {
  const sourceRoot = process.cwd();
  const session = resolve(tmpdir(), 'harness-legacy-installer-tests');
  await mkdir(session, { recursive: true });
  const root = await mkdtemp(`${session}/contracts-runner-`);
  const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' });
  const excludePath = resolve(root, '.git/info/exclude');
  const runner = '.harness/contracts.mjs';
  try {
    git('init', '-q');
    git('config', 'user.name', 'Runner test'); git('config', 'user.email', 'test@example.test');
    // An exclude file written before the exception was removed: every managed path except the runner.
    await protectLocalInstallArtifacts(root, sourceRoot);
    const current = await readFile(excludePath, 'utf8');
    assert.match(current, /^\/\.harness\/contracts\.mjs$/m, 'a fresh install excludes the contract runner');
    await writeFile(excludePath, current.split('\n').filter((line) => line !== `/${runner}`).join('\n'));
    await updateProject({ sourceRoot, targetRoot: root, initialize: true });
    assert.match(git('status', '--short', '-uall'), /^\?\? \.harness\/contracts\.mjs$/m, 'the old exclude file leaves the runner visible');
    // The update path (bin/harness-install.mjs calls this after updateProject) restores the missing entry.
    await protectLocalInstallArtifacts(root, sourceRoot);
    await writeFile(resolve(root, 'app.txt'), 'application file');
    assert.match(git('check-ignore', '-v', runner), /\.git\/info\/exclude:\d+:\/\.harness\/contracts\.mjs\t\.harness\/contracts\.mjs/);
    assert.equal(statusWithoutManagedGitignore(root, '-uall'), '?? app.txt\n', 'only application files are visible after install/update');

    // A project that adopts the CI workflow commits both files explicitly; the ignore rule does not untrack them.
    assert.throws(() => git('add', runner), /ignored/i, 'a plain add of an ignored managed file is refused');
    git('add', '-f', runner, '.github/workflows/harness-contracts.yml');
    git('commit', '-qm', 'adopt the contracts CI check');
    await updateProject({ sourceRoot, targetRoot: root });
    await protectLocalInstallArtifacts(root, sourceRoot);
    assert.match(git('ls-files'), /^\.harness\/contracts\.mjs$/m, 'a force-added runner stays tracked across update');
    await writeFile(resolve(root, runner), '// project edit\n');
    assert.match(git('status', '--short', '-uall'), /^ M \.harness\/contracts\.mjs$/m, 'a tracked runner keeps showing its changes');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('a Harness source checkout excludes nothing it owns, including the contract runner', async () => {
  const sourceRoot = process.cwd();
  const session = resolve(tmpdir(), 'harness-legacy-installer-tests');
  await mkdir(session, { recursive: true });
  const root = await mkdtemp(`${session}/source-checkout-`);
  try {
    execFileSync('git', ['init', '-q', root]);
    const { name } = JSON.parse(await readFile(resolve(sourceRoot, 'package.json'), 'utf8'));
    await writeFile(resolve(root, 'package.json'), JSON.stringify({ name }));
    for (const path of ['bin/harness-install.mjs', '.harness/src/installer/update.mjs', '.codex/skills/orchestrator/references/workflow-map.md']) {
      await mkdir(resolve(root, path, '..'), { recursive: true });
      await writeFile(resolve(root, path), '');
    }
    await mkdir(resolve(root, '.harness'), { recursive: true });
    await writeFile(resolve(root, '.harness/contracts.mjs'), '');
    await protectLocalInstallArtifacts(root, sourceRoot);
    assert.throws(() => execFileSync('git', ['-C', root, 'check-ignore', '-q', '.harness/contracts.mjs'], { stdio: 'pipe' }), 'the runner is source in a source checkout');
    assert.throws(() => execFileSync('git', ['-C', root, 'check-ignore', '-q', '.harness/src/installer/update.mjs'], { stdio: 'pipe' }), 'managed source stays visible in a source checkout');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('update to the latest release backs up and removes locally modified retired files and the legacy runtime root', async () => {
  const sourceRoot = process.cwd();
  const session = resolve(tmpdir(), 'harness-legacy-installer-tests');
  await mkdir(session, { recursive: true });
  const root = await mkdtemp(`${session}/latest-`);
  const exists = (path) => stat(resolve(root, path)).then(() => true, () => false);
  try {
    execFileSync('git', ['init', '-q', root]);
    await protectLocalInstallArtifacts(root, sourceRoot);
    await updateProject({ sourceRoot, targetRoot: root, initialize: true });
    const retired = '.codex/scripts/old-modified.mjs';
    await writeFile(resolve(root, retired), 'user modified');
    const lockPath = resolve(root, '.harness/harness-lock.json');
    const lock = JSON.parse(await readFile(lockPath, 'utf8'));
    const oldHash = createHash('sha256').update('old managed').digest('hex');
    lock.files[retired] = { installed_sha256: oldHash, upstream_sha256: oldHash, source_path: retired };
    await writeFile(lockPath, JSON.stringify(lock));
    const guide = '.harness/internal-skills/implement/GUIDE.md';
    const installedGuide = await readFile(resolve(root, guide), 'utf8');
    await writeFile(resolve(root, guide), 'local edit');
    await mkdir(resolve(root, '.codex/harness-runtime/src/workflow'), { recursive: true });

    const result = await updateProject({ sourceRoot, targetRoot: root, force: true });

    assert.equal(await exists(retired), false);
    assert.equal(await readFile(resolve(result.backup_directory, retired), 'utf8'), 'user modified');
    assert.equal(JSON.parse(await readFile(lockPath, 'utf8')).files[retired], undefined);
    assert.equal(await readFile(resolve(root, guide), 'utf8'), installedGuide);
    assert.equal(await readFile(resolve(result.backup_directory, guide), 'utf8'), 'local edit');
    assert.equal(await exists('.codex/harness-runtime'), false);
    assert.ok(result.skipped.every((item) => item.status === 'legacy_unrecognized'), JSON.stringify(result.skipped));
    const cli = await readFile(resolve(sourceRoot, 'bin/harness-install.mjs'), 'utf8');
    assert.match(cli, /updateProject\(\{ sourceRoot: packageRoot, targetRoot: projectRoot, force: true, noBackup/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
