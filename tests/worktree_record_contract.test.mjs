import './support/trusted-codex-home.mjs';
import { codexTranscript, codexUserPrompt } from './support/codex-user-prompt.mjs';
import { bindNativeReviewer } from './support/native-reviewer.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { appendFile, mkdtemp, mkdir, readFile, readdir, realpath, rm, stat, writeFile, chmod, symlink, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseWorktreeRecord, specArtifactPath } from '../.harness/src/workflow/worktrees.mjs';
import { recordExecutionState } from '../.harness/src/workflow/execution-state.mjs';
import { readStageEvents, replayStages, stageEventsPath } from '../.harness/src/workflow/stage-events.mjs';
import { WORKTREE_STAGE } from '../.harness/src/workflow/worktree-stages.mjs';
import { findExecutionInput, writeExecutionInput } from '../.harness/src/workflow/execution-input.mjs';
import { readExecutionInput } from '../.harness/src/workflow/stage-runtime.mjs';
import { finishWorkflowWorktree } from '../.harness/src/workflow/worktrees.mjs';
import { updateProject } from '../.harness/src/installer/update.mjs';
import { protectLocalInstallArtifacts } from '../.harness/src/installer/local-exclude.mjs';
import { fileURLToPath } from 'node:url';
import { createHash, randomUUID } from 'node:crypto';
import { runDoctor } from '../.harness/src/doctor/doctor.mjs';
import { parseWorkflowBinding } from '../.harness/src/workflow/providers/index.mjs';
import { withDecisionContext, withScopeEffect } from './support/decision-question.mjs';

const record = {
  schema_version: 1,
  worktree_id: 'a77aaa03-329c-4d59-b4c5-269746a893f2',
  workspace: '/project/worktree',
  common: '/project/.git',
  return_root: '/project',
  session_directory: '/project/worktree/.io',
  branch: 'harness/worktree/example',
  state: 'active',
};
const parse = (value) => parseWorktreeRecord(JSON.stringify(value));

