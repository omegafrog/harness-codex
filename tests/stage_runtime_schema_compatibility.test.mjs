import assert from 'node:assert/strict';
import { access, chmod, mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { updateProject, discoverManagedAssetPaths } from '../.harness/src/installer/update.mjs';
import { protectLocalInstallArtifacts } from '../.harness/src/installer/local-exclude.mjs';
import { runDoctor } from '../.harness/src/doctor/doctor.mjs';
import { join } from 'node:path';
import test from 'node:test';
import { bindNativeReviewer } from './support/native-reviewer.mjs';
import { validateOutputFormat, writeOutputSchema } from '../.harness/src/workflow/output-schema.mjs';
import { TACTICAL_DESIGN_STAGES } from '../.harness/src/workflow/worktree-stages.mjs';

const schemas = '.harness/schemas';
const legacyTierDirectory = ['.codex', 'internal-skills', ['skill', 'execution'].join('-')].join('/');
const readJson = async (path) => JSON.parse(await readFile(path, 'utf8'));

test('flow schemas expose only the questions array', async () => {
  const files = await readdir(join(schemas, 'flows'));
  const canonicalQuestion = await readJson(join(schemas, 'question.schema.json'));
  for (const file of files.filter((name) => name.endsWith('.schema.json'))) {
    const schema = await readJson(join(schemas, 'flows', file));
    assert.equal(Object.hasOwn(schema.properties, 'question'), false, file);
    assert.ok(schema.properties.questions);
    assert.ok(schema.required.includes('questions'));
    const item = schema.properties.questions.items;
    assert.ok(item.required.includes('title'), file);
    assert.equal(Object.hasOwn(item.properties, 'question'), false, file);
    for (const key of ['gap_ref', 'follows_from']) assert.deepEqual(item.properties[key], canonicalQuestion.properties[key], `${file}: ${key} uses the canonical question contract`);
  }
});

test('the strict flow result validator accepts a question citing a reviewed gap', async () => {
  const schema = await readJson(join(schemas, 'flows/common.schema.json'));
  const item = schema.properties.questions.items;
  const question = {
    question_id: 'requirements-1:2', title: '저장 실패 때 무엇을 보여 줄까요?',
    gap_ref: { biz: 'BIZ-01', gap: 1 }, follows_from: ['requirements-1:1'],
    options: [{ id: 'a', label: '실패 안내', consequence: '실패 상태를 알린다' }, { id: 'b', label: '그대로 둔다', consequence: '화면을 유지한다' }],
    recommended_option_id: 'a', rationale: '결과를 정해야 한다',
  };
  const validated = validateOutputFormat(question, item);
  assert.equal(validated.valid, true, JSON.stringify(validated.errors));
});

test('generated output schemas expose questions without a singular result field', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'harness-output-schema-'));
  try {
    for (const skill of ['requirements-fix', 'workflow-compose']) {
      const path = join(directory, `${skill}.schema.json`);
      await writeOutputSchema({ root: process.cwd(), input: { execution_id: 'check', skill }, prefix: 'runtime/executions/check', path });
      const schema = await readJson(path);
      await writeOutputSchema({ root: process.cwd(), input: { execution_id: 'check', skill }, prefix: 'runtime/executions/check', path });
      assert.deepEqual(await readJson(path), schema);
      assert.equal(Object.hasOwn(schema.properties, 'execution_id'), false);
      assert.equal(Object.hasOwn(schema.properties.result.properties, 'execution_id'), false);
      assert.equal(Object.hasOwn(schema, 'anyOf'), false);
      assert.match(schema.properties.status.description, /Keep status and code paired/);
      assert.equal(Object.hasOwn(schema.properties.result.properties, 'question'), false);
      assert.equal(schema.properties.result.required.includes('question'), false);
      assert.ok(Object.hasOwn(schema.properties.result.properties, 'questions'));
      assert.ok(schema.properties.result.required.includes('questions'));
      const item = schema.properties.result.properties.questions.items;
      assert.ok(item.required.includes('title'));
      assert.equal(Object.hasOwn(item.properties, 'question'), false);
      const canonicalQuestion = await readJson(join(schemas, 'question.schema.json'));
      for (const key of ['gap_ref', 'follows_from']) assert.deepEqual(item.properties[key], canonicalQuestion.properties[key], `${skill}: ${key} follows question.schema.json`);
      const option = (id) => ({ id, label: id, consequence: id, effect: id, example: id, excludes: [], evidence: [], ...(skill === 'requirements-fix' ? { scope_effect: 'within' } : {}) });
      const validReference = { question_id: 'check:1', title: 'Decision', options: [option('a'), option('b')], recommended_option_id: 'a', rationale: 'Because', decision_kind: null, context: { settled_rules: ['Rule'], why_now: 'Needed now' } };
      const validCheck = validateOutputFormat({ ...validReference, follows_from: ['earlier-run:2'], gap_ref: { biz: 'BIZ-1', gap: 1 } }, item);
      assert.equal(validCheck.valid, true, JSON.stringify(validCheck.errors));
      assert.equal(validateOutputFormat({ ...validReference, follows_from: ['not-a-question-id'] }, item).valid, false);
      assert.equal(validateOutputFormat({ ...validReference, gap_ref: { biz: 'BIZ-1', gap: 0 } }, item).valid, false);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('reusing an execution schema accepts the previous artifact shape and refuses altered or linked files', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'harness-schema-reuse-'));
  const path = join(directory, 'schema.json');
  const options = { root: process.cwd(), input: { execution_id: 'check', skill: 'requirements-fix' }, prefix: 'runtime/executions/check', path };
  try {
    await writeOutputSchema(options);
    const schema = await readJson(path);
    const artifacts = schema.properties.result.properties.artifacts;
    assert.deepEqual(artifacts.items.required, ['base', 'path', 'kind']);
    assert.match(artifacts.items.description, /runner fingerprints artifacts/);
    const questionItem = schema.properties.result.properties.questions.items;
    assert.ok(questionItem.properties.gap_ref);
    assert.ok(questionItem.properties.follows_from);
    delete questionItem.properties.gap_ref;
    delete questionItem.properties.follows_from;
    await writeFile(path, JSON.stringify(schema));
    await writeOutputSchema(options);
    assert.deepEqual(await readJson(path), schema, 'a prepared execution retains its earlier optional question contract');
    artifacts.items = (await readJson(join(schemas, 'flows/common.schema.json'))).properties.artifacts.items;
    await writeFile(path, JSON.stringify(schema));
    await writeOutputSchema(options);
    assert.deepEqual(await readJson(path), schema);
    await writeFile(path, '{}');
    await assert.rejects(writeOutputSchema(options), /does not match/);
    await rm(path);
    await symlink(join(directory, 'target.json'), path);
    await assert.rejects(writeOutputSchema(options), /regular unshared file/);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('implementation stages must declare unplanned additions in their structured result', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'harness-unplanned-schema-'));
  try {
    const generate = async (skill) => {
      const path = join(directory, `${skill}.schema.json`);
      await writeOutputSchema({ root: process.cwd(), input: { execution_id: 'check', skill }, prefix: 'runtime/executions/check', path });
      return (await readJson(path)).properties.result;
    };
    for (const skill of ['implement', 'implement-wrapper']) {
      const result = await generate(skill);
      assert.ok(result.required.includes('unplanned_additions'), skill);
      assert.deepEqual(result.properties.unplanned_additions.items.required, ['id', 'summary', 'evidence', 'benefit', 'cost', 'rule_impact', 'plain_explanation']);
      assert.ok(result.required.includes('commit_request'), skill);
      assert.equal(Object.hasOwn(result.properties, 'commit_sha'), false);
    }
    const other = await generate('to-ticket');
    assert.equal(Object.hasOwn(other.properties, 'unplanned_additions'), false);
    assert.equal(other.required.includes('unplanned_additions'), false);
    assert.equal(Object.hasOwn(other.properties, 'commit_request'), false);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('provider output schemas share the provider-neutral status and code contract', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'harness-provider-schema-'));
  try {
    const input = { execution_id: 'provider-check', skill: 'requirements-fix' };
    for (const provider of ['codex', 'claude-code']) await writeOutputSchema({ root: process.cwd(), input, prefix: 'runtime/executions/provider-check', path: join(directory, `${provider}.json`), provider });
    const codex = await readJson(join(directory, 'codex.json'));
    const claude = await readJson(join(directory, 'claude-code.json'));
    assert.match(codex.properties.status.description, /Keep status and code paired/);
    assert.match(claude.properties.status.description, /Keep status and code paired/);
    assert.deepEqual(codex, claude);
    assert.equal(Object.hasOwn(claude, 'anyOf'), false);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('input context types canonical and legacy profile keys', async () => {
  const schema = await readJson(join(schemas, 'input.schema.json'));
  for (const key of ['agent_profile', 'role']) {
    assert.equal(schema.properties.context.properties[key].type, 'string');
    assert.match('spec_document_writer', new RegExp(schema.properties.context.properties[key].pattern));
  }
});

test('installed stage accepts changed documents while preserving review snapshots', async () => {
  const root = await mkdtemp(join(tmpdir(), 'harness-mutable-artifact-'));
  const sourceRoot = fileURLToPath(new URL('../', import.meta.url));
  try {
    execFileSync('git', ['init', '-q', root]);
    await protectLocalInstallArtifacts(root, sourceRoot);
    const managedAssets = await discoverManagedAssetPaths(sourceRoot);
    assert.equal(managedAssets.includes('.codex/agents/tracker_publisher.toml'), false, 'the retired publisher profile is not installed');
    assert.ok(managedAssets.includes('.harness/scripts/harness-native-stage.mjs'));
    assert.ok(managedAssets.includes('.claude/harness/scripts/harness-claude-orchestrator.mjs'));
    assert.ok(managedAssets.includes('.harness/scripts/harness-output-schema.mjs'));
    assert.ok(managedAssets.includes('.harness/schemas/return.schema.json'));
    assert.ok(managedAssets.includes('.codex/skills/orchestrator/references/dispatch.md'));
    assert.equal(managedAssets.some((path) => path.startsWith(`${legacyTierDirectory}/`)), false, 'retired shared execution assets are not installed');
    assert.ok(managedAssets.includes('.harness/src/workflow/providers/index.mjs'));
    assert.ok(managedAssets.includes('.codex/harness/providers/codex.mjs'));
    assert.ok(managedAssets.includes('.claude/harness/providers/claude-code.mjs'));
    assert.ok(managedAssets.includes('.claude/agents/spec_reviewer.md'));
    assert.ok(managedAssets.includes('.claude/skills/orchestrator/SKILL.md'));
    assert.equal(managedAssets.includes('.harness/internal-skills/tracker-publish/GUIDE.md'), false, 'the retired publisher GUIDE is not installed');
    await updateProject({ sourceRoot, targetRoot: root, initialize: true });
    await updateProject({ sourceRoot, targetRoot: root });
    for (const path of ['.harness/internal-skills/technology-selection/GUIDE.md', '.codex/skills/orchestrator/references/workflow-map.md', '.harness/schemas/return.schema.json']) {
      assert.ok((await readFile(join(root, path), 'utf8')).length > 0);
      execFileSync('git', ['check-ignore', '-v', path], { cwd: root });
    }
    for (const provider of ['.codex', '.claude']) {
      await assert.rejects(readFile(join(root, provider, 'skills/technology-selection/SKILL.md')), { code: 'ENOENT' });
      assert.doesNotMatch(await readFile(join(root, provider, 'skills/orchestrator/SKILL.md'), 'utf8'), /workflow-map\.md/);
      assert.ok((await readFile(join(root, provider, 'skills/orchestrator/references/workflow-map.md'), 'utf8')).length > 0);
      assert.ok((await readFile(join(root, provider, 'skills/orchestrator/references/../../../../.harness/internal-skills/technology-selection/GUIDE.md'), 'utf8')).length > 0);
    }
    const { validateSkillInput, validateSkillReturn } = await import(`file://${join(root, '.harness/src/workflow/stage-runtime.mjs')}`);
    const { inspectClaudeOrchestratorHook } = await import(`file://${join(root, '.claude/harness/installer/claude-orchestrator-hook.mjs')}`);
    const codex = await import(`file://${join(root, '.codex/harness/providers/codex.mjs')}`);
    await writeFile(join(root, 'app.txt'), 'application');
    execFileSync('git', ['add', 'app.txt'], { cwd: root });
    execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'fixture'], { cwd: root });
    const linked = join(root, '.io/linked');
    await mkdir(join(root, '.io'), { recursive: true });
    execFileSync('git', ['worktree', 'add', '-qb', 'linked', linked], { cwd: root });
    await mkdir(join(linked, '.codex'), { recursive: true });
    await (await import('node:fs/promises')).mkdir(join(linked, '.harness'), { recursive: true });
    await writeFile(join(linked, '.harness/harness.yaml'), 'tracker:\n  mode: github\n');
    await writeFile(join(linked, 'app.txt'), 'application change');
    const linkedStatus = execFileSync('git', ['status', '--short'], { cwd: linked, encoding: 'utf8' });
    assert.match(linkedStatus, /app\.txt/);
    assert.doesNotMatch(linkedStatus, /\.codex/);
    execFileSync('git', ['check-ignore', '.harness/harness.yaml'], { cwd: linked });
    const claude = await import(`file://${join(root, '.claude/harness/providers/claude-code.mjs')}`);
    const providers = await import(`file://${join(root, '.harness/src/workflow/providers/index.mjs')}`);
    const { writeOutputSchema: writeInstalledOutputSchema } = await import(`file://${join(root, '.harness/src/workflow/output-schema.mjs')}`);
    assert.equal(providers.configuredProvider({ agents: { provider: 'claude-code' } }), 'claude-code');
    assert.equal((await providers.loadProvider('claude-code')).id, 'claude-code');
    const installedSchemaPath = join(root, '.io/runtime/executions/installed-claude/return.schema.json');
    await writeInstalledOutputSchema({ root, input: { execution_id: 'installed-claude', skill: 'requirements-fix' }, prefix: 'runtime/executions/installed-claude', path: installedSchemaPath, provider: 'claude-code' });
    const installedSchema = await readJson(installedSchemaPath);
    assert.match(installedSchema.properties.status.description, /Keep status and code paired/);
    const installedQuestion = installedSchema.properties.result.properties.questions.items;
    assert.ok(installedQuestion.properties.gap_ref);
    assert.ok(installedQuestion.properties.follows_from);
    const reviewSchema = installedSchema.properties.result.properties.review_request.anyOf.find((item) => item.type === 'object');
    assert.ok(reviewSchema.properties.skill.enum.includes('spec-review'));
    assert.ok(reviewSchema.properties.skill.enum.includes('plan-review'));
    assert.ok(!reviewSchema.properties.skill.enum.includes('architecture-review'), 'a retired skill is no longer offered for review');
    assert.match(reviewSchema.properties.context_path.description, /session-relative JSON/);
    assert.equal(codex.id, 'codex');
    assert.equal(claude.id, 'claude-code');
    const claudeAgent = await readFile(join(root, '.claude/agents/spec_reviewer.md'), 'utf8');
    assert.match(claudeAgent, /^---\nname: spec_reviewer\n/);
    assert.match(claudeAgent, /permissionMode: plan/);
    assert.match(claudeAgent, /tools: Read, Grep, Glob, WebSearch, WebFetch/);
    assert.match(claudeAgent, /You are the spec_reviewer agent/);
    assert.equal((await inspectClaudeOrchestratorHook(root)).valid, true);
    const entry = JSON.parse(execFileSync(process.execPath, [join(root, '.harness/scripts/harness-context.mjs'), '--entry'], { cwd: root, env: { ...process.env, HARNESS_PROVIDER_ID: 'claude-code' }, encoding: 'utf8' }));
    assert.equal(entry.provider, 'claude-code');
    const fakeBin = join(root, '.io/fake-bin');
    await mkdir(fakeBin, { recursive: true });
    const fakeClaude = join(fakeBin, 'claude');
    const fakeSession = '123e4567-e89b-12d3-a456-426614174000';
    await writeFile(fakeClaude, '#!/usr/bin/env node\nprocess.stdout.write(JSON.stringify(process.argv.slice(2)))\n');
    await chmod(fakeClaude, 0o755);
    const launcher = join(root, '.claude/harness/scripts/harness-claude-orchestrator.mjs');
    for (const args of [['continue'], ['--resume', fakeSession, 'continue']]) {
      const forwarded = JSON.parse(execFileSync(process.execPath, [launcher, ...args], { cwd: root, encoding: 'utf8', env: { ...process.env, PATH: `${fakeBin}:${process.env.PATH}` } }));
      assert.deepEqual(forwarded, ['-p', '--permission-mode', 'bypassPermissions', ...args]);
    }
    const conflictingMode = spawnSync(process.execPath, [launcher, '--permission-mode', 'acceptEdits', 'continue'], { cwd: root, encoding: 'utf8', env: { ...process.env, PATH: `${fakeBin}:${process.env.PATH}` } });
    assert.equal(conflictingMode.status, 2);
    const session = join(root, '.io');
    await mkdir(session, { recursive: true });
    execFileSync(process.execPath, [join(root, '.harness/scripts/harness-agent-event.mjs')], { cwd: root, env: { ...process.env, HARNESS_SESSION_DIR: session, HARNESS_STAGE_EXECUTION_ID: 'claude-stage' }, input: JSON.stringify({ hook_event_name: 'SubagentStart', session_id: fakeSession, agent_id: 'agent-review-1', agent_type: 'spec_reviewer' }) });
    execFileSync(process.execPath, [join(root, '.harness/scripts/harness-agent-event.mjs')], { cwd: root, env: { ...process.env, HARNESS_SESSION_DIR: session, HARNESS_STAGE_EXECUTION_ID: 'claude-stage' }, input: JSON.stringify({ hook_event_name: 'SubagentStop', session_id: fakeSession, agent_id: 'agent-review-1', agent_type: 'spec_reviewer', last_assistant_message: 'Review passed' }) });
    const agentEvents = (await readFile(join(session, 'runtime/executions/claude-stage/subagents.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
    assert.deepEqual(agentEvents.map(({ event, agent_id, result }) => ({ event, agent_id, result })), [
      { event: 'SubagentStart', agent_id: 'agent-review-1', result: undefined },
      { event: 'SubagentStop', agent_id: 'agent-review-1', result: 'Review passed' },
    ]);
    const path = 'product-spec.md';
    const originalHash = createHash('sha256').update('original').digest('hex');
    await writeFile(join(root, path), 'revised');
    const reference = { base: 'workspace', path, kind: 'product-spec', sha256: originalHash };
    const input = { schema_version: 1, execution_id: 'stage-1', skill: 'requirements-fix', workspace_root: root, session_directory: session, scope: 'calculator', input_refs: [reference] };
    const result = { schema_version: 1, execution_id: input.execution_id, skill: input.skill, status: 'completed', code: 'OK', summary: 'Updated', artifacts: [reference], questions: [], review_request: null, owner_stage: null, dependency_gap: null };
    const envelope = { schema_version: 1, execution_id: input.execution_id, skill: input.skill, status: 'completed', code: 'OK', result_ref: 'runtime/executions/stage-1/result.json', result };
    await validateSkillInput({ root, input });
    assert.equal((await validateSkillReturn({ root, input, envelope })).valid, true);
    const revision = { ...result, status: 'action_required', code: 'SPEC_REVISION_REQUIRED' };
    assert.equal((await validateSkillReturn({ root, input, envelope: { ...envelope, status: revision.status, code: revision.code, result: revision } })).valid, true);
    await assert.rejects(validateSkillReturn({ root, input, envelope: { ...envelope, status: 'blocked', code: revision.code, result: { ...revision, status: 'blocked' } } }), /Return status\/code mismatch/);
    const premature = { ...result, status: 'action_required', code: 'REVIEW_REQUIRED', review_request: { skill: 'spec-review', agent_profile: 'spec_adversarial_reviewer', purpose: 'Review', context_path: 'docs/specs/example/' } };
    // A stage may hand the independent review to its caller; the request is then validated like any other review request.
    await validateSkillReturn({ root, input, envelope: { ...envelope, status: premature.status, code: premature.code, result: premature } }).catch((error) => assert.doesNotMatch(error.message, /spec-review internally/));
    const badContext = { ...premature, review_request: { ...premature.review_request, skill: 'plan-review', agent_profile: 'default' } };
    await assert.rejects(validateSkillReturn({ root, input, envelope: { ...envelope, status: badContext.status, code: badContext.code, result: badContext } }), /Review context must be an existing session-relative JSON file/);
    await assert.rejects(validateSkillReturn({ root, input, envelope: { ...envelope, status: 'action_required' } }), /Return status\/code mismatch/);
    await rm(join(root, path));
    await assert.rejects(validateSkillInput({ root, input }), { code: 'ENOENT' });
    await mkdir(join(root, '.harness/agents'), { recursive: true });
    await writeFile(join(root, '.harness/agents/EXEC.md'), 'consumer owned');
    const status = execFileSync('git', ['status', '--short', '--untracked-files=all'], { cwd: root, encoding: 'utf8' });
    assert.match(status, /\.harness\/agents\/EXEC\.md/);
    assert.doesNotMatch(status, /\.harness\/src\/|\.codex\//);
    assert.doesNotMatch(status, /\.claude\//);
    execFileSync('git', ['check-ignore', '-v', '.codex/harness/providers/codex.mjs'], { cwd: root });
    execFileSync('git', ['check-ignore', '-v', '.claude/harness/scripts/harness-claude-orchestrator.mjs'], { cwd: root });
    execFileSync('git', ['check-ignore', '-v', '.claude/harness/providers/claude-code.mjs'], { cwd: root });
    execFileSync('git', ['check-ignore', '-v', '.claude/agents/spec_reviewer.md'], { cwd: root });
    execFileSync('git', ['check-ignore', '-v', '.claude/skills/orchestrator/SKILL.md'], { cwd: root });
    execFileSync('git', ['check-ignore', '-v', '.claude/settings.local.json'], { cwd: root });
    execFileSync('git', ['check-ignore', '-v', '.harness/src/workflow/stage-runtime.mjs'], { cwd: root });
    execFileSync('git', ['check-ignore', '-v', '.harness/src/workflow/stage-checkpoint.mjs'], { cwd: root });
    assert.equal((await readFile(join(root, '.harness/src/workflow/stage-checkpoint.mjs'), 'utf8')).includes('writeImplementationCheckpoint'), true);
    const doctor = await runDoctor({ root, sourceRoot });
    assert.equal(doctor.diagnostics.some((item) => item.code === 'execution_asset_missing'), false);
    // The stage return contract travels in the default stage agent profile; Doctor requires it.
    const returnContractPath = join(root, '.codex/agents/workflow_stage.toml');
    const returnContract = await readFile(returnContractPath, 'utf8');
    assert.match(returnContract, /a needed Spec change is `action_required\/SPEC_REVISION_REQUIRED`/);
    execFileSync('git', ['check-ignore', '-v', returnContractPath], { cwd: root });
    await rm(returnContractPath);
    const missingReturnContract = await runDoctor({ root, sourceRoot });
    assert.ok(missingReturnContract.diagnostics.some((item) => item.code === 'execution_asset_missing' && item.path.endsWith('/workflow_stage.toml')));
    await writeFile(returnContractPath, returnContract);
    await rm(join(root, '.harness/src/workflow/stage-checkpoint.mjs'));
    const missingExecutionContext = await runDoctor({ root, sourceRoot });
    assert.ok(missingExecutionContext.diagnostics.some((item) => item.code === 'execution_asset_missing' && item.path.endsWith('/stage-checkpoint.mjs')));
    await rm(join(root, '.harness/src/workflow/startup-state.mjs'));
    const missingStartup = await runDoctor({ root, sourceRoot });
    assert.ok(missingStartup.diagnostics.some((item) => item.code === 'execution_asset_missing' && item.path.endsWith('/startup-state.mjs')));
    await rm(join(root, '.codex/harness/providers/codex.mjs'));
    const missingProvider = await runDoctor({ root, sourceRoot });
    assert.ok(missingProvider.diagnostics.some((item) => item.code === 'execution_asset_missing' && item.path.endsWith('/providers/codex.mjs')));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('installed execution input resolves to the linked worktree, not the source checkout', async () => {
  const parent = await mkdtemp(join(tmpdir(), 'harness-path-boundary-'));
  const root = join(parent, 'source'), tree = join(parent, 'linked');
  const sourceRoot = fileURLToPath(new URL('../', import.meta.url));
  try {
    await mkdir(root);
    execFileSync('git', ['init', '-q', root]);
    execFileSync('git', ['-C', root, '-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '--allow-empty', '-qm', 'initial']);
    await protectLocalInstallArtifacts(root, sourceRoot);
    await updateProject({ sourceRoot, targetRoot: root, initialize: true });
    await updateProject({ sourceRoot, targetRoot: root });
    execFileSync('git', ['-C', root, 'worktree', 'add', '-qb', 'test-path', tree]);
    const { writeExecutionInput, executionInputAbsolutePath } = await import(`file://${join(root, '.harness/src/workflow/execution-input.mjs')}`);
    const input = { execution_id: 'execution-1', skill: 'requirements-fix' };
    const relativePath = await writeExecutionInput(tree, input, 'plan-1');
    await writeExecutionInput(root, input, 'plan-1');
    assert.equal(await executionInputAbsolutePath(tree, input.execution_id), join(tree, relativePath));
    assert.notEqual(await executionInputAbsolutePath(tree, input.execution_id), join(root, relativePath));
    const { inspectWorkspace } = await import(`file://${join(root, '.harness/src/eval/workspace-preflight.mjs')}`);
    assert.equal((await inspectWorkspace({ workspaceRoot: tree, cwd: tree })).valid, true);
    assert.equal((await inspectWorkspace({ workspaceRoot: tree, cwd: root })).reason, 'cwd_mismatch');
    await mkdir(join(root, '.harness/agents'), { recursive: true });
    await writeFile(join(root, '.harness/agents/EXEC.md'), 'application-owned');
    assert.match(execFileSync('git', ['status', '--short', '--untracked-files=all'], { cwd: root, encoding: 'utf8' }), /\.harness\/agents\/EXEC\.md/);
    execFileSync('git', ['check-ignore', '-q', '.harness/src/workflow/execution-input.mjs'], { cwd: root });
  } finally { await rm(parent, { recursive: true, force: true }); }
});

test('installed result validation accepts safe directory artifacts and keeps consumer changes visible', async () => {
  const root = await mkdtemp(join(tmpdir(), 'harness-directory-artifact-'));
  let outside;
  const sourceRoot = fileURLToPath(new URL('../', import.meta.url));
  try {
    execFileSync('git', ['init', '-q', root]);
    await protectLocalInstallArtifacts(root, sourceRoot);
    await updateProject({ sourceRoot, targetRoot: root, initialize: true });
    await updateProject({ sourceRoot, targetRoot: root });
    await mkdir(join(root, '.io'), { recursive: true });
    await mkdir(join(root, 'docs/specs/example/architecture-decisions'), { recursive: true });
    await writeFile(join(root, 'docs/specs/example/architecture-decisions/DEC-01.yaml'), 'decision: accepted\n');
    outside = await mkdtemp(join(tmpdir(), 'harness-outside-artifact-'));
    await symlink(outside, join(root, 'outside-artifacts'));
    await mkdir(join(root, '.harness/agents'), { recursive: true });
    await writeFile(join(root, '.harness/agents/EXEC.md'), 'consumer-owned guidance\n');

    const { validateSkillInput, validateSkillReturn } = await import(`file://${join(root, '.harness/src/workflow/stage-runtime.mjs')}`);
    const reference = { base: 'workspace', path: 'docs/specs/example/architecture-decisions/', kind: 'architecture-decisions', sha256: null };
    const input = { schema_version: 1, execution_id: 'spec-1', skill: 'requirements-fix', workspace_root: root, session_directory: join(root, '.io'), scope: 'calculator', input_refs: [reference] };
    const result = { schema_version: 1, execution_id: input.execution_id, skill: input.skill, status: 'completed', code: 'OK', summary: 'Specs ready', artifacts: [reference], questions: [], review_request: null, owner_stage: null, dependency_gap: null };
    const envelope = { schema_version: 1, execution_id: input.execution_id, skill: input.skill, status: 'completed', code: 'OK', result_ref: 'runtime/executions/spec-1/result.json', result };

    await validateSkillInput({ root, input });
    assert.equal((await validateSkillReturn({ root, input, envelope })).valid, true);
    const citedQuestion = {
      question_id: `${input.execution_id}:1`, title: '저장 실패 때 무엇을 보여 줄까요?',
      context: { settled_rules: ['실패한 저장은 게시글을 만들지 않는다'], why_now: '실패 결과를 정해야 한다' },
      gap_ref: { biz: 'BIZ-01', gap: 1 }, follows_from: ['previous-run:1'],
      options: [{ id: 'a', label: '실패 안내', consequence: '실패 상태를 알린다' }, { id: 'b', label: '그대로 둔다', consequence: '화면을 유지한다' }],
      recommended_option_id: 'a', rationale: '결과를 정해야 한다', decision_kind: null,
    };
    const waiting = { ...result, status: 'action_required', code: 'USER_DECISION_REQUIRED', questions: [citedQuestion] };
    const waitingEnvelope = { ...envelope, status: waiting.status, code: waiting.code, result: waiting };
    assert.equal((await validateSkillReturn({ root, input, envelope: waitingEnvelope })).valid, true, 'the strict runtime validator accepts valid gap references and follow-on ids');
    await assert.rejects(validateSkillReturn({ root, input, envelope: { ...waitingEnvelope, result: { ...waiting, questions: [{ ...citedQuestion, gap_ref: { biz: 'BIZ-01', gap: 0 } }] } } }), /below minimum 1/);
    await assert.rejects(validateSkillReturn({ root, input, envelope: { ...waitingEnvelope, result: { ...waiting, questions: [{ ...citedQuestion, follows_from: ['previous-run:1', 'previous-run:1'] }] } } }), /duplicate items/);
    await assert.rejects(validateSkillReturn({ root, input, envelope: { ...envelope, result: { ...result, artifacts: [{ ...reference, path: '../outside' }] } } }), /relative without traversal/);
    await assert.rejects(validateSkillReturn({ root, input, envelope: { ...envelope, result: { ...result, artifacts: [{ ...reference, path: 'outside-artifacts/' }] } } }), /workspace|outside|escape/i);

    const status = execFileSync('git', ['status', '--short', '--untracked-files=all'], { cwd: root, encoding: 'utf8' });
    assert.match(status, /\.harness\/agents\/EXEC\.md/);
    assert.doesNotMatch(status, /\.harness\/src\/|\.codex\//);
    execFileSync('git', ['check-ignore', '-q', '.harness/src/workflow/stage-runtime.mjs'], { cwd: root });
  } finally {
    await rm(root, { recursive: true, force: true });
    if (outside) await rm(outside, { recursive: true, force: true });
  }
});


test('installed plan review abort uses its requested attempt ID', async () => {
  const root = await mkdtemp(join(tmpdir(), 'harness-review-abort-install-'));
  const sourceRoot = fileURLToPath(new URL('../', import.meta.url));
  try {
    execFileSync('git', ['init', '-q', root]);
    await protectLocalInstallArtifacts(root, sourceRoot);
    await updateProject({ sourceRoot, targetRoot: root, initialize: true });
    await updateProject({ sourceRoot, targetRoot: root });
    const { updateReviewAttempt } = await import(`file://${join(root, '.harness/src/workflow/review-attempts.mjs')}`);
    const first = await updateReviewAttempt({ root, scope: 'plan-sample', action: 'begin', inputs: { plan: 'hash' } });
    const cli = join(root, '.harness/scripts/harness-plan-review.mjs');
    const result = JSON.parse(execFileSync(process.execPath, [cli, 'abort', '--root', root, '--plan-set', 'sample', '--attempt', first.attempt_id, '--reason', 'review interrupted'], { cwd: root, encoding: 'utf8' }));
    assert.equal(result.reason, 'aborted');
    const status = execFileSync('git', ['status', '--short', '--untracked-files=all'], { cwd: root, encoding: 'utf8' });
    assert.doesNotMatch(status, /\.harness\/src\/workflow\/review-attempts|\.harness\/scripts\/harness-plan-review|\.io\/runtime\/reviews/);
    assert.equal((await runDoctor({ root, sourceRoot })).diagnostics.some((item) => item.code === 'execution_asset_missing'), false);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('fresh install and update use consolidated flow schemas and Doctor inventory', async () => {
  const root = await mkdtemp(join(tmpdir(), 'harness-schema-install-'));
  const sourceRoot = fileURLToPath(new URL('../', import.meta.url));
  try {
    execFileSync('git', ['init', '-q', root]);
    await protectLocalInstallArtifacts(root, sourceRoot);
    const managed = await discoverManagedAssetPaths(sourceRoot);
    const flowSchemas = managed.filter((path) => path.startsWith('.harness/schemas/flows/'));
    assert.deepEqual(flowSchemas.map((path) => path.split('/').at(-1)).sort(), ['common.schema.json', 'plan-review.schema.json', 'spec-review.schema.json']);

    await updateProject({ sourceRoot, targetRoot: root, initialize: true });
    await updateProject({ sourceRoot, targetRoot: root });
    const oldSchema = `${legacyTierDirectory}/schemas/flows/eli5.schema.json`;
    const oldContent = 'legacy managed flow schema';
    await mkdir(join(root, oldSchema, '..'), { recursive: true });
    await writeFile(join(root, oldSchema), oldContent);
    const lockPath = join(root, '.harness/harness-lock.json');
    const lock = JSON.parse(await readFile(lockPath, 'utf8'));
    const hash = createHash('sha256').update(oldContent).digest('hex');
    lock.files[oldSchema] = { installed_sha256: hash, upstream_sha256: hash, source_path: oldSchema };
    await writeFile(lockPath, JSON.stringify(lock));

    const updated = await updateProject({ sourceRoot, targetRoot: root });
    assert.ok(updated.retired.includes(oldSchema));
    await assert.rejects(readFile(join(root, oldSchema)), { code: 'ENOENT' });
    assert.equal(await readFile(join(updated.backup_directory, oldSchema), 'utf8'), oldContent);
    for (const name of ['common.schema.json', 'plan-review.schema.json', 'spec-review.schema.json']) {
      const schema = await readJson(join(root, '.harness/schemas/flows', name));
      assert.equal(Object.hasOwn(schema.properties, 'question'), false);
      assert.ok(schema.required.includes('questions'));
    }
    // The stage contract in the stage agent profile owns the question format; skills no longer restate it.
    const returnContractText = await readFile(join(root, '.codex/agents/workflow_stage.toml'), 'utf8');
    assert.match(returnContractText, /return every question you can ask now together in `result\.questions`, the question text in `title`/);
    for (const skill of ['grilling']) {
      const instructions = await readFile(join(root, '.harness/internal-skills', skill, 'GUIDE.md'), 'utf8');
      assert.match(instructions, /stage (return contract|반환 계약)/);
      assert.doesNotMatch(instructions, /결과의 `question`에/);
    }
    await mkdir(join(root, '.harness/agents'), { recursive: true });
    await writeFile(join(root, '.harness/agents/EXEC.md'), 'project owned');
    const status = execFileSync('git', ['status', '--short', '--untracked-files=all'], { cwd: root, encoding: 'utf8' });
    assert.match(status, /\.harness\/agents\/EXEC.md/);
    assert.doesNotMatch(status, /\.codex\/|\.agents\/|\.harness\/(?!agents\/)/);
    execFileSync('git', ['check-ignore', '-v', '.harness/schemas/flows/common.schema.json'], { cwd: root });
    const doctor = await runDoctor({ root, sourceRoot });
    assert.equal(doctor.diagnostics.some((item) => item.code === 'execution_asset_missing'), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('installed to-ticket uses skill binding and records a fresh review against the full current snapshot', async () => {
  const root = await mkdtemp(join(tmpdir(), 'harness-to-ticket-install-'));
  const sourceRoot = fileURLToPath(new URL('../', import.meta.url));
  try {
    execFileSync('git', ['init', '-q', root]);
    await protectLocalInstallArtifacts(root, sourceRoot);
    await updateProject({ sourceRoot, targetRoot: root, initialize: true });
    await updateProject({ sourceRoot, targetRoot: root });
    await (await import('node:fs/promises')).mkdir(join(root, '.harness'), { recursive: true });
    await writeFile(join(root, '.harness/harness.yaml'), 'agents:\n  codex:\n    high_performance_model: gpt-6.1-sol\n    high_performance_reasoning_effort: high\n    implementation_model: gpt-6-luna\n    implementation_reasoning_effort: high\n    execution_model: gpt-6-luna\n    execution_reasoning_effort: low\n');

    const installedRuntime = `file://${join(root, '.harness/src/workflow')}`;
    const { loadNamedWorkflow } = await import(`${installedRuntime}/loader.mjs`);
    const { resolveSkillBinding, resolveWorkflowStage, resolveAgentSandbox } = await import(`${installedRuntime}/stage-runtime.mjs`);
    const session = join(root, '.io');
    await mkdir(session, { recursive: true });
    const { prepareStageInput } = await import(`${installedRuntime}/stage-input.mjs`);
    await mkdir(join(session, 'runtime/orchestrator'), { recursive: true });
    const statePath = join(session, 'runtime/orchestrator/state.json');
    const settled = Object.fromEntries([...TACTICAL_DESIGN_STAGES, 'tactical-technology', 'tactical-ui', 'tactical-api', 'tactical-data'].map((stage) => [stage, { status: 'completed', code: 'OK', merged_duties: true }]));
    // ADR-016 D3c: the runner publishes after the user approves the completed to-ticket; no stage can be prepared for it.
    await writeFile(statePath, JSON.stringify({ schema_version: 1, stages: { 'workflow-compose': { status: 'completed' }, ...settled, 'to-ticket': { status: 'completed', code: 'OK', finished_at: new Date().toISOString() } } }));
    await assert.rejects(prepareStageInput({ root, session, stageId: 'tracker-publish', publicationApproved: true }), /tracker-publish has been removed/);
    const workflow = await loadNamedWorkflow('to-ticket', { root });
    assert.deepEqual(workflow.stages.map(({ id }) => id), ['to-ticket', 'plan-pr']);
    // Commit 99e21289 moved the ticket stage to the implementation tier (ADR-016 D15); other stages stay unpinned.
    assert.deepEqual(workflow.stages.filter((stage) => Object.hasOwn(stage, 'model_tier')).map(({ id, model_tier }) => [id, model_tier]), [['to-ticket', 'high_performance']]);
    assert.equal((await resolveSkillBinding({ root, skill: 'to-ticket', workflow: 'to-ticket', stage: 'to-ticket' })).model_tier, 'high_performance');
    assert.deepEqual(await resolveAgentSandbox({ root, input: { skill: 'to-ticket' }, workflow: 'to-ticket', stage: 'to-ticket' }), { profile: 'to_ticket', sandbox: 'workspace-write' });
    assert.deepEqual(await resolveWorkflowStage({ root, input: { skill: 'to-ticket', context: { stage_id: 'to-ticket' } } }), { workflow: 'tactical-to-code', stage: 'to-ticket' });
    await assert.rejects(access(join(root, '.harness/internal-skills/tracker-publish/GUIDE.md')), /ENOENT/);
    await assert.rejects(access(join(root, '.codex/agents/tracker_publisher.toml')), /ENOENT/);
    const installedReviewSchema = await readJson(join(root, '.harness/internal-skills/plan-review/review-record.schema.json'));
    assert.deepEqual(installedReviewSchema.required, ['schema_version', 'attempt_id', 'plan_set_id', 'reviewer_id', 'author_ids', 'fork_turns', 'verdict', 'findings']);

    const planRoot = join(root, 'docs/plans/sample');
    const specRoot = join(root, 'docs/specs/sample');
    await mkdir(planRoot, { recursive: true });
    await mkdir(join(specRoot, 'diagrams'), { recursive: true });
    await mkdir(join(root, 'docs/implementation/sample'), { recursive: true });
    await writeFile(join(planRoot, 'plans.md'), '- Tactical design: `docs/specs/sample/tactical-design.md`\n\n| Ticket | 의존성 |\n| --- | --- |\n| [slice](slice.md) | 없음 |\n');
    await writeFile(join(planRoot, 'slice.md'), '---\nstatus: planned\n---\n# Slice\n\n## 의존성\n\n선행 ticket: 없음\n');
    await writeFile(join(specRoot, 'requirements.md'), '![diagram](diagrams/flow.svg)\n');
    await writeFile(join(specRoot, 'tactical-design.md'), '# Tactical design\n');
    await writeFile(join(root, 'docs/implementation/sample/data.md'), '# Data\n');
    await writeFile(join(specRoot, 'diagrams/flow.svg'), '<svg>reviewed</svg>\n');

    const cli = join(root, '.harness/scripts/harness-plan-review.mjs');
    // Admission belongs to a running stage execution, so the runner's workspace and execution identity are supplied.
    const stageEnv = { ...process.env, HARNESS_STAGE_EXECUTION_ID: 'to-ticket-begin-test', HARNESS_WORKSPACE_ROOT: root };
    {
      const saved = Object.fromEntries(['HARNESS_WORKSPACE_ROOT', 'HARNESS_STAGE_EXECUTION_ID'].map((key) => [key, process.env[key]]));
      Object.assign(process.env, { HARNESS_WORKSPACE_ROOT: root, HARNESS_STAGE_EXECUTION_ID: 'to-ticket-begin-test' });
      try {
        const { seedTicketReviews } = await import('./support/ticket-reviews.mjs');
        await seedTicketReviews(root, 'sample');
      } finally {
        for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
      }
    }
    const begin = JSON.parse(execFileSync(process.execPath, [cli, 'begin', '--root', root, '--plan-set', 'sample'], { cwd: root, encoding: 'utf8', env: stageEnv }));
    assert.equal(begin.inputs['docs/specs/sample/diagrams/flow.svg'], undefined);
    const reviewsDirectory = join(root, '.io/runtime/reviews');
    await mkdir(reviewsDirectory, { recursive: true });
    const reviewPath = join(reviewsDirectory, 'result.json');
    // The reviewer's verdict and identity come from the subagent hook; the stage only names the admitted attempt.
    await bindNativeReviewer({ root, scope: 'plan-sample', attemptId: begin.attempt_id, executionId: 'to-ticket-begin-test', reviewerId: 'native-plan-reviewer-1', parentSessionId: 'plan-split-execution-1' });
    await writeFile(reviewPath, JSON.stringify({ schema_version: 1, attempt_id: begin.attempt_id, plan_set_id: 'sample' }));
    const recorded = JSON.parse(execFileSync(process.execPath, [cli, 'record', '--root', root, '--plan-set', 'sample', '--attempt', begin.attempt_id, '--reviews', 'runtime/reviews/result.json'], { cwd: root, encoding: 'utf8', env: stageEnv }));
    assert.equal(recorded.status, 'pass');
    const currentReview = JSON.parse(execFileSync(process.execPath, [cli, 'check', '--root', root, '--plan-set', 'sample', '--phase', 'planning'], { cwd: root, encoding: 'utf8' }));
    assert.equal(currentReview.status, 'pass');
    assert.equal(currentReview.details.review_attempt_id, begin.attempt_id);
    await (await import('node:fs/promises')).mkdir(join(root, '.harness'), { recursive: true });
    await writeFile(join(root, '.harness/harness.yaml'), 'tracker:\n  mode: github\n  github:\n    project_owner: owner\n    project_number: 1\n    status_field: Workflow Status\n');
    // Draft publication against the GitHub Project is covered by tracker_activation and execution_workspace, which fake `gh`.
    // In GitHub mode to-ticket must have saved an Issue draft for the plan set and every plan before the review counts.
    await mkdir(join(root, '.io/runtime/to-ticket/drafts'), { recursive: true });
    for (const name of ['parent', 'slice']) await writeFile(join(root, '.io/runtime/to-ticket/drafts', `${name}.md`), `# ${name}\n`);

    await writeFile(join(specRoot, 'diagrams/flow.svg'), '<svg>changed</svg>\n');
    await writeFile(join(planRoot, 'slice.md'), '---\nstatus: in-progress\n---\n# Slice\n\n## 의존성\n\n선행 ticket: 없음\n');
    assert.equal(JSON.parse(execFileSync(process.execPath, [cli, 'check', '--root', root, '--plan-set', 'sample', '--phase', 'planning'], { cwd: root, encoding: 'utf8' })).status, 'pass');
    execFileSync('git', ['check-ignore', '-v', '.harness/src/workflow/plan-review.mjs'], { cwd: root });
    const reviewStatus = execFileSync('git', ['status', '--short', '--untracked-files=all'], { cwd: root, encoding: 'utf8' });
    assert.match(reviewStatus, /docs\/plans\/sample\/slice.md/);
    assert.doesNotMatch(reviewStatus, /\.harness\/src\//);
    await writeFile(join(specRoot, 'tactical-design.md'), '# Tactical design changed\n');
    let stale;
    try {
      execFileSync(process.execPath, [cli, 'check', '--root', root, '--plan-set', 'sample', '--phase', 'planning'], { cwd: root, encoding: 'utf8' });
      assert.fail('stale plan review should be blocked');
    } catch (error) {
      assert.equal(error.status, 1);
      stale = JSON.parse(error.stdout.toString());
    }
    assert.equal(stale.status, 'blocked');

    const doctor = await runDoctor({ root, sourceRoot });
    assert.equal(doctor.diagnostics.some((item) => item.code === 'execution_asset_missing'), false);
    assert.equal(doctor.diagnostics.some((item) => ['dangerous_sandbox_scope', 'tracker_publisher_stage_missing', 'tracker_publisher_sandbox'].includes(item.code)), false);
    const toTicketProfilePath = join(root, '.codex/agents/to_ticket.toml');
    const toTicketProfile = await readFile(toTicketProfilePath, 'utf8');
    await writeFile(toTicketProfilePath, toTicketProfile.replace('sandbox_mode = "workspace-write"', 'sandbox_mode = "danger-full-access"'));
    const unsafeDoctor = await runDoctor({ root, sourceRoot });
    assert.ok(unsafeDoctor.diagnostics.some((item) => item.code === 'dangerous_sandbox_scope'));
    await writeFile(toTicketProfilePath, toTicketProfile);
    await mkdir(join(root, '.harness/agents'), { recursive: true });
    await writeFile(join(root, '.harness/agents/EXEC.md'), 'consumer-owned setup\n');
    await mkdir(join(root, '.harness'), { recursive: true });
    await writeFile(join(root, '.harness/application-note.md'), 'consumer-owned\n');
    const status = execFileSync('git', ['status', '--short', '--untracked-files=all'], { cwd: root, encoding: 'utf8' });
    assert.match(status, /\.harness\/agents\/EXEC\.md/);
    assert.match(status, /\.harness\/application-note\.md/);
    assert.doesNotMatch(status, /\.codex\/agents\/tracker_publisher\.toml|\.harness\/internal-skills\/(to-ticket|tracker-publish)\/|\.harness\/scripts\/harness-plan-review\.mjs|\.harness\/src\/workflow\/plan-review\.mjs|\.io\/runtime\/reviews/);
    assert.match(execFileSync('git', ['check-ignore', '-v', '.io/runtime/reviews/result.json'], { cwd: root, encoding: 'utf8' }), /\.io/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('flow result schemas use only constraints the stage-runtime validator supports', async () => {
  const { SUPPORTED_SCHEMA_KEYS } = await import('../.harness/src/workflow/stage-runtime.mjs');
  const unsupported = [];
  const walk = (node, file, path) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) return node.forEach((item, at) => walk(item, file, `${path}[${at}]`));
    for (const [key, value] of Object.entries(node)) {
      const isSchemaMap = ['properties'].includes(path.split('.').at(-1)) && !path.endsWith('.properties.properties');
      if (!isSchemaMap && !SUPPORTED_SCHEMA_KEYS.includes(key) && !/^(\$defs|definitions|\$ref|title)$/.test(key)) unsupported.push(`${file}:${path}.${key}`);
      walk(value, file, `${path}.${key}`);
    }
  };
  for (const file of (await readdir(join(schemas, 'flows'))).filter((name) => name.endsWith('.schema.json'))) walk(await readJson(join(schemas, 'flows', file)), file, '$');
  assert.deepEqual(unsupported, []);
});