test('skill exposure migration retires old public copies for Codex and Claude safely', async () => {
  const root = await mkdtemp(join(tmpdir(), 'skill-exposure-migration-'));
  const sourceRoot = fileURLToPath(new URL('../', import.meta.url));
  try {
    execFileSync('git', ['init', '-q', root]);
    await protectLocalInstallArtifacts(root, sourceRoot);
    await updateProject({ sourceRoot, targetRoot: root, initialize: true });
    assert.deepEqual((await readdir(join(root, '.codex/skills'))).sort(), ['eli5', 'harness-update', 'orchestrator', 'setup', 'workflow-rewind']);
    assert.deepEqual((await readdir(join(root, '.claude/skills'))).sort(), ['eli5', 'harness-update', 'orchestrator', 'setup', 'workflow-rewind']);
    const policyPath = '.codex/skills/orchestrator/agents/openai.yaml';
    const policy = await readFile(join(root, policyPath), 'utf8');
    assert.match(policy, /policy:\s*\n\s+allow_implicit_invocation:\s*false/);
    await writeFile(join(root, policyPath), policy.replace(/\npolicy:\s*\n\s+allow_implicit_invocation:\s*false\s*$/, '\n'));

    const lock = JSON.parse(await readFile(join(root, '.harness/harness-lock.json'), 'utf8'));
    assert.ok(lock.files[policyPath], 'explicit-only invocation policy is managed');
    for (const path of ['.harness/src/workflow/stage-checkpoint.mjs', '.harness/scripts/harness-native-stage.mjs', '.codex/agents/workflow_stage.toml', '.harness/schemas/return.schema.json']) {
      assert.ok(lock.files[path], `installer lock includes ${path}`);
      assert.ok((await readFile(join(root, path), 'utf8')).length > 0);
      execFileSync('git', ['check-ignore', '-v', path], { cwd: root });
    }
    const lockPath = join(root, '.harness/harness-lock.json');
    const retired = [
      ['.harness/scripts/harness-stage-listen.mjs', 'old listener'],
      ['.harness/scripts/harness-agent-run.mjs', 'old runner'],
      ['.harness/src/workflow/codex-wake.mjs', 'old wake'],
      ['.agents/skills/e2e-test/SKILL.md', 'old e2e public guide'],
      ['.claude/skills/e2e-test/SKILL.md', 'old claude e2e public guide'],
      ['.agents/skills/spec-me/SKILL.md', 'modified local public guide'],
    ];
    for (const [path, content] of retired) {
      await mkdir(join(root, path, '..'), { recursive: true });
      await writeFile(join(root, path), content);
      const hash = createHash('sha256').update(content).digest('hex');
      lock.files[path] = { source_path: path.includes('/skills/') ? `.codex/skills/${path.split('/')[2]}/SKILL.md` : path, installed_sha256: hash, upstream_sha256: hash };
    }
    const localPath = '.agents/skills/spec-me/SKILL.md';
    lock.files[localPath].installed_sha256 = createHash('sha256').update('old public guide').digest('hex');
    lock.files[localPath].upstream_sha256 = lock.files[localPath].installed_sha256;
    await writeFile(lockPath, JSON.stringify(lock));
    await mkdir(join(root, '.agents/skills/custom'), { recursive: true });
    await writeFile(join(root, '.agents/skills/custom/SKILL.md'), 'project-owned skill');
    await mkdir(join(root, '.agents/skills/code-review'), { recursive: true });
    await writeFile(join(root, '.agents/skills/code-review/SKILL.md'), 'project-owned Codex review skill');
    await mkdir(join(root, '.claude/skills/code-review'), { recursive: true });
    await writeFile(join(root, '.claude/skills/code-review/SKILL.md'), 'project-owned Claude review skill');

    const result = await updateProject({ sourceRoot, targetRoot: root });
    assert.match(await readFile(join(root, policyPath), 'utf8'), /policy:\s*\n\s+allow_implicit_invocation:\s*false/);
    execFileSync('git', ['check-ignore', '-v', policyPath], { cwd: root });
    assert.ok(result.retired.includes('.agents/skills/e2e-test/SKILL.md'));
    assert.ok(result.retired.includes('.claude/skills/e2e-test/SKILL.md'));
    assert.ok(result.retired.includes(localPath));
    for (const [path, content] of retired.slice(0, 3)) {
      assert.ok(result.retired.includes(path));
      await assert.rejects(readFile(join(root, path)), { code: 'ENOENT' });
      assert.equal(await readFile(join(result.backup_directory, path), 'utf8'), content);
    }
    await assert.rejects(readFile(join(root, '.agents/skills/e2e-test/SKILL.md')), { code: 'ENOENT' });
    await assert.rejects(readFile(join(root, '.claude/skills/e2e-test/SKILL.md')), { code: 'ENOENT' });
    assert.equal(await readFile(join(result.backup_directory, '.agents/skills/e2e-test/SKILL.md'), 'utf8'), 'old e2e public guide');
    assert.equal(await readFile(join(result.backup_directory, '.claude/skills/e2e-test/SKILL.md'), 'utf8'), 'old claude e2e public guide');
    await assert.rejects(readFile(join(root, localPath)), { code: 'ENOENT' });
    assert.equal(await readFile(join(result.backup_directory, localPath), 'utf8'), 'modified local public guide');
    assert.equal(await readFile(join(root, '.agents/skills/custom/SKILL.md'), 'utf8'), 'project-owned skill');
    assert.equal(await readFile(join(root, '.agents/skills/code-review/SKILL.md'), 'utf8'), 'project-owned Codex review skill');
    assert.equal(await readFile(join(root, '.claude/skills/code-review/SKILL.md'), 'utf8'), 'project-owned Claude review skill');

    const doctor = await runDoctor({ root, sourceRoot });
    assert.equal(doctor.diagnostics.some((item) => item.path?.endsWith(policyPath) && ['execution_asset_missing', 'installer_unlocked_file'].includes(item.code)), false);
    assert.equal(doctor.diagnostics.some((item) => item.code === 'execution_asset_missing' && /stage-listen|stage-result-events|workflow_stage|schemas/.test(item.path)), false);
    assert.equal(doctor.diagnostics.some((item) => item.code === 'harness_skill_exposed' && item.path.endsWith('/.agents/skills/spec-me/SKILL.md')), false);
    assert.equal(doctor.diagnostics.some((item) => item.code === 'harness_skill_exposed' && item.path.endsWith('/.agents/skills/custom/SKILL.md')), false);
    assert.equal(doctor.diagnostics.some((item) => item.code === 'harness_skill_exposed' && item.path.endsWith('/code-review/SKILL.md')), false);
    await mkdir(join(root, '.harness/agents'), { recursive: true });
    await writeFile(join(root, '.harness/agents/EXEC.md'), 'project-owned execution guide');
    const status = execFileSync('git', ['status', '--short', '--untracked-files=all'], { cwd: root, encoding: 'utf8' });
    assert.match(status, /\.harness\/agents\/EXEC\.md/);
    assert.match(status, /\.agents\/skills\/custom\/SKILL\.md/);
    assert.doesNotMatch(status, /\.harness\/internal-skills\/|\.harness\/scripts\/harness-stage-listen|\.harness\/src\/workflow\/stage-result-events|\.claude\/skills\/orchestrator\/|\.io\/installer-backups/);
    execFileSync('git', ['check-ignore', '-v', '.harness/internal-skills/e2e-test/GUIDE.md'], { cwd: root });
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('spec paths use the canonical plan set and reject traversal', async () => {
  const root = await mkdtemp(join(tmpdir(), 'canonical-spec-path-'));
  try {
    await mkdir(join(root, '.io'));
    const planSetId = 'calculator-8762a95d-55a6-43fe-81e6-5d097396041a';
    await writeFile(join(root, '.io/worktree.json'), JSON.stringify({ ...record, workspace: root, session_directory: join(root, '.io'), plan_set_id: planSetId }));
    const script = fileURLToPath(new URL('../.harness/scripts/harness-spec-path.mjs', import.meta.url));
    assert.equal(execFileSync(process.execPath, [script, root, 'architecture-reviews/AR-CODE-STACK.yaml'], { encoding: 'utf8' }).trim(), `docs/specs/${planSetId}/architecture-reviews/AR-CODE-STACK.yaml`);
    for (const path of ['../outside', '/absolute', 'a/../b', 'a\\b']) assert.throws(() => specArtifactPath(planSetId, path));
  } finally { await rm(root, { recursive: true, force: true }); }
});

async function seedSetup(root) {
  await (await import('node:fs/promises')).mkdir(join(root, '.harness'), { recursive: true });
  await writeFile(join(root, '.harness/harness.yaml'), 'agents:\n  codex:\n    high_performance_model: example\n    high_performance_reasoning_effort: medium\n    low_performance_model: example\n    low_performance_reasoning_effort: medium\n');
  await writeFile(join(root, '.harness/context-budget.json'), '{"schema_version":1,"context_window_tokens":1000,"max_plan_tokens":600,"handoff_reserve_tokens":200}\n');
  for (const path of ['.harness/agents/EXEC.md', '.harness/agents/execution.json', 'CONTEXT.md', 'CONTEXT-MAP.md', 'docs/contracts/product.md', 'docs/contracts/architecture.md', 'docs/contracts/manifest.json', 'docs/contracts/architecture.html']) {
    await mkdir(join(root, path, '..'), { recursive: true });
    await writeFile(join(root, path), '');
  }
}

test('startup identifies a new workspace before Git initialization', async () => {
  const root = await mkdtemp(join(tmpdir(), 'startup-new-'));
  try {
    for (const path of ['.codex/skills/orchestrator/SKILL.md', '.harness/internal-skills/workflow-compose/GUIDE.md']) {
      await mkdir(join(root, path, '..'), { recursive: true });
      await writeFile(join(root, path), '');
    }
    const cli = fileURLToPath(new URL('../.harness/scripts/harness-context.mjs', import.meta.url));
    const result = JSON.parse(execFileSync(process.execPath, [cli, '--entry'], { cwd: root, encoding: 'utf8' }));
    assert.equal(result.decision_hint, 'setup_candidate');
    await assert.rejects(readFile(join(root, '.git', 'HEAD')), { code: 'ENOENT' });
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('consumer update retires writer receipt runtime and preserves project files', async () => {
  const root = await mkdtemp(join(tmpdir(), 'spec-no-writer-receipt-'));
  const sourceRoot = fileURLToPath(new URL('../', import.meta.url));
  try {
    execFileSync('git', ['init', '-q', root]);
    await protectLocalInstallArtifacts(root, sourceRoot);
    await updateProject({ sourceRoot, targetRoot: root, initialize: true, noBackup: true });
    const oldPaths = ['.harness/scripts/harness-spec-writer.mjs', '.harness/src/workflow/spec-writer.mjs', '.harness/src/workflow/spec-writer-loop.mjs'];
    const lockPath = join(root, '.harness/harness-lock.json');
    const lock = JSON.parse(await readFile(lockPath, 'utf8'));
    for (const path of oldPaths) {
      const content = `old managed ${path}`;
      const hash = createHash('sha256').update(content).digest('hex');
      await mkdir(join(root, path, '..'), { recursive: true });
      await writeFile(join(root, path), content);
      lock.files[path] = { source_path: path, installed_sha256: hash, upstream_sha256: hash };
    }
    for (const path of ['.harness/src/workflow/stage-input.mjs']) {
      const content = `previous managed ${path}`;
      const hash = createHash('sha256').update(content).digest('hex');
      await writeFile(join(root, path), content);
      lock.files[path].installed_sha256 = hash;
      lock.files[path].upstream_sha256 = hash;
    }
    await writeFile(lockPath, JSON.stringify(lock));
    await mkdir(join(root, '.harness/agents'), { recursive: true });
    await writeFile(join(root, '.harness/agents/EXEC.md'), 'project-owned\n');
    const result = await updateProject({ sourceRoot, targetRoot: root, noBackup: true });
    for (const path of oldPaths) {
      assert.ok(result.retired.includes(path));
      await assert.rejects(readFile(join(root, path)), { code: 'ENOENT' });
    }
    assert.equal(await readFile(join(root, '.harness/agents/EXEC.md'), 'utf8'), 'project-owned\n');
    const status = execFileSync('git', ['status', '--short', '--untracked-files=all'], { cwd: root, encoding: 'utf8' });
    assert.match(status, /\.harness\/agents\/EXEC\.md/);
    assert.doesNotMatch(status, /\.codex\/|\.harness\/src\//);
    execFileSync('git', ['check-ignore', '-v', '.harness/scripts/harness-native-stage.mjs'], { cwd: root });
    const runner = await readFile(join(root, '.harness/scripts/harness-native-stage.mjs'), 'utf8');
    const stageInput = await readFile(join(root, '.harness/src/workflow/stage-input.mjs'), 'utf8');
    await assert.rejects(readFile(join(root, '.harness/internal-skills/spec-me/GUIDE.md')), { code: 'ENOENT' });
    assert.doesNotMatch(runner, /spec-writer-loop|dispatchSpecWriter/);
    assert.match(stageInput, /decision-answers\.json/);
    assert.match(stageInput, /revisionWaiting/);
    const { runDoctor } = await import('../.harness/src/doctor/doctor.mjs');
    const doctor = await runDoctor({ root, sourceRoot });
    assert.equal(doctor.diagnostics.some((item) => item.code === 'execution_asset_missing'), false);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('installed readiness checks required files without validating their contents', async () => {
  const root = await mkdtemp(join(tmpdir(), 'readiness-contract-'));
  try {
    execFileSync('git', ['init', '-q', root]);
    const sourceRoot = fileURLToPath(new URL('../', import.meta.url));
    await protectLocalInstallArtifacts(root, sourceRoot);
    await updateProject({ sourceRoot, targetRoot: root, initialize: true });
    const legacyRuntimePath = '.codex/harness-runtime/src/workflow/old-runtime.mjs';
    const legacyRuntimeText = 'legacy runtime';
    await mkdir(join(root, legacyRuntimePath, '..'), { recursive: true });
    await writeFile(join(root, legacyRuntimePath), legacyRuntimeText);
    const runtimeLockPath = join(root, '.harness/harness-lock.json');
    const legacyLock = JSON.parse(await readFile(runtimeLockPath, 'utf8'));
    const legacyHash = createHash('sha256').update(legacyRuntimeText).digest('hex');
    legacyLock.files[legacyRuntimePath] = { installed_sha256: legacyHash, upstream_sha256: legacyHash, source_path: legacyRuntimePath };
    await writeFile(runtimeLockPath, JSON.stringify(legacyLock));
    const { runDoctor: inspectLegacyDoctor } = await import('../.harness/src/doctor/doctor.mjs');
    assert.ok((await inspectLegacyDoctor({ root, sourceRoot })).diagnostics.some((item) => item.code === 'legacy_runtime_present'));
    const runtimeMigration = await updateProject({ sourceRoot, targetRoot: root });
    await assert.rejects(readFile(join(root, legacyRuntimePath)), { code: 'ENOENT' });
    assert.equal(await readFile(join(runtimeMigration.backup_directory, legacyRuntimePath), 'utf8'), legacyRuntimeText);
    const { checkRetirement } = await import('../.harness/src/gates/lifecycle.mjs');
    assert.equal((await checkRetirement({ retirement: { workspace_root: root, removed_paths: ['src', '.codex/harness-runtime/src'] } })).status, 'pass');
    await assert.rejects(readFile(join(root, '.harness/internal-skills/spec-me/GUIDE.md')), { code: 'ENOENT' });
    const installedGuidance = await readFile(join(root, '.harness/internal-skills/implementation-guidance/GUIDE.md'), 'utf8');
    assert.match(installedGuidance, /<workspace_root>\/\.harness\/agents\/implementation-guidance\.md/);
    assert.match(installedGuidance, /workflow branch when committed and pushed/);
    await assert.rejects(readFile(join(root, '.harness/internal-skills/spec-me/references/adversarial-spec-review.md')), { code: 'ENOENT' });
    const installedSpecReview = await readFile(join(root, '.harness/internal-skills/spec-review/GUIDE.md'), 'utf8');
    assert.match(installedSpecReview, /pre-dispatch preparation/);
    assert.match(installedSpecReview, /substantive 회차/);
    const { updateReviewAttempt: installedReviewAttempt } = await import(`file://${join(root, '.harness/src/workflow/review-attempts.mjs')}`);
    const installedAdmission = await installedReviewAttempt({ root, scope: 'spec-installed-architecture', action: 'begin', inputs: { spec: 'hash' } });
    const installedAbort = await installedReviewAttempt({ root, scope: 'spec-installed-architecture', action: 'abort', attemptId: installedAdmission.attempt_id, reason: 'pre-dispatch preparation: missing reviewer inputs' });
    assert.equal(installedAbort.round, 1);
    const retryAdmission = await installedReviewAttempt({ root, scope: 'spec-installed-architecture', action: 'begin', inputs: { spec: 'hash' } });
    assert.equal(retryAdmission.round, 1);
    await installedReviewAttempt({ root, scope: 'spec-installed-architecture', action: 'abort', attemptId: retryAdmission.attempt_id, reason: 'pre-dispatch preparation: missing reviewer inputs' });
    const finalPreparation = await installedReviewAttempt({ root, scope: 'spec-installed-architecture', action: 'begin', inputs: { spec: 'hash' } });
    assert.equal(finalPreparation.round, 1);
    await installedReviewAttempt({ root, scope: 'spec-installed-architecture', action: 'abort', attemptId: finalPreparation.attempt_id, reason: 'pre-dispatch preparation: missing reviewer inputs' });
    await assert.rejects(installedReviewAttempt({ root, scope: 'spec-installed-architecture', action: 'begin', inputs: { spec: 'hash' } }), /preparation retry limit exhausted/);
    await installedReviewAttempt({ root, scope: 'spec-installed-architecture', action: 'resolve', reason: 'preparation recovery: reviewer inputs are available' });
    assert.equal((await installedReviewAttempt({ root, scope: 'spec-installed-architecture', action: 'begin', inputs: { spec: 'hash' } })).round, 1);
    const { inspectProjectReadiness } = await import(`file://${join(root, '.harness/src/workflow/project-readiness.mjs')}`);
    const { writeOutputSchema } = await import(`file://${join(root, '.harness/src/workflow/output-schema.mjs')}`);
    const { evaluateWorkflowCondition } = await import(`file://${join(root, '.harness/src/workflow/stage-gates.mjs')}`);
    const generatedSchemaPath = join(root, '.io', 'installed-schema.json');
    await writeOutputSchema({ root, input: { execution_id: 'installed-spec', skill: 'requirements-fix', context: { stage_id: 'requirements-fix' } }, prefix: 'runtime/executions/installed-spec', path: generatedSchemaPath });
    const generatedSchema = JSON.parse(await readFile(generatedSchemaPath, 'utf8'));
    assert.equal(Object.hasOwn(generatedSchema.properties.result.properties, 'question'), false);
    assert.ok(generatedSchema.properties.result.properties.questions);
    assert.ok(generatedSchema.properties.result.required.includes('questions'));
    assert.deepEqual(evaluateWorkflowCondition('product_diagram_required', { product_diagram_required: true }), { condition_id: 'product_diagram_required', applies: true });
    assert.deepEqual(evaluateWorkflowCondition('architecture_diagram_required', { architecture_diagram_required: false }), { condition_id: 'architecture_diagram_required', applies: false });
    const lockPath = join(root, '.harness/harness-lock.json');
    const lock = JSON.parse(await readFile(lockPath, 'utf8'));
    for (const path of ['.harness/scripts/harness-static-call.mjs', '.harness/internal-skills/static-caller/GUIDE.md']) {
      await mkdir(join(root, path, '..'), { recursive: true });
      await writeFile(join(root, path), 'legacy managed asset');
      const hash = createHash('sha256').update('legacy managed asset').digest('hex');
      lock.files[path] = { installed_sha256: hash, upstream_sha256: hash, source_path: path };
    }
    await writeFile(lockPath, JSON.stringify(lock));
    const updated = await updateProject({ sourceRoot, targetRoot: root });
    for (const path of ['.harness/scripts/harness-static-call.mjs', '.harness/internal-skills/static-caller/GUIDE.md']) {
      await assert.rejects(readFile(join(root, path)), { code: 'ENOENT' });
      assert.equal(await readFile(join(updated.backup_directory, path), 'utf8'), 'legacy managed asset');
    }
    await readFile(join(root, '.harness/scripts/harness-native-stage.mjs'));
    await (await import('node:fs/promises')).mkdir(join(root, '.harness'), { recursive: true });
    await writeFile(join(root, '.harness/harness.yaml'), 'agents:\n  codex:\n    low_performance_model: example\ntracker:\n  mode: local-markdown\n  local_markdown:\n    directory: docs/plans\n');
    const doctorRun = spawnSync(process.execPath, [join(root, '.harness/scripts/harness-doctor.mjs'), '--project', root, '--json'], { cwd: root, encoding: 'utf8' });
    const installedDoctor = JSON.parse(doctorRun.stdout);
    assert.deepEqual(installedDoctor.diagnostics.filter((item) => item.severity === 'error'), []);
    assert.equal(doctorRun.status, 0);
    assert.equal(installedDoctor.diagnostics.some((item) => item.code === 'project_preparation_required'), false, 'Doctor does not gate Harness updates on workflow preparation documents');
    assert.equal(installedDoctor.diagnostics.some((item) => item.code === 'installer_unlocked_file' && item.path.endsWith('/.harness/harness.yaml')), false);
    const { runDoctor } = await import('../.harness/src/doctor/doctor.mjs');
    const doctor = await runDoctor({ root, sourceRoot });
    assert.equal(doctor.diagnostics.some((item) => item.code === 'execution_asset_missing'), false);
    assert.equal((await inspectProjectReadiness({ workspace_root: root })).status, 'blocked');
    for (const path of ['.harness/agents/EXEC.md', 'CONTEXT.md', 'CONTEXT-MAP.md', 'docs/contracts/product.md', 'docs/contracts/architecture.md', 'docs/contracts/manifest.json', 'docs/contracts/architecture.html']) {
      await mkdir(join(root, path, '..'), { recursive: true });
      await writeFile(join(root, path), '');
    }
    assert.equal((await inspectProjectReadiness({ workspace_root: root })).status, 'pass', 'ordinary implementation does not require an E2E execution profile');
    await assert.rejects(readFile(join(root, '.harness/agents/execution.json')), { code: 'ENOENT' }, 'readiness does not create project-owned configuration');
    const { readExecutionManifest } = await import(`file://${join(root, '.harness/src/workflow/execution.mjs')}`);
    await assert.rejects(readExecutionManifest(root), { code: 'ENOENT' }, 'an actual E2E execution still requires its manifest');
    const status = execFileSync('git', ['status', '--short', '--untracked-files=all'], { cwd: root, encoding: 'utf8' });
    assert.match(status, /\.harness\/agents\/EXEC.md/);
    assert.doesNotMatch(status, /\.codex|\.agents|\.harness\/src/);
    assert.doesNotMatch(status, /\.harness\/contracts\.mjs/, 'the contract runner is ignored like every other managed file');
    assert.match(execFileSync('git', ['check-ignore', '-v', '.harness/contracts.mjs'], { cwd: root, encoding: 'utf8' }), /\.git\/info\/exclude:\d+:\/\.harness\/contracts\.mjs\t\.harness\/contracts\.mjs/);
    const ignoredHarnessFile = execFileSync('git', ['check-ignore', '-v', '.harness/scripts/harness-setup.mjs'], { cwd: root, encoding: 'utf8' });
    assert.match(ignoredHarnessFile, /\.harness\/scripts\/harness-setup\.mjs/);
    const ignoredRuntimeFile = execFileSync('git', ['check-ignore', '-v', '.harness/src/installer/update.mjs'], { cwd: root, encoding: 'utf8' });
    assert.match(ignoredRuntimeFile, /\.harness\/src\/installer\/update\.mjs/);
    await mkdir(join(root, 'src'), { recursive: true });
    await writeFile(join(root, 'src/application-change.js'), 'export const changed = true;\n');
    for (const path of ['.codex/application-notes.md', '.agents/application-skill/SKILL.md', '.harness/application-notes.md']) {
      await mkdir(join(root, path, '..'), { recursive: true });
      await writeFile(join(root, path), 'application-owned');
    }
    const visibleApplicationFile = execFileSync('git', ['status', '--short', '--untracked-files=all'], { cwd: root, encoding: 'utf8' });
    assert.match(visibleApplicationFile, /src\/application-change\.js/);
    assert.match(visibleApplicationFile, /\.codex\/application-notes\.md/);
    assert.match(visibleApplicationFile, /\.agents\/application-skill\/SKILL\.md/);
    assert.match(visibleApplicationFile, /\.harness\/application-notes\.md/);
    assert.doesNotMatch(visibleApplicationFile, /\.harness\/scripts\/harness-setup\.mjs/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('installed setup writes reusable guidance to the active linked worktree', async () => {
  const parent = await mkdtemp(join(tmpdir(), 'workspace-memory-install-'));
  const root = join(parent, 'main');
  const workspace = join(parent, 'worktree');
  try {
    await mkdir(root);
    const git = (cwd, ...args) => execFileSync('git', args, { cwd, stdio: 'pipe' });
    git(root, 'init', '-q', '-b', 'main');
    git(root, 'config', 'user.name', 'Contract');
    git(root, 'config', 'user.email', 'contract@example.test');
    await mkdir(join(root, '.harness/agents'), { recursive: true });
    const original = '# Implementation guidance\n\n## Active guidance\n\n';
    const testOriginal = '# Testing guidance\n\n## Active guidance\n\n';
    await writeFile(join(root, '.harness/agents/implementation-guidance.md'), original);
    await writeFile(join(root, '.harness/agents/testing-guidance.md'), testOriginal);
    git(root, 'add', '.harness/agents');
    git(root, '-c', 'user.name=Contract', '-c', 'user.email=contract@example.test', 'commit', '-m', 'Add workspace memory');
    git(root, 'worktree', 'add', '-q', '-b', 'memory-worktree', workspace);

    const sourceRoot = fileURLToPath(new URL('../', import.meta.url));
    await protectLocalInstallArtifacts(workspace, sourceRoot);
    await updateProject({ sourceRoot, targetRoot: workspace, initialize: true });
    await updateProject({ sourceRoot, targetRoot: workspace });
    const helper = join(workspace, '.harness/scripts/harness-victorialogs.mjs');
    execFileSync(process.execPath, [helper, 'setup', '--root', workspace, '--port', '19428', '--retention-days', '7'], { cwd: workspace, stdio: 'pipe' });

    const activeGuidance = await readFile(join(workspace, '.harness/agents/implementation-guidance.md'), 'utf8');
    assert.match(activeGuidance, /opentelemetry-local-observability-v2/);
    assert.equal(await readFile(join(root, '.harness/agents/implementation-guidance.md'), 'utf8'), original);
    assert.equal(await readFile(join(root, '.harness/agents/testing-guidance.md'), 'utf8'), testOriginal);
    const worktreeStatus = git(workspace, 'status', '--short', '--untracked-files=all').toString('utf8');
    assert.match(worktreeStatus, /\.harness\/agents\/implementation-guidance\.md/);
    assert.match(worktreeStatus, /\.harness\/agents\/testing-guidance\.md/);
    assert.match(worktreeStatus, /\.harness\/agents\/EXEC\.md/);
    assert.doesNotMatch(worktreeStatus, /\.harness\/scripts\/harness-victorialogs\.mjs/);
    assert.throws(() => execFileSync(process.execPath, [helper, 'setup', '--root', workspace, '--shared-guidance-root', root], { cwd: workspace, stdio: 'pipe' }));
  } finally { await rm(parent, { recursive: true, force: true }); }
});

test('installed local tracker progresses split plans without Beads', async () => {
  const root = await mkdtemp(join(tmpdir(), 'local-plan-contract-'));
  try {
    execFileSync('git', ['init', '-q', root]);
    const sourceRoot = fileURLToPath(new URL('../', import.meta.url));
    await protectLocalInstallArtifacts(root, sourceRoot);
    await updateProject({ sourceRoot, targetRoot: root, initialize: true });
    await updateProject({ sourceRoot, targetRoot: root });
    const answerGuide = await readFile(join(root, '.codex/skills/orchestrator/references/input.md'), 'utf8');
    assert.match(answerGuide, /harness\.mjs reply --text/);
    assert.match(answerGuide, /“모두 추천” 같은 일괄 답변은 사용자에게 제시된 질문 묶음에만 적용한다/);
    const installedOrchestrator = await readFile(join(root, '.codex/skills/orchestrator/SKILL.md'), 'utf8');
    assert.doesNotMatch(installedOrchestrator, /\]\(references\//);
    await writeFile(join(root, 'consumer-change.txt'), 'visible application change');
    const consumerStatus = execFileSync('git', ['status', '--short', '--untracked-files=all'], { cwd: root, encoding: 'utf8' });
    assert.match(consumerStatus, /consumer-change\.txt/);
    assert.doesNotMatch(consumerStatus, /\.harness\/internal-skills\/|\.agents\/skills\/|\.harness\/src\/|\.io\//);
    for (const path of ['.codex/skills/orchestrator/references/input.md', '.codex/skills/orchestrator/SKILL.md']) {
      execFileSync('git', ['check-ignore', '-v', path], { cwd: root });
    }
    assert.equal(await readFile(join(root, 'consumer-change.txt'), 'utf8'), 'visible application change');
    assert.equal((await runDoctor({ root, sourceRoot })).diagnostics.some((item) => item.code === 'execution_asset_missing'), false);
    await (await import('node:fs/promises')).mkdir(join(root, '.harness'), { recursive: true });
    await writeFile(join(root, '.harness/harness.yaml'), 'tracker:\n  mode: local-markdown\n  local_markdown:\n    directory: docs/plans\n');
    await mkdir(join(root, 'docs/plans/calculator'), { recursive: true });
    await writeFile(join(root, 'docs/plans/calculator/calculator.md'), '---\nstatus: planned\n---\n# 계산기\n');
    const { syncTrackerStatus, readTrackerStatus } = await import(`file://${join(root, '.harness/src/tracker/lifecycle.mjs')}`);
    const ticket_ref = 'docs/plans/calculator/calculator.md';
    assert.equal((await syncTrackerStatus({ workspace_root: root, ticket_ref, status: 'in-progress' })).status, 'pass');
    assert.equal((await readTrackerStatus({ workspace_root: root, ticket_ref })).canonical_status, 'in-progress');
    assert.match(execFileSync('git', ['status', '--short', '--untracked-files=all'], { cwd: root, encoding: 'utf8' }), /docs\/plans\/calculator\/calculator.md/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('compose enters requirements workflow when project preparation documents are incomplete', async () => {
  const parent = await mkdtemp(join(tmpdir(), 'compose-unprepared-'));
  const root = join(parent, 'project');
  try {
    await mkdir(root);
    const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: 'pipe' });
    git('init', '-q', '-b', 'main');
    git('-c', 'user.name=Contract', '-c', 'user.email=contract@example.test', 'commit', '--allow-empty', '-m', 'Initial');
    const sourceRoot = fileURLToPath(new URL('../', import.meta.url));
    await protectLocalInstallArtifacts(root, sourceRoot);
    await updateProject({ sourceRoot, targetRoot: root, initialize: true });
    await seedSetup(root);
    await rm(join(root, '.harness/agents/EXEC.md'));
    await mkdir(join(root, 'docs/agents'), { recursive: true });
    await writeFile(join(root, 'docs/agents/EXEC.md'), 'legacy execution instructions');
    git('add', '.gitignore', 'CONTEXT.md', 'CONTEXT-MAP.md', 'docs', '.harness/agents');
    git('-c', 'user.name=Contract', '-c', 'user.email=contract@example.test', 'commit', '-m', 'Incomplete setup');
    assert.equal((await runDoctor({ root, sourceRoot })).diagnostics.some(({ code }) => code === 'project_preparation_required'), false);
    const composed = JSON.parse(execFileSync(process.execPath, [join(root, '.harness/scripts/harness-compose-workspace.mjs'), '--root', root, '--plan-set-id', 'calculator', '--request', '계산기', '--execution-id', 'compose-1'], { cwd: root, encoding: 'utf8' }));
    assert.match(composed.plan_set_id, /^calculator-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    const worktrees = git('worktree', 'list', '--porcelain').split('\n').filter((line) => line.startsWith('worktree ')).map((line) => line.slice(9));
    assert.equal(worktrees.length, 2);
    const active = JSON.parse(await readFile(join(worktrees[1], '.io/worktree.json'), 'utf8'));
    assert.equal(active.state, 'active');
    assert.equal(active.outcome ?? null, null);
    assert.equal(git('status', '--short'), '');
    await finishWorkflowWorktree({ workspace_root: worktrees[1], repository_root: root, worktree_id: active.worktree_id, outcome: 'aborted' });
  } finally { await rm(parent, { recursive: true, force: true }); }
});

test('compose creates input only in the worktree and leaves main without .io', async () => {
  const parent = await mkdtemp(join(tmpdir(), 'compose-location-contract-'));
  const root = join(parent, 'project');
  let tree;
  try {
    await mkdir(root);
    const git = (...args) => execFileSync('git', args, { cwd: root, stdio: 'pipe' });
    git('init', '-q', '-b', 'main');
    git('-c', 'user.name=Contract', '-c', 'user.email=contract@example.test', 'commit', '--allow-empty', '-m', 'Initial');
    const sourceRoot = fileURLToPath(new URL('../', import.meta.url));
    await protectLocalInstallArtifacts(root, sourceRoot);
    await updateProject({ sourceRoot, targetRoot: root, initialize: true });
    await updateProject({ sourceRoot, targetRoot: root });
    await seedSetup(root);
    await writeFile(join(root, 'application.txt'), 'Application-owned content');
    await (await import('node:fs/promises')).mkdir(join(root, '.harness'), { recursive: true });
    await writeFile(join(root, '.harness/harness.yaml'), 'agents:\n  provider: codex\n  codex:\n    high_performance_model: gpt-6-luna\n    high_performance_reasoning_effort: medium\n    low_performance_model: gpt-6-luna-mini\n    low_performance_reasoning_effort: medium\n');
    git('add', '.gitignore', 'application.txt', 'CONTEXT.md', 'CONTEXT-MAP.md', 'docs', '.harness/agents');
    git('-c', 'user.name=Contract', '-c', 'user.email=contract@example.test', 'commit', '-m', 'Application');
    const workflowBinding = { provider: 'codex', model: 'gpt-6-luna', reasoning_effort: 'medium' };
    // A binding for a different provider than the current orchestrator is refused before creating a worktree.
    const claudeConfig = await readFile(join(root, '.harness/harness.yaml'), 'utf8');
    await (await import('node:fs/promises')).mkdir(join(root, '.harness'), { recursive: true });
    await writeFile(join(root, '.harness/harness.yaml'), 'agents:\n  provider: claude-code\n  claude-code:\n    high_performance_model: haiku\n    high_performance_reasoning_effort: medium\n    low_performance_model: haiku\n    low_performance_reasoning_effort: medium\n');
    const mixed = spawnSync(process.execPath, [join(root, '.harness/scripts/harness-compose-workspace.mjs'), '--root', root, '--plan-set-id', 'calculator-web-app', '--request', '작은 계산기 웹 앱', '--execution-id', 'compose-mixed', '--orchestrator-provider', 'claude-code', '--orchestrator-session-id', record.worktree_id], { cwd: root, encoding: 'utf8', env: { ...process.env, HARNESS_WORKFLOW_BINDING: JSON.stringify(workflowBinding) } });
    assert.notEqual(mixed.status, 0);
    assert.match(mixed.stderr, /Workflow binding provider must match the current orchestrator provider/);
    assert.equal(execFileSync('git', ['worktree', 'list'], { cwd: root, encoding: 'utf8' }).trim().split('\n').length, 1);
    await (await import('node:fs/promises')).mkdir(join(root, '.harness'), { recursive: true });
    await writeFile(join(root, '.harness/harness.yaml'), claudeConfig);
    tree = JSON.parse(execFileSync(process.execPath, [join(root, '.harness/scripts/harness-compose-workspace.mjs'), '--root', root, '--plan-set-id', 'calculator-web-app', '--request', '작은 계산기 웹 앱', '--execution-id', 'compose-1', '--orchestrator-provider', 'codex', '--orchestrator-session-id', record.worktree_id], { cwd: root, encoding: 'utf8', env: { ...process.env, HARNESS_WORKFLOW_BINDING: JSON.stringify(workflowBinding) } }));
    assert.deepEqual(tree.workflow_binding, workflowBinding);
    // The relative refs keep their old shape. `refs` names each base and holds the absolute path, so the next read joins nothing.
    assert.match(tree.input_path, /^\.io\/[^/]+\/workflow-compose\/compose-1\/input\.json$/);
    assert.equal(tree.result_ref, 'runtime/executions/compose-1/result.json');
    assert.deepEqual(tree.refs.input_path, { base: 'workspace', path: tree.input_path, absolute: join(tree.workspace, tree.input_path) });
    assert.deepEqual(tree.refs.result_ref, { base: 'session_directory', path: tree.result_ref, absolute: join(tree.session_directory, tree.result_ref) });
    assert.deepEqual(tree.refs.return_path, { base: 'session_directory', path: 'runtime/executions/compose-1/return.json', absolute: join(tree.session_directory, 'runtime/executions/compose-1/return.json') });
    assert.deepEqual(tree.refs.worktree_ref, { base: 'absolute', path: tree.worktree_ref, absolute: tree.worktree_ref });
    for (const name of ['input_path', 'result_ref', 'return_path']) assert.equal(JSON.parse(await readFile(tree.refs[name].absolute, 'utf8')).execution_id, 'compose-1', `${name} reads the compose record`);
    // Compose records its start like every other stage, and replaying the log reproduces the stored compose entry (ADR-015).
    const composeLog = await readStageEvents(stageEventsPath(tree.session_directory));
    assert.deepEqual(composeLog.events.filter((event) => event.stage === 'workflow-compose').map((event) => [event.kind, event.execution_id, event.status]), [['stage_started', 'compose-1', 'running'], ['stage_finished', 'compose-1', 'completed']]);
    const composeEntry = JSON.parse(await readFile(join(tree.session_directory, 'runtime/orchestrator/state.json'), 'utf8')).stages['workflow-compose'];
    const composeReplay = replayStages(composeLog.events);
    assert.equal(composeReplay.complete, true);
    assert.deepEqual(composeReplay.stages['workflow-compose'], { status: composeEntry.status, code: composeEntry.code ?? null, execution_id: composeEntry.execution_id, native_agent_id: composeEntry.native_agent_id ?? null, attempts_count: composeEntry.attempts?.length ?? 0, stale_reopened_for: composeEntry.stale?.reopened_for ?? null });
    // The lookups the orchestrator got wrong: the checkout that ran compose, and the worktree root for a session-relative ref.
    await assert.rejects(readFile(join(root, tree.input_path)), { code: 'ENOENT' });
    await assert.rejects(readFile(join(tree.workspace, tree.result_ref)), { code: 'ENOENT' });
    // worktree.json has no top-level execution_id; the compose execution is the owner entry's right after compose.
    const canonical = JSON.parse(await readFile(tree.worktree_ref, 'utf8'));
    assert.equal(canonical.execution_id, undefined);
    assert.deepEqual(tree.worktree_record, { ref: tree.worktree_ref, plan_set_id: canonical.plan_set_id, branch: canonical.branch, state: 'active', orchestrator: { field: 'agent_sessions.orchestrator', provider: 'codex', session_id: record.worktree_id, execution_id: 'compose-1' } });
    assert.equal(canonical.agent_sessions.orchestrator.execution_id, 'compose-1');
    const found = await findExecutionInput(tree.workspace, 'compose-1');
    assert.equal(found.workspace, tree.workspace);
    assert.equal(found.input.workspace_root, undefined);
    assert.equal(found.input.session_directory, undefined);
    assert.equal(found.input.context.codex_session_id, undefined);
    assert.equal(found.input.context.orchestrator_provider, 'codex');
    assert.equal(found.input.context.orchestrator_session_id, record.worktree_id);
    assert.equal(found.input.scope, '작은 계산기 웹 앱');
    assert.equal(found.input.context.control_session_directory, undefined);
    assert.deepEqual(found.input.input_refs, []);
    const { resolveSkillSession, validateSkillInput, validateSkillReturn, resolveSkillBinding } = await import(`file://${join(tree.workspace, '.harness/src/workflow/stage-runtime.mjs')}`);
    await validateSkillInput({ root: tree.workspace, input: found.input });
    await assert.rejects(validateSkillInput({ root: tree.workspace, input: { ...found.input, context: { worktree_ref: found.input.context.worktree_ref } } }), /required/);
    const foreign = join(parent, 'foreign');
    await mkdir(foreign);
    execFileSync('git', ['init', '-q', foreign]);
    await mkdir(join(foreign, '.io'));
    await assert.rejects(resolveSkillSession(tree.workspace, join(foreign, '.io')), /must share the workspace Git common directory/);
    const result = { schema_version: 1, execution_id: 'compose-1', skill: 'workflow-compose', status: 'completed', code: 'OK', summary: '준비 완료', artifacts: [], worktree_ref: join(tree.session_directory, 'worktree.json'), questions: [] };
    const envelope = { schema_version: 1, execution_id: 'compose-1', skill: 'workflow-compose', status: 'completed', code: 'OK', result_ref: 'runtime/executions/compose-1/result.json', result };
    assert.equal((await validateSkillReturn({ root: tree.workspace, input: found.input, envelope })).valid, true);
    const next = JSON.parse(execFileSync(process.execPath, [join(tree.workspace, '.harness/scripts/harness-prepare-input.mjs'), '--verbose', '--worktree-ref', result.worktree_ref, '--stage-id', 'grilling'], { cwd: tree.workspace, encoding: 'utf8' }));
    assert.equal(next.input.context.orchestrator_provider, 'codex');
    assert.equal(next.input.context.provider, workflowBinding.provider);
    assert.deepEqual(next.input.context.workflow_binding, workflowBinding);
    // A sub-agent's model is asked for through the binding command, never carried in the stage input.
    assert.equal(Object.hasOwn(next.input.context, 'subagent_binding'), false);
    assert.deepEqual(await resolveSkillBinding({ root: tree.workspace, skill: 'grilling', workflowBinding: next.input.context.workflow_binding }), { skill: 'grilling', provider: 'codex', model_tier: 'low_performance', model: 'gpt-6-luna', reasoning_effort: 'medium' });
    assert.deepEqual(await resolveSkillBinding({ root: tree.workspace, skill: 'plantuml-diagrams' }), { skill: 'plantuml-diagrams', provider: 'codex', model_tier: 'low_performance', model: 'gpt-6-luna', reasoning_effort: 'medium' });
    const roleBinding = JSON.parse(execFileSync(process.execPath, [join(tree.workspace, '.harness/scripts/harness-stage-runtime.mjs'), 'binding', '--root', tree.workspace, '--skill', 'plantuml-diagrams'], { cwd: tree.workspace, encoding: 'utf8' }));
    assert.equal(roleBinding.provider, 'codex');
    assert.equal(roleBinding.model, 'gpt-6-luna');
    assert.equal(roleBinding.reasoning_effort, 'medium');
    assert.equal(next.input.context.orchestrator_session_id, record.worktree_id);
    assert.equal(next.input.shared_guidance_root, undefined);
    const mismatched = { ...next.input, execution_id: 'provider-mismatch', context: { ...next.input.context, orchestrator_provider: 'claude-code' } };
    await writeExecutionInput(tree.workspace, mismatched, tree.plan_set_id);
    assert.throws(() => execFileSync(process.execPath, [join(tree.workspace, '.harness/scripts/harness-native-stage.mjs'), 'start', '--root', tree.workspace, '--worktree-ref', result.worktree_ref, '--execution-id', 'provider-mismatch'], { cwd: tree.workspace, stdio: 'pipe' }), /Execution provider must match/);
    await rm(join(tree.workspace, '.harness/agents/EXEC.md'));
    assert.equal((await validateSkillReturn({ root: tree.workspace, input: found.input, envelope })).valid, true, 'compose may hand off to requirements while implementation readiness is incomplete');
    await assert.rejects(readFile(join(root, '.io', 'runtime', 'orchestrator', 'workflow.json')), { code: 'ENOENT' });
    const { lstat } = await import('node:fs/promises');
    await assert.rejects(lstat(join(root, '.io')), { code: 'ENOENT' });
    await writeFile(join(tree.workspace, 'application.txt'), 'Visible application change');
    const status = execFileSync('git', ['status', '--short'], { cwd: tree.workspace, encoding: 'utf8' });
    assert.match(status, /application.txt/);
    assert.doesNotMatch(status, /\.io|\.codex|\.agents/);
    execFileSync('git', ['check-ignore', '-v', '.io/worktree.json'], { cwd: tree.workspace });
  } finally {
    if (tree) await finishWorkflowWorktree({ workspace_root: tree.workspace, repository_root: root });
    await rm(parent, { recursive: true, force: true });
  }
});

test('stage enum defines allowed skill values', () => {
  assert.equal(WORKTREE_STAGE.WORKFLOW_COMPOSE, 'workflow-compose');
  assert.equal(WORKTREE_STAGE.SPEC_ME, 'spec-me');
  assert.throws(() => parse({ ...record, current_stage: 'unknown' }), /Invalid worktree current_stage/);
});

test('worktree record accepts lifecycle states and defaults source workspace', () => {
  for (const state of ['allocating', 'active', 'archived', 'removed', 'cleanup-failed']) {
    assert.equal(parse({ ...record, state }).source_workspace, record.return_root);
  }
  assert.equal(parse({ ...record, plan_set_id: 'calculator-web-app' }).plan_set_id, 'calculator-web-app');
  assert.throws(() => parse({ ...record, state: 'created' }), /Invalid worktree/);
  assert.throws(() => parse({ ...record, plan_set_id: '../outside' }), /Invalid plan_set_id/);
  assert.throws(() => parse({ ...record, workspace: 'relative' }), /Invalid worktree/);
  assert.equal(parse({ ...record, current_stage: 'workflow-compose' }).current_stage, 'workflow-compose');
  assert.throws(() => parse({ ...record, current_stage: '../spec' }), /Invalid worktree current_stage/);
});

test('worktree record validates agent session identifiers', () => {
  const agent_sessions = { 'stage:spec': { session_id: record.worktree_id, execution_id: 'spec-1' } };
  assert.deepEqual(parse({ ...record, agent_sessions }).agent_sessions, agent_sessions);
  assert.throws(() => parse({ ...record, agent_sessions: { 'stage:spec': { session_id: 'bad', execution_id: 'spec-1' } } }), /Invalid worktree agent session/);
});

test('workflow binding is validated and retained on canonical worktree records', () => {
  const workflow_binding = { provider: 'codex', model: 'gpt-6-luna', reasoning_effort: 'medium' };
  assert.deepEqual(parse({ ...record, workflow_binding }).workflow_binding, workflow_binding);
  assert.deepEqual(parseWorkflowBinding(JSON.stringify(workflow_binding)), workflow_binding);
  assert.throws(() => parse({ ...record, workflow_binding: { ...workflow_binding, provider: 'unknown' } }), /Invalid HARNESS_WORKFLOW_BINDING/);
  assert.throws(() => parseWorkflowBinding(JSON.stringify({ ...workflow_binding, model: 'haiku with spaces' })), /Invalid HARNESS_WORKFLOW_BINDING/);
  assert.throws(() => parseWorkflowBinding(JSON.stringify({ ...workflow_binding, extra: true })), /Invalid HARNESS_WORKFLOW_BINDING/);
});

test('workspace preparation records completion without selecting a workflow stage', async () => {
  const root = await mkdtemp(join(tmpdir(), 'workflow-contract-'));
  try {
    execFileSync('git', ['init', '-q', root]);
    const session = join(root, '.io');
    const directory = join(session, 'runtime', 'orchestrator');
    await mkdir(directory, { recursive: true });
    const input = { skill: 'workflow-compose', execution_id: 'compose-1', session_directory: session, context: { stage_id: 'workflow-compose' } };
    await recordExecutionState({ root, input, binding: { model: 'example', reasoning_effort: 'low' }, status: 'completed', code: 'OK' });
    const state = JSON.parse(await readFile(join(directory, 'state.json'), 'utf8'));
    assert.equal(state.status, 'created');
    assert.equal(state.current_stage, 'workflow-compose');
    assert.equal(state.workflow_ref, null);
    await assert.rejects(readFile(join(directory, 'workflow.json')), { code: 'ENOENT' });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('the installed workflow routes a Harness update to maintenance without composing a workflow', async () => {
  const root = await mkdtemp(join(tmpdir(), 'harness-update-routing-'));
  const sourceRoot = fileURLToPath(new URL('../', import.meta.url));
  try {
    const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: 'pipe' });
    git('init', '-q', '-b', 'main');
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '--allow-empty', '-qm', 'base');
    await protectLocalInstallArtifacts(root, sourceRoot);
    await updateProject({ sourceRoot, targetRoot: root, initialize: true });
    await rm(join(root, '.harness/src/workflow/request-routing.mjs'));
    assert.ok((await runDoctor({ root, sourceRoot })).diagnostics.some(({ code, path }) => code === 'execution_asset_missing' && path?.endsWith('request-routing.mjs')));
    await updateProject({ sourceRoot, targetRoot: root });
    await writeFile(join(root, 'app.mjs'), 'application owned\n');
    await mkdir(join(root, 'docs/contracts'), { recursive: true });
    await writeFile(join(root, 'docs/contracts/project.md'), 'project contract\n');
    assert.match(await readFile(join(root, '.claude/skills/orchestrator/SKILL.md'), 'utf8'), /^disable-model-invocation: true$/m);
    const before = git('worktree', 'list', '--porcelain');
    const result = spawnSync(process.execPath, [join(root, '.harness/scripts/harness-compose-workspace.mjs'), '--root', root, '--plan-set-id', 'harness-update', '--request', '하네스 업데이트해', '--execution-id', 'update-attempt'], { cwd: root, encoding: 'utf8' });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Harness update is maintenance/);
    assert.equal(git('worktree', 'list', '--porcelain'), before);
    assert.equal(await readFile(join(root, 'app.mjs'), 'utf8'), 'application owned\n');
    const status = git('status', '--short', '--untracked-files=all');
    assert.match(status, /app\.mjs/);
    assert.match(status, /docs\/contracts\/project\.md/);
    assert.doesNotMatch(status, /request-routing\.mjs/);
    git('check-ignore', '-v', '.harness/src/workflow/request-routing.mjs');
    assert.equal((await runDoctor({ root, sourceRoot })).diagnostics.some(({ code, path }) => code === 'execution_asset_missing' && path?.endsWith('request-routing.mjs')), false);
    const { isHarnessUpdateRequest } = await import('../.harness/src/workflow/request-routing.mjs');
    for (const request of ['하네스 업데이트해', 'Harness 업데이트 해줘', 'update the harness', 'refresh harness runtime']) assert.equal(isHarnessUpdateRequest(request), true, request);
    assert.equal(isHarnessUpdateRequest('하네스 업데이트 기능을 구현해'), false);
  } finally { await rm(root, { recursive: true, force: true }); }
});
