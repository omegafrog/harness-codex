import test from 'node:test';
import { statusWithoutManagedGitignore } from './support/git-status.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFile, chmod, mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { updateProject } from '../.harness/src/installer/update.mjs';
import { protectLocalInstallArtifacts } from '../.harness/src/installer/local-exclude.mjs';
import { runDoctor } from '../.harness/src/doctor/doctor.mjs';
import { recordResolvedSetupAnswer } from '../.harness/src/workflow/setup-answers.mjs';

test('setup records a clear natural-language answer by its offered value', () => {
  const question = { id: '기존 설정을 사용하거나 다시 설정할까요?#1', options: [{ label: '기존 설정 사용', value: 'reuse' }, { label: '새로 설정', value: 'reconfigure' }] };
  const document = { setup_id: 'setup-test', status: 'needs_input', answers: {}, batch: { id: 'batch-test', call_id: 'accepted-call', questions: [question], received: {} } };
  const result = recordResolvedSetupAnswer(document, JSON.stringify({ question_id: question.id, value: 'reconfigure' }));
  assert.equal(result.can_continue, true);
  assert.equal(document.answers[question.id], 'reconfigure');
});

test('setup records a chat-resolved direct value for a blank text question', () => {
  const question = { id: 'Actuator Prometheus 전체 URL (실제 포트 포함)#1', type: 'text', current: '' };
  const document = { setup_id: 'setup-test', status: 'needs_input', answers: {}, batch: { id: 'batch-test', call_id: 'accepted-call', questions: [question], received: {} } };
  assert.throws(() => recordResolvedSetupAnswer(document, JSON.stringify({ question_id: question.id, value: ' ' })), /not offered/);
  const result = recordResolvedSetupAnswer(document, JSON.stringify({ question_id: question.id, value: 'http://127.0.0.1:8080/actuator/prometheus' }));
  assert.equal(result.can_continue, true);
  assert.equal(document.answers[question.id], 'http://127.0.0.1:8080/actuator/prometheus');
});

test('installed setup reuses current configuration and ignores old answer hashes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'harness-setup-reuse-'));
  const sourceRoot = fileURLToPath(new URL('../', import.meta.url));
  try {
    execFileSync('git', ['init', '-q', '-b', 'main', root]);
    execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '--allow-empty', '-qm', 'initial'], { cwd: root });
    await protectLocalInstallArtifacts(root, sourceRoot);
    await updateProject({ sourceRoot, targetRoot: root, initialize: true });
    await updateProject({ sourceRoot, targetRoot: root });
    const config = 'agents:\n  codex:\n    high_performance_model: example\n    high_performance_reasoning_effort: high\n    implementation_model: example\n    implementation_reasoning_effort: medium\n    execution_model: example\n    execution_reasoning_effort: low\n    low_performance_model: example\n    low_performance_reasoning_effort: low\ntracker:\n  mode: local-markdown\n  local_markdown:\n    directory: docs/plans\nobservability:\n  victorialogs:\n    local:\n      enabled: false\n';
    const configured = `${config}worktrees:\n  directory: ${JSON.stringify(join(root, '..', 'chosen worktrees'))}\n`;
    await (await import('node:fs/promises')).mkdir(join(root, '.harness'), { recursive: true });
    await writeFile(join(root, '.harness/harness.yaml'), configured);
    const budget = '{"schema_version":1,"context_window_tokens":1000,"max_plan_tokens":600,"handoff_reserve_tokens":200}\n';
    await writeFile(join(root, '.harness/context-budget.json'), budget);
    await writeFile(join(root, 'CONTEXT.md'), 'project context');
    await writeFile(join(root, 'CONTEXT-MAP.md'), 'project map');
    await mkdir(join(root, '.io/runtime/setup/4a11857b-60f0-4b0c-a3e6-3fea42eb45d2'), { recursive: true });
    const answers = join(root, '.io/runtime/setup/4a11857b-60f0-4b0c-a3e6-3fea42eb45d2/answers.json');
    await writeFile(answers, JSON.stringify({ configuration_hash: 'obsolete', answers: {} }));
    const setup = join(root, '.harness/scripts/harness-setup.mjs');
    const run = (...args) => JSON.parse(execFileSync(process.execPath, [setup, '--root', root, ...args], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }));
    assert.deepEqual(run('--check'), { status: 'configured', violations: [] });
    const observed = JSON.parse(execFileSync(process.execPath, [join(root, '.harness/scripts/harness-context.mjs'), '--entry'], { cwd: root, encoding: 'utf8' }));
    assert.equal(observed.decision_hint, 'compose_candidate');
    assert.throws(() => run('--answers', join(root, '.io/runtime/setup/answers.json')), /unique setup session/);
    const first = run('--answers', answers);
    assert.equal(first.status, 'needs_input');
    assert.equal(first.pending.id, '기존 설정을 사용하거나 다시 설정할까요?#1');
    assert.deepEqual(first.pending.options.map(({ value }) => value), ['reuse', 'reconfigure']);
    assert.equal(Object.hasOwn(first, 'configuration_hash'), false);
    await writeFile(answers, JSON.stringify({ configuration_hash: 'obsolete', answers: { [first.pending.id]: 'reuse' } }));
    assert.equal(run('--answers', answers).status, 'configured');
    assert.equal(await readFile(join(root, '.harness/harness.yaml'), 'utf8'), configured);
    assert.equal(await readFile(join(root, '.harness/context-budget.json'), 'utf8'), budget);
    assert.equal(await readFile(join(root, 'CONTEXT.md'), 'utf8'), 'project context');
    await (await import('node:fs/promises')).mkdir(join(root, '.harness'), { recursive: true });
    await writeFile(join(root, '.harness/harness.yaml'), config);
    await writeFile(answers, JSON.stringify({ answers: { [first.pending.id]: 'reuse' } }));
    const migrateWorktrees = run('--answers', answers);
    assert.equal(migrateWorktrees.status, 'configured');
    assert.doesNotMatch(JSON.stringify(migrateWorktrees.questions || []), /워크트리|worktree/);
    assert.equal(await readFile(join(root, '.harness/harness.yaml'), 'utf8'), config);
    await (await import('node:fs/promises')).mkdir(join(root, '.harness'), { recursive: true });
    await writeFile(join(root, '.harness/harness.yaml'), configured);
    await writeFile(join(root, '.harness/context-budget.json'), '{"schema_version":1,"context_window_tokens":1000,"max_plan_tokens":600}\n');
    await writeFile(answers, JSON.stringify({ answers: { [first.pending.id]: 'reuse' } }));
    assert.equal(run('--check').status, 'setup_required');
    const partial = run('--answers', answers);
    assert.equal(partial.status, 'needs_input');
    assert.equal(partial.pending.id, '이 설정으로 계속할까요?#1');
    assert.doesNotMatch(JSON.stringify(partial.questions), /context 한도|최대 예상 토큰|인계용 예비 토큰/);
    assert.equal(Object.hasOwn(partial, 'configuration_hash'), false);
    await writeFile(answers, JSON.stringify({ answers: { [first.pending.id]: 'reuse', [partial.pending.id]: 'y' } }));
    const confirmation = run('--answers', answers);
    assert.equal(confirmation.status, 'configured');
    assert.equal(JSON.parse(await readFile(join(root, '.harness/context-budget.json'), 'utf8')).handoff_reserve_tokens, 200);
    await (await import('node:fs/promises')).mkdir(join(root, '.harness'), { recursive: true });
    await writeFile(join(root, '.harness/harness.yaml'), `${configured}custom:\n  preserved: yes\n`);
    await writeFile(join(root, '.harness/context-budget.json'), '{"schema_version":1,"context_window_tokens":1100,"max_plan_tokens":600}\n');
    await writeFile(answers, JSON.stringify({ answers: { [first.pending.id]: 'reuse', [partial.pending.id]: 'y' } }));
    assert.equal(run('--answers', answers).status, 'configured');
    assert.match(await readFile(join(root, '.harness/harness.yaml'), 'utf8'), /custom:\n  preserved: yes/);
    assert.equal(JSON.parse(await readFile(join(root, '.harness/context-budget.json'), 'utf8')).context_window_tokens, 1100);
    const fakeBin = join(root, '.io/fake-bin');
    await mkdir(fakeBin, { recursive: true });
    await writeFile(join(fakeBin, 'package.json'), '{"type":"commonjs"}');
    await writeFile(join(fakeBin, 'codex'), '#!/usr/bin/env node\nconst rl=require("readline").createInterface({input:process.stdin});rl.on("line",s=>{const x=JSON.parse(s);if(x.id===1)console.log(JSON.stringify({id:1,result:{}}));if(x.id===2)console.log(JSON.stringify({id:2,result:{data:[{id:"example",displayName:"Example",supportedReasoningEfforts:[{reasoningEffort:"medium",description:"Medium"}]}]}}));});\n');
    await chmod(join(fakeBin, 'codex'), 0o755);
    const runWithModels = () => JSON.parse(execFileSync(process.execPath, [setup, '--root', root, '--answers', answers], { cwd: root, env: { ...process.env, PATH: `${fakeBin}:${process.env.PATH}` }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }));
    await writeFile(answers, JSON.stringify({ answers: { [first.pending.id]: 'reconfigure' } }));
    let batch = runWithModels();
    let setupAnswers = { [first.pending.id]: 'reconfigure' };
    for (let round = 0; round < 6 && !batch.questions.some(({ prompt }) => prompt.startsWith('복잡한 설계·최종 검토 모델 모델 선택')); round += 1) {
      setupAnswers = { ...setupAnswers, ...answerBatch(batch.questions, { '실행 provider 선택': 'codex' }) };
      await writeFile(answers, JSON.stringify({ answers: setupAnswers }));
      batch = runWithModels();
    }
    const reconfigure = batch;
    assert.equal(reconfigure.pending.id, '복잡한 설계·최종 검토 모델 모델 선택#1');
    assert.equal(reconfigure.pending.current, 'example');
    await (await import('node:fs/promises')).mkdir(join(root, '.harness'), { recursive: true });
    await writeFile(join(root, '.harness/harness.yaml'), configured.replace('    execution_model: example\n', ''));
    await writeFile(answers, JSON.stringify({ answers: { [first.pending.id]: 'reuse' } }));
    const missingModel = runWithModels();
    assert.equal(missingModel.pending.id, '서버·E2E 실행과 polling 모델 모델 선택#1');
    await (await import('node:fs/promises')).mkdir(join(root, '.harness'), { recursive: true });
    await writeFile(join(root, '.harness/harness.yaml'), configured.replace('  execution_reasoning_effort: low', '  execution_reasoning_effort: invalid'));
    await writeFile(answers, JSON.stringify({ answers: { [first.pending.id]: 'reuse' } }));
    const invalidEffort = runWithModels();
    assert.equal(invalidEffort.pending.id, '서버·E2E 실행과 polling 모델 추론 강도 선택#1');
    assert.equal(run('--check').status, 'setup_required');
    const status = execFileSync('git', ['status', '--short', '--untracked-files=all'], { cwd: root, encoding: 'utf8' });
    assert.match(status, /CONTEXT\.md/);
    assert.match(status, /\.harness\/agents\/EXEC\.md/);
    assert.doesNotMatch(status, /\.codex\/|\.agents\/|\.harness\/src\//);
    execFileSync('git', ['check-ignore', '-v', '.harness/scripts/harness-setup.mjs'], { cwd: root });
    assert.equal((await runDoctor({ root, sourceRoot })).diagnostics.some((item) => item.code === 'execution_asset_missing'), false);
  } finally { await rm(root, { recursive: true, force: true }); }
});

// Native setup returns only currently resolvable questions; `pending` is the first question for callers that ask one at a time.
const SETUP_ID = '4a11857b-60f0-4b0c-a3e6-3fea42eb45d2';
async function freshProject({ linked = false, provider = 'codex' } = {}) {
  const workspaceDir = await mkdtemp(join(tmpdir(), 'harness-setup-batch-'));
  const primary = linked ? join(workspaceDir, 'project') : workspaceDir;
  const root = linked ? join(workspaceDir, 'linked worktree') : workspaceDir;
  const sourceRoot = fileURLToPath(new URL('../', import.meta.url));
  if (linked) await mkdir(primary);
  execFileSync('git', ['init', '-q', '-b', 'main', primary]);
  if (linked) {
    execFileSync('git', ['-C', primary, '-c', 'user.name=Setup Test', '-c', 'user.email=setup@example.test', 'commit', '--allow-empty', '-qm', 'base']);
    execFileSync('git', ['-C', primary, 'worktree', 'add', '-qb', 'feature/setup', root]);
  }
  await protectLocalInstallArtifacts(root, sourceRoot);
  await updateProject({ sourceRoot, targetRoot: root, initialize: true });
  const bin = join(root, '.io/fake-bin');
  await mkdir(bin, { recursive: true });
  await writeFile(join(bin, 'package.json'), '{"type":"commonjs"}');
  // Two models: the first offers medium and xhigh, the second only low.
  await writeFile(join(bin, 'codex'), '#!/usr/bin/env node\nconst rl=require("readline").createInterface({input:process.stdin});rl.on("line",s=>{const x=JSON.parse(s);if(x.id===1)console.log(JSON.stringify({id:1,result:{}}));if(x.id===2)console.log(JSON.stringify({id:2,result:{data:[{id:"example-a",displayName:"A",supportedReasoningEfforts:[{reasoningEffort:"medium",description:"Medium"},{reasoningEffort:"xhigh",description:"Extra"}]},{id:"example-b",displayName:"B",supportedReasoningEfforts:[{reasoningEffort:"low",description:"Low"}]}]}}));});\n');
  await chmod(join(bin, 'codex'), 0o755);
  const directory = join(root, '.io/runtime/setup', SETUP_ID);
  await mkdir(directory, { recursive: true });
  const answers = join(directory, 'answers.json');
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' });
  const command = (...args) => JSON.parse(execFileSync(process.execPath, [join(root, '.harness/scripts/harness-setup.mjs'), '--root', root, '--answers', answers, ...args], { cwd: root, env: { ...process.env, HARNESS_PROVIDER_ID: provider, CODEX_THREAD_ID: 'setup-test-session', PATH: `${bin}:${process.env.PATH}` }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }));
  const run = async (map) => {
    await writeFile(answers, JSON.stringify({ answers: map }));
    return command();
  };
  return { root, primary, cleanupRoot: linked ? workspaceDir : root, sourceRoot, run, git, answers, bin, command };
}

const exists = (path) => readFile(path).then(() => true, () => false);
const firstOption = (question) => question.options.some(({ value }) => value === question.current) ? question.current : question.options[0].value;
// What a caller returns for a batch: the offered value for each select question, and the given text for the rest.
const answerBatch = (questions, choose = {}) => Object.fromEntries(questions.map((question) => {
  const key = Object.keys(choose).find((prefix) => question.prompt.startsWith(prefix));
  return [question.id, key ? choose[key] : question.options ? firstOption(question) : question.current];
}));
const BATCH_CHOICES = {
  '복잡한 설계·최종 검토 모델 모델': 'example-a', '복잡한 설계·최종 검토 모델 추론': 'xhigh', '일반 구현 모델 모델': 'example-a', '일반 구현 모델 추론': 'medium',
  '서버·E2E 실행과 polling 모델 모델': 'example-a', '서버·E2E 실행과 polling 모델 추론': 'medium', '문서·제한된 조사 모델 모델': 'example-b', '문서·제한된 조사 모델 추론': 'low',
  'Tracker 선택': 'local-markdown', '로컬 계획 디렉터리': 'docs/plans', 'Beads를': 'n', '로컬 관측성': 'n', '이 설정으로 계속할까요?': 'y',
};

test('installed setup starts isolated sessions without preparing answer files or shared pointers', async () => {
  const project = await freshProject();
  const { root, sourceRoot, bin, git } = project;
  try {
    const cli = join(root, '.harness/scripts/harness-setup.mjs');
    const call = (...args) => JSON.parse(execFileSync(process.execPath, [cli, '--root', root, ...args], { cwd: root, env: { ...process.env, CODEX_THREAD_ID: 'setup-test-session', PATH: `${bin}:${process.env.PATH}` }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }));
    await writeFile(join(root, 'app.mjs'), 'project owned\n');
    await mkdir(join(root, '.harness/agents'), { recursive: true });
    await mkdir(join(root, 'docs/contracts'), { recursive: true });
    await writeFile(join(root, '.harness/agents/EXEC.md'), 'project instructions\n');
    await writeFile(join(root, 'docs/contracts/project.md'), 'project contract\n');
    const first = call('--start');
    assert.equal(first.status, 'needs_input');
    assert.match(first.answers_path, new RegExp(`/runtime/setup/${first.setup_id}/answers\\.json$`));
    assert.deepEqual(JSON.parse(await readFile(first.answers_path, 'utf8')).answers, {});
    const session = { ...project, answers: first.answers_path, command: (...args) => call('--answers', first.answers_path, ...args) };
    const replies = await showBatch(session, first);
    const received = await receive(session, [replies[0]]);
    assert.equal(received.missing_question_ids.length, first.questions.length - 1);
    const saved = await readFile(first.answers_path, 'utf8');
    await updateProject({ sourceRoot, targetRoot: root });
    const second = call('--start');
    assert.equal(second.status, 'needs_input');
    assert.notEqual(second.setup_id, first.setup_id);
    assert.notEqual(second.answers_path, first.answers_path);
    assert.equal(await readFile(first.answers_path, 'utf8'), saved);
    assert.deepEqual(JSON.parse(await readFile(second.answers_path, 'utf8')).answers, {});
    assert.equal(call('--answers', first.answers_path, '--status').batch_id, first.batch_id);
    assert.throws(() => call('--start', '--answers', first.answers_path), /--start cannot be combined/);
    assert.throws(() => call('--start', '--check'), /--start cannot be combined/);
    assert.equal(await exists(join(root, '.io/runtime/setup/current-setup-path.txt')), false);
    for (const path of ['.harness/harness.yaml', '.harness/context-budget.json', 'CONTEXT.md']) assert.equal(await exists(join(root, path)), false);
    assert.equal(await readFile(join(root, '.harness/agents/EXEC.md'), 'utf8'), 'project instructions\n');
    assert.equal(await readFile(join(root, 'docs/contracts/project.md'), 'utf8'), 'project contract\n');
    const status = git('status', '--short', '--untracked-files=all');
    for (const path of ['app.mjs', '.harness/agents/EXEC.md', 'docs/contracts/project.md']) assert.ok(status.includes(path), path);
    assert.doesNotMatch(status, /\.io\/|\.harness\/scripts\/|\.harness\/src\//);
    for (const path of ['.harness/scripts/harness-setup.mjs', '.harness/src/workflow/setup-answers.mjs', '.io/runtime/setup']) git('check-ignore', '-v', path);
    assert.equal((await runDoctor({ root, sourceRoot })).diagnostics.some(({ code }) => code === 'execution_asset_missing'), false);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('setup asks only questions whose conditions are known and carries runtime context without budget questions', async () => {
  const { root, run, git } = await freshProject();
  try {
    const first = await run({});
    assert.equal(first.status, 'needs_input');
    assert.deepEqual(first.pending, first.questions[0]);
    const prompts = first.questions.map(({ prompt }) => prompt);
    assert.ok(!prompts.some((prompt) => prompt.startsWith('실행 provider 선택')));
    assert.ok(prompts.some((prompt) => prompt.startsWith('Tracker 선택')));
    assert.ok(prompts.some((prompt) => prompt.startsWith('로컬 관측성')));
    assert.doesNotMatch(JSON.stringify(first.questions), /로컬 계획 디렉터리|VictoriaLogs localhost port|인계용 예비 토큰|context 한도|최대 예상 토큰/);
    assert.ok(first.questions.every(({ context }) => context.includes('Codex CLI')));
    assert.equal(first.questions.some(({ prompt }) => prompt.startsWith('이 설정으로 계속할까요?')), false, 'confirmation waits until conditional questions have been resolved');
    // Nothing was written while answers were missing.
    for (const path of ['.harness/harness.yaml', '.harness/context-budget.json', 'CONTEXT.md', 'CONTEXT-MAP.md', '.harness/agents/EXEC.md']) assert.equal(await exists(join(root, path)), false, path);
    assert.doesNotMatch(git('status', '--short', '--untracked-files=all'), /CONTEXT\.md|docs\//);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('answering conditional setup batches applies defaults and keeps Harness files out of git status', async () => {
  const { root, run, git } = await freshProject();
  try {
    let first = await run({});
    let answers = {};
    let answered;
    for (let round = 0; round < 6; round += 1) {
      answers = { ...answers, ...answerBatch(first.questions, BATCH_CHOICES) };
      answered = await run(answers);
      if (answered.status === 'configured') break;
      first = answered;
    }
    assert.equal(answered.status, 'configured');
    const config = await readFile(join(root, '.harness/harness.yaml'), 'utf8');
    assert.doesNotMatch(config, /worktrees:/);
    assert.doesNotMatch(config, /provider: "codex"/);
    assert.match(config, /high_performance_model: "example-a"/);
    assert.match(config, /high_performance_reasoning_effort: "xhigh"/);
    assert.match(config, /low_performance_model: "example-b"/);
    assert.match(config, /low_performance_reasoning_effort: "low"/);
    assert.match(config, /mode: "local-markdown"/);
    assert.match(config, /enabled: false/);
    assert.deepEqual(JSON.parse(await readFile(join(root, '.harness/context-budget.json'), 'utf8')), { schema_version: 1, context_window_tokens: 128000, max_plan_tokens: 32000, handoff_reserve_tokens: 16000 });
    assert.equal(await exists(join(root, 'CONTEXT.md')), true);
    const status = git('status', '--short', '--untracked-files=all');
    assert.match(status, /CONTEXT\.md/);
    assert.match(status, /\.harness\/agents\/EXEC\.md/);
    assert.doesNotMatch(status, /\.codex\/|\.agents\/|\.harness\/src\//);
    git('check-ignore', '-v', '.harness/harness.yaml');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('setup ignores linked worktree placement and keeps the current workspace', async () => {
  const { root, cleanupRoot, run, git } = await freshProject({ linked: true });
  try {
    const before = git('worktree', 'list', '--porcelain');
    let batch = await run({});
    assert.ok(batch.questions.length > 0);
    assert.ok(batch.questions.every(({ context }) => context.includes('현재 실행 환경: Codex CLI')));
    assert.doesNotMatch(JSON.stringify(batch.questions), /워크트리|worktree/);
    let answers = {};
    for (let round = 0; round < 6; round += 1) {
      assert.doesNotMatch(JSON.stringify(batch.questions), /워크트리|worktree/);
      answers = { ...answers, ...answerBatch(batch.questions, BATCH_CHOICES) };
      batch = await run(answers);
      if (batch.status === 'configured') break;
    }
    assert.equal(batch.status, 'configured');
    assert.equal(git('worktree', 'list', '--porcelain'), before);
    const config = await readFile(join(root, '.harness/harness.yaml'), 'utf8');
    assert.doesNotMatch(config, /worktrees:/);
  } finally { await rm(cleanupRoot, { recursive: true, force: true }); }
});

test('setup does not ask for a worktree location', async () => {
  const { root, run } = await freshProject();
  try {
    const first = await run({});
    assert.doesNotMatch(JSON.stringify(first.questions), /워크트리|worktree/);
    assert.equal(await exists(join(root, '.harness/harness.yaml')), false);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('setup uses the current CLI and preserves the other provider model settings', async () => {
  const { root, run, answers, bin } = await freshProject({ provider: 'claude-code' });
  try {
    const choices = { ...BATCH_CHOICES, '복잡한 설계·최종 검토 모델 모델': 'opus', '일반 구현 모델 모델': 'sonnet', '서버·E2E 실행과 polling 모델 모델': 'sonnet', '문서·제한된 조사 모델 모델': 'haiku', '복잡한 설계·최종 검토 모델 추론': 'high' };
    let batch = await run({}), values = {};
    assert.ok(!batch.questions.some(({ prompt }) => prompt === '실행 provider 선택'));
    assert.ok(batch.questions.some(({ prompt, options }) => prompt.endsWith('모델 선택') && options.some(({ value }) => value === 'opus')));
    for (let round = 0; round < 8 && batch.status !== 'configured'; round++) {
      values = { ...values, ...answerBatch(batch.questions, choices) };
      batch = await run(values);
    }
    assert.equal(batch.status, 'configured');
    const claude = await readFile(join(root, '.harness/harness.yaml'), 'utf8');
    assert.match(claude, /claude-code:\s+high_performance_model: "opus"/);
    assert.doesNotMatch(claude, /provider: "claude-code"/);
    const runCodex = async (map) => {
      await writeFile(answers, JSON.stringify({ answers: map }));
      return JSON.parse(execFileSync(process.execPath, [join(root, '.harness/scripts/harness-setup.mjs'), '--root', root, '--answers', answers], { cwd: root, env: { ...process.env, HARNESS_PROVIDER_ID: 'codex', CODEX_THREAD_ID: 'setup-test-session', PATH: `${bin}:${process.env.PATH}` }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }));
    };
    batch = await runCodex({});
    values = { [batch.pending.id]: 'reuse' };
    batch = await runCodex(values);
    for (let round = 0; round < 8 && batch.status !== 'configured'; round++) {
      assert.ok(!batch.questions.some(({ prompt }) => prompt === '실행 provider 선택'));
      values = { ...values, ...answerBatch(batch.questions, BATCH_CHOICES) };
      batch = await runCodex(values);
    }
    assert.equal(batch.status, 'configured');
    const config = await readFile(join(root, '.harness/harness.yaml'), 'utf8');
    assert.match(config, /claude-code:[\s\S]*high_performance_model: "opus"/);
    assert.match(config, /codex:[\s\S]*high_performance_model: "example-a"/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('an answer that cannot fit whatever else is chosen is an error, not a gap to ask again', async () => {
  const { root, run } = await freshProject();
  try {
    const first = await run({});
    const tracker = first.questions.find(({ prompt }) => prompt === 'Tracker 선택');
    await assert.rejects(run({ ...answerBatch(first.questions, BATCH_CHOICES), [tracker.id]: 'bogus' }), /Invalid or stale selection for Tracker 선택#1/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('choosing GitHub omits local plan storage and disabled observability omits its configuration questions', async () => {
  const { root, run } = await freshProject();
  try {
    const first = await run({});
    const tracker = first.questions.find(({ prompt }) => prompt === 'Tracker 선택');
    // GitHub questions appear after the tracker choice; unrelated local storage and disabled observability stay absent.
    const github = await run({ ...answerBatch(first.questions, BATCH_CHOICES), [tracker.id]: 'github' });
    assert.equal(github.status, 'needs_input');
    const prompts = github.questions.map(({ prompt }) => prompt);
    assert.ok(prompts.includes('GitHub repository (owner/repo)'));
    assert.doesNotMatch(JSON.stringify(github.questions), /로컬 계획 디렉터리|VictoriaLogs localhost port|보존 일수|Actuator|service 이름|프로젝트 Git root|context 한도|최대 예상 토큰|인계용 예비 토큰/);
    assert.equal(await exists(join(root, '.harness/harness.yaml')), false);
  } finally { await rm(root, { recursive: true, force: true }); }
});

// These use the observed async UI wire format, through the installed CLI rather than overwriting its answer map.
async function showBatch(project, batch, callId = `call_${batch.batch_id}`) {
  const { root, answers, command } = project;
  const timestamp = new Date().toISOString();
  const events = [
    { type: 'session_meta', payload: { id: 'setup-test-session', cwd: root } },
    { timestamp, type: 'response_item', payload: { type: 'function_call', name: 'request_user_input_async', call_id: callId, arguments: JSON.stringify({ questions: batch.ui_questions }) } },
    { timestamp, type: 'response_item', payload: { type: 'function_call_output', call_id: callId, output: '{"accepted":true}' } },
  ];
  const transcript = join(answers, '..', 'rollout.jsonl');
  await writeFile(transcript, events.map((event) => JSON.stringify(event)).join('\n'));
  const status = command('--bind-ui', transcript);
  assert.equal(status.can_continue, false);
  assert.deepEqual(status.missing_question_ids, batch.questions.map(({ id }) => id));
  const selected = answerBatch(batch.questions, { ...BATCH_CHOICES, 'Tracker 선택': 'github', 'GitHub repository': 'example/project', 'Project owner': 'example', 'GitHub Project 선택': '8' });
  return batch.questions.map((question, index) => ({
    questionItemId: JSON.stringify(['request_user_input_async', callId, index]),
    question: batch.ui_questions[index].title.replace(/\s+/g, ' '),
    answer: question.options ? question.options.find(({ value }) => value === selected[question.id]).label : selected[question.id],
  }));
}

async function receive(project, replies) {
  const file = join(project.answers, '..', 'reply.txt');
  await writeFile(file, `<send_user_message_question_reply>\n${JSON.stringify(replies)}\n</send_user_message_question_reply>`);
  return project.command('--receive', file);
}

test('installed setup collects individual reordered answers, advances on the last, and applies only after final confirmation', async () => {
  const project = await freshProject();
  const { root, run, command, answers, bin, git, sourceRoot } = project;
  try {
    // GitHub discovery stays deterministic and offline; no remote writes are allowed in this check.
    await writeFile(join(bin, 'gh'), '#!/usr/bin/env node\nconst a=process.argv.slice(2);if(a[0]==="project"&&a[1]==="list")console.log(JSON.stringify({projects:[{number:8,title:"Workflow"}]}));else if(a[0]==="project"&&a[1]==="field-list")console.log(JSON.stringify({fields:[{name:"Workflow Status",type:"ProjectV2SingleSelectField",options:["Planned","In Progress","Blocked","Done"].map(name=>({name}))}]}));else if(!["auth","api","repo"].includes(a[0]))process.exit(9);\n');
    await chmod(join(bin, 'gh'), 0o755);
    let batch = await run({});
    const initial = await readFile(answers, 'utf8');
    assert.equal(command('--status').can_continue, false);
    assert.equal(await readFile(answers, 'utf8'), initial, 'status is read-only');
    assert.deepEqual(command().ui_questions, batch.ui_questions, 'an unbound retry keeps the same form');
    let oldReply;
    const batches = [];
    for (let round = 0; round < 12; round += 1) {
      assert.equal(batch.status, 'needs_input');
      batches.push(batch);
      assert.doesNotMatch(JSON.stringify(batch.questions), /로컬 계획 디렉터리|VictoriaLogs localhost port|로그 보존 일수|Actuator|Spring service/);
      if (batch.questions.some(({ prompt }) => prompt === '이 설정으로 계속할까요?')) {
        const transcript = join(answers, '..', 'rollout.jsonl'), timestamp = new Date().toISOString();
        const changed = batch.ui_questions.map((item) => ({ ...item, title: item.title.split('\n')[0] }));
        await writeFile(transcript, [JSON.stringify({ type: 'session_meta', payload: { id: 'setup-test-session', cwd: root } }), JSON.stringify({ type: 'response_item', timestamp, payload: { type: 'function_call', name: 'request_user_input_async', call_id: 'unreviewed', arguments: JSON.stringify({ questions: changed }) } }), JSON.stringify({ type: 'response_item', timestamp, payload: { type: 'function_call_output', call_id: 'unreviewed', output: '{"accepted":true}' } })].join('\n'));
        assert.throws(() => command('--bind-ui', transcript), /No accepted UI call/, 'final approval must include the complete summary');
      }
      const replies = await showBatch(project, batch);
      if (oldReply) {
        const ignored = await receive(project, [oldReply]);
        assert.equal(ignored.ignored, 1);
        assert.equal(ignored.missing_question_ids.length, replies.length);
      }
      const reversed = [...replies].reverse();
      for (const [index, reply] of reversed.entries()) {
        const status = await receive(project, [reply]);
        assert.equal(status.can_continue, index === reversed.length - 1);
        assert.equal(status.missing_question_ids.length, reversed.length - index - 1);
        assert.deepEqual(await receive(project, [reply]), status, 'duplicate delivery is idempotent');
        if (index !== reversed.length - 1) assert.equal(command().status, 'waiting', 'partial replies cannot run discovery/application');
      }
      for (const path of ['.harness/harness.yaml', '.harness/context-budget.json', 'CONTEXT.md', '.harness/agents/EXEC.md']) assert.equal(await exists(join(root, path)), false, path);
      assert.equal(command('--status').status, 'ready');
      oldReply = replies[0];
      batch = command();
      if (batch.status === 'configured') break;
    }
    assert.equal(batch.status, 'configured');
    assert.deepEqual(batches.at(-1).questions.map(({ prompt }) => prompt), ['이 설정으로 계속할까요?']);
    assert.equal(command('--status').can_continue, false);
    assert.match(await readFile(join(root, '.harness/harness.yaml'), 'utf8'), /mode: "github"/);
    const config = await readFile(join(root, '.harness/harness.yaml'), 'utf8');
    await receive(project, [oldReply]);
    assert.equal(await readFile(join(root, '.harness/harness.yaml'), 'utf8'), config);

    // Update preserves app-owned changes and restores the newly required managed runtime.
    await mkdir(join(root, 'docs/contracts'), { recursive: true });
    await writeFile(join(root, 'docs/contracts/project.md'), 'project contract\n');
    await writeFile(join(root, 'app.mjs'), 'export const owned = true;\n');
    git('add', 'app.mjs');
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-qm', 'app');
    await writeFile(join(root, 'app.mjs'), 'export const owned = false;\n');
    const helper = '.harness/src/workflow/setup-answers.mjs';
    await rm(join(root, helper));
    assert.ok((await runDoctor({ root, sourceRoot })).diagnostics.some(({ code, path }) => code === 'execution_asset_missing' && path?.endsWith(helper)));
    await updateProject({ sourceRoot, targetRoot: root });
    assert.equal((await runDoctor({ root, sourceRoot })).diagnostics.some(({ code }) => code === 'execution_asset_missing'), false);
    assert.match(await readFile(join(root, '.codex/skills/setup/references/native-choices.md'), 'utf8'), /--receive|--bind-ui|--cancel/);
    assert.equal(command('--status').status, 'configured');
    for (const path of [helper, '.harness/scripts/harness-setup.mjs', '.codex/skills/setup/references/answer-delivery.md', '.io/runtime/setup']) git('check-ignore', '-v', path);
    const status = git('status', '--short', '--untracked-files=all');
    assert.match(status, / M app\.mjs/);
    for (const path of ['.harness/agents/EXEC.md', 'docs/contracts/project.md']) assert.ok(status.includes(path), path);
    assert.doesNotMatch(status, /\.codex\/|\.agents\/|\.harness\/src\/|\.io\//);
    assert.equal(await readFile(join(root, 'app.mjs'), 'utf8'), 'export const owned = false;\n');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('cancelled setup ignores late form answers and cannot resume or change existing configuration', async () => {
  const project = await freshProject();
  const { root, run, command, answers } = project;
  try {
    const config = 'custom: original\n', budget = '{"original":true}\n';
    await (await import('node:fs/promises')).mkdir(join(root, '.harness'), { recursive: true });
    await writeFile(join(root, '.harness/harness.yaml'), config);
    await writeFile(join(root, '.harness/context-budget.json'), budget);
    const batch = await run({});
    const replies = await showBatch(project, batch);
    command('--cancel');
    const snapshot = await readFile(answers, 'utf8');
    const result = await receive(project, replies);
    assert.equal(result.status, 'cancelled');
    assert.equal(result.can_continue, false);
    assert.equal(await readFile(answers, 'utf8'), snapshot);
    assert.equal(command().status, 'cancelled');
    assert.equal(await readFile(join(root, '.harness/harness.yaml'), 'utf8'), config);
    assert.equal(await readFile(join(root, '.harness/context-budget.json'), 'utf8'), budget);
    assert.equal(await exists(join(root, 'CONTEXT.md')), false);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('setup refuses unverified calls, acceptance payloads, invalid item IDs and conflicting duplicates', async () => {
  const project = await freshProject();
  const { root, run, command, answers } = project;
  try {
    const batch = await run({});
    const replies = await showBatch(project, batch);
    const snapshot = await readFile(answers, 'utf8');
    const transcript = join(answers, '..', 'rollout.jsonl');
    const valid = await readFile(transcript, 'utf8');
    await writeFile(transcript, valid.replace('setup-test-session', 'another-session'));
    assert.throws(() => command('--bind-ui', transcript), /does not match/);
    const withoutTime = valid.split('\n').map((line) => { const event = JSON.parse(line); if (event.payload.type === 'function_call') delete event.timestamp; return JSON.stringify(event); }).join('\n');
    await writeFile(transcript, withoutTime);
    assert.throws(() => command('--bind-ui', transcript), /No accepted UI call/);
    await writeFile(transcript, valid.replace('accepted\\\":true', 'accepted\\\":false'));
    assert.throws(() => command('--bind-ui', transcript), /No accepted UI call/);
    await writeFile(transcript, valid + '\n' + valid.split('\n').slice(1).join('\n'));
    assert.throws(() => command('--bind-ui', transcript), /Multiple accepted UI calls/);
    await writeFile(join(answers, '..', 'reply.txt'), '{"accepted":true}');
    assert.throws(() => command('--receive', join(answers, '..', 'reply.txt')), /actual UI reply/);
    await assert.rejects(receive(project, [{ ...replies[0], questionItemId: JSON.stringify(['request_user_input_async', JSON.parse(replies[0].questionItemId)[1], 999]) }]), /does not match/);
    assert.equal(await readFile(answers, 'utf8'), snapshot, 'invalid messages leave all answers unchanged');
    const index = batch.questions.findIndex(({ options }) => options?.length > 1);
    await receive(project, [replies[index]]);
    const other = batch.questions[index].options.find(({ label }) => label !== replies[index].answer).label;
    await assert.rejects(receive(project, [{ ...replies[index], answer: other }]), /Conflicting duplicate/);
    assert.equal(await exists(join(root, '.harness/harness.yaml')), false);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('setup binds the actual call and accepts answers by item ID even when the title changes', async () => {
  const project = await freshProject();
  const { root, run, command, answers } = project;
  try {
    const config = `agents:\n  codex:\n    high_performance_model: ${'model'.repeat(70)}\ntracker:\n  mode: github\n`;
    await (await import('node:fs/promises')).mkdir(join(root, '.harness'), { recursive: true });
    await writeFile(join(root, '.harness/harness.yaml'), config);
    const batch = await run({});
    assert.equal(batch.questions.length, 1);
    const title = batch.ui_questions[0].title;
    assert.ok(Buffer.byteLength(title) > 512);
    const transcript = join(answers, '..', 'rollout.jsonl');
    const timestamp = new Date().toISOString();
    const wrongCall = { type: 'response_item', timestamp, payload: { type: 'function_call', name: 'request_user_input_async', call_id: 'call_correct', arguments: JSON.stringify({ questions: [{ ...batch.ui_questions[0], title: '다르게 표시된 질문' }] }) } };
    const wrongOutput = { type: 'response_item', timestamp, payload: { type: 'function_call_output', call_id: 'call_correct', output: '{"accepted":true}' } };
    await writeFile(transcript, [JSON.stringify({ type: 'session_meta', payload: { id: 'setup-test-session', cwd: root } }), JSON.stringify(wrongCall), JSON.stringify(wrongOutput)].join('\n'));
    assert.equal(command('--bind-ui', transcript).status, 'waiting');
    const reply = { questionItemId: JSON.stringify(['request_user_input_async', 'call_correct', 0]), question: '변경되거나 잘린 제목', answer: '새로 설정' };
    const oldReply = { ...reply, questionItemId: JSON.stringify(['request_user_input_async', 'call_old', 0]) };
    assert.equal((await receive(project, [oldReply])).ignored, 1);
    const result = await receive(project, [reply]);
    assert.equal(result.can_continue, true);
    assert.deepEqual(result.missing_question_ids, []);
    assert.equal(await readFile(join(root, '.harness/harness.yaml'), 'utf8'), config);
    assert.equal(command('--bind-ui', transcript).status, 'ready', 'rebinding the same accepted call preserves answers');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('installed setup can revise a mistaken Project owner and select its current value', async () => {
  const project = await freshProject();
  const { root, run, command, bin, answers, sourceRoot, git } = project;
  try {
    await writeFile(join(root, 'app.mjs'), 'project owned\n');
    await rm(join(root, '.harness/src/workflow/setup-answers.mjs'));
    await updateProject({ sourceRoot, targetRoot: root });
    git('check-ignore', '-v', '.harness/src/workflow/setup-answers.mjs');
    assert.match(git('status', '--short', '--untracked-files=all'), /app\.mjs/);
    assert.equal(await readFile(join(root, 'app.mjs'), 'utf8'), 'project owned\n');
    await writeFile(join(bin, 'gh'), '#!/usr/bin/env node\nconst a=process.argv.slice(2);if(a[0]==="project"&&a[1]==="list"){if(a[a.indexOf("--owner")+1]!=="example")process.exit(8);console.log(JSON.stringify({projects:[{number:8,title:"Workflow"}]}));}else if(a[0]==="project"&&a[1]==="field-list")console.log(JSON.stringify({fields:[{name:"Workflow Status",type:"ProjectV2SingleSelectField",options:["Planned","In Progress","Blocked","Done"].map(name=>({name}))}]}));else if(!["auth","api","repo"].includes(a[0]))process.exit(9);\n');
    await chmod(join(bin, 'gh'), 0o755);
    let batch = await run({});
    let ownerReply;
    for (let round = 0; round < 8; round++) {
      const replies = await showBatch(project, batch);
      const ownerIndex = batch.questions.findIndex(({ prompt }) => prompt === 'Project owner');
      if (ownerIndex >= 0) {
        assert.deepEqual(batch.ui_questions[ownerIndex].options, ['현재 값 사용: example']);
        ownerReply = { ...replies[ownerIndex], answer: '그걸로 해' };
        replies[ownerIndex] = ownerReply;
      }
      await receive(project, replies);
      if (ownerReply) break;
      batch = command();
    }
    assert.ok(ownerReply);
    assert.throws(() => command(), /Project owner는 GitHub/);
    assert.equal(await exists(join(root, '.harness/harness.yaml')), false);
    assert.equal(command('--revise', 'Project owner#1').status, 'revised');
    assert.throws(() => command('--revise', 'Project owner#1'), /recorded Project owner/);
    batch = command();
    const index = batch.questions.findIndex(({ prompt }) => prompt === 'Project owner');
    assert.ok(index >= 0);
    const replies = await showBatch(project, batch);
    replies[index].answer = '현재 값 사용: example';
    assert.equal((await receive(project, [ownerReply])).ignored, 1);
    await receive(project, replies);
    assert.equal(JSON.parse(await readFile(answers, 'utf8')).answers['Project owner#1'], 'example');
    assert.equal(command().status, 'needs_input');
    assert.equal(await exists(join(root, '.harness/harness.yaml')), false);
    command('--cancel');
    assert.throws(() => command('--revise', 'Project owner#1'), /cancelled or configured/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('installed setup collects all individual form replies directly from its conversation', async () => {
  const project = await freshProject();
  const { root, run, command, answers, sourceRoot, git } = project;
  try {
    await writeFile(join(root, 'app.mjs'), 'application owned\n');
    await rm(join(root, '.harness/src/workflow/setup-answers.mjs'));
    await updateProject({ sourceRoot, targetRoot: root });
    git('check-ignore', '-v', '.harness/src/workflow/setup-answers.mjs');
    assert.match(git('status', '--short', '--untracked-files=all'), /app\.mjs/);
    assert.equal(await readFile(join(root, 'app.mjs'), 'utf8'), 'application owned\n');
    const batch = await run({});
    const replies = await showBatch(project, batch);
    const transcript = join(answers, '..', 'rollout.jsonl');
    const message = (reply) => JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: `<send_user_message_question_reply>\n${JSON.stringify([reply])}\n</send_user_message_question_reply>` }] } });
    const reversed = [...replies].reverse();
    await appendFile(transcript, '\n' + message(reversed[0]));
    assert.equal(command('--receive-rollout', transcript).missing_question_ids.length, replies.length - 1);
    await appendFile(transcript, '\n' + reversed.slice(1).map(message).join('\n'));
    const next = command('--receive-rollout', transcript);
    assert.equal(next.status, 'needs_input', 'a completed batch continues into the next batch in the same call');
    assert.equal(next.received.can_continue, true);
    assert.deepEqual(next.received.missing_question_ids, []);
    assert.notEqual(next.batch_id, batch.batch_id);
    assert.equal(await exists(join(root, '.harness/harness.yaml')), false);
    assert.equal(command().batch_id, next.batch_id);
    command('--cancel');
    const snapshot = await readFile(answers, 'utf8');
    assert.equal(command('--receive-rollout', transcript).status, 'cancelled');
    assert.equal(await readFile(answers, 'utf8'), snapshot);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('setup finds its conversation and accepts a direct answer to one displayed choice', async () => {
  const project = await freshProject();
  const { root, run, command, answers, bin, sourceRoot, git } = project;
  try {
    await writeFile(join(root, 'app.mjs'), 'application owned\n');
    await updateProject({ sourceRoot, targetRoot: root });
    git('check-ignore', '-v', '.codex/harness/providers/codex.mjs');
    assert.match(git('status', '--short', '--untracked-files=all'), /app\.mjs/);
    await (await import('node:fs/promises')).mkdir(join(root, '.harness'), { recursive: true });
    await writeFile(join(root, '.harness/harness.yaml'), 'tracker:\n  mode: github\n');
    const batch = await run({});
    assert.equal(batch.questions.length, 1);
    await showBatch(project, batch);
    const transcript = join(answers, '..', 'rollout.jsonl');
    const home = join(root, '.io/codex-home');
    const sessions = join(home, 'sessions', '2026', '11', '13');
    await mkdir(sessions, { recursive: true });
    await writeFile(join(sessions, 'rollout-2026-11-13T00-00-00-setup-test-session.jsonl'), await readFile(transcript));
    const call = () => JSON.parse(execFileSync(process.execPath, [join(root, '.harness/scripts/harness-setup.mjs'), '--root', root, '--answers', answers, '--receive-rollout'], { cwd: root, env: { ...process.env, CODEX_HOME: home, HARNESS_PROVIDER_ID: 'codex', CODEX_THREAD_ID: 'setup-test-session', PATH: `${bin}:${process.env.PATH}` }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }));
    const rollout = join(sessions, 'rollout-2026-11-13T00-00-00-setup-test-session.jsonl');
    const message = (text) => '\n' + JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] } });
    await appendFile(rollout, message('설명해 주세요'));
    assert.equal(call().can_continue, false);
    await appendFile(rollout, message('새로 설정하겠다는 뜻으로 이해했습니다.'));
    const next = call();
    assert.equal(next.status, 'needs_input');
    assert.equal(next.received.can_continue, true);
    assert.equal(JSON.parse(await readFile(answers, 'utf8')).answers[batch.questions[0].id], 'reconfigure');
    assert.equal(command().batch_id, next.batch_id);
    assert.match(await readFile(join(root, '.harness/harness.yaml'), 'utf8'), /mode: github/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

// Installed Claude Code consumer: setup answers arrive through --reply (there is no Codex rollout to bind to), the
// shared configuration lands at .harness/harness.yaml, Doctor passes for a Claude-only installation, and git status
// shows only application-owned files plus the intentionally visible contract runner.
test('resolve-answer completing a batch returns the next batch in one call and a partial one does not continue', async () => {
  const project = await freshProject();
  const { root, run, command } = project;
  try {
    const batch = await run({});
    await showBatch(project, batch);
    const [first, ...rest] = batch.questions;
    const resolve = (question) => command('--resolve-answer', JSON.stringify({ question_id: question.id, value: firstOption(question) }));
    if (rest.length) {
      for (const question of rest) {
        const partial = resolve(question);
        assert.equal(partial.status, 'waiting');
        assert.equal(partial.received, undefined);
      }
    }
    const next = resolve(first);
    assert.notEqual(next.status, 'ready');
    assert.notEqual(next.status, 'waiting');
    assert.equal(next.received.can_continue, true);
    assert.deepEqual(next.received.missing_question_ids, []);
    assert.equal(command().status, next.status);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('installed Claude Code consumer completes setup through --reply and passes Doctor', async () => {
  const { spawnSync } = await import('node:child_process');
  const { parseYaml } = await import('../.harness/src/eval/yaml.mjs');
  const root = await mkdtemp(join(tmpdir(), 'harness-setup-claude-'));
  const sourceRoot = fileURLToPath(new URL('../', import.meta.url));
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' });
  try {
    execFileSync('git', ['init', '-q', '-b', 'main', root]);
    execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '--allow-empty', '-qm', 'initial'], { cwd: root });
    await writeFile(join(root, 'app.txt'), 'application file');
    const install = spawnSync(process.execPath, [join(sourceRoot, 'bin/harness-install.mjs'), 'install', '--project', root, '--provider', 'claude-code'], { encoding: 'utf8' });
    assert.equal(install.status, 0, install.stdout + install.stderr);
    const env = { ...process.env, HARNESS_PROVIDER_ID: 'claude-code' };
    delete env.CODEX_THREAD_ID;
    const cli = join(root, '.harness/scripts/harness-setup.mjs');
    const run = (...args) => spawnSync(process.execPath, [cli, '--root', root, ...args], { cwd: root, env, encoding: 'utf8' });
    const last = (result) => JSON.parse(result.stdout.trim().split('\n').at(-1));
    const started = last(run('--start'));
    assert.equal(started.status, 'needs_input');
    // Codex-only delivery is refused for Claude Code, and the reverse is refused for Codex.
    assert.match(run('--answers', started.answers_path, '--receive-rollout').stderr, /Current Codex session ID is unavailable|Codex/);
    const choose = ({ id, options, current }) => {
      if (/Tracker/.test(id)) return 'local-markdown';
      if (/Beads/.test(id) || /관측성/.test(id)) return '아니요';
      if (/이 설정으로 계속할까요/.test(id)) return '예';
      if (/추론 강도/.test(id)) return 'low';
      if (/모델 선택/.test(id)) return 'sonnet';
      return options?.length ? options[0].label : `현재 값 사용: ${current}`;
    };
    let state = started, rounds = 0;
    while (state.status === 'needs_input') {
      assert.ok(++rounds < 8, 'setup did not converge');
      const reply = join(started.answers_path, '..', `reply-${rounds}.json`);
      await writeFile(reply, JSON.stringify(state.questions.map((question) => ({ question_id: question.id, answer: choose(question) }))));
      assert.equal(last(run('--answers', started.answers_path, '--reply', reply)).can_continue, true);
      const next = run('--answers', started.answers_path);
      assert.equal(next.status, 0, next.stdout + next.stderr);
      state = last(next);
    }
    assert.equal(state.status, 'configured');
    const config = parseYaml(await readFile(join(root, '.harness/harness.yaml'), 'utf8'));
    assert.equal(config.agents['claude-code'].implementation_model, 'sonnet');
    assert.equal(config.agents['claude-code'].implementation_reasoning_effort, 'low');
    assert.equal(config.tracker.mode, 'local-markdown');
    assert.equal(await exists(join(root, '.codex/harness.yaml')), false);
    assert.equal(await exists(join(root, 'CONTEXT.md')), true, 'setup templates come from the Claude skill directory');
    git('check-ignore', '-q', '.harness/harness.yaml');
    const doctor = await runDoctor({ root, sourceRoot });
    assert.deepEqual(doctor.diagnostics.filter(({ severity }) => severity === 'error'), []);
    const status = statusWithoutManagedGitignore(root).split('\n').filter(Boolean);
    assert.ok(status.includes('?? app.txt'), 'application files stay visible');
    assert.ok(!status.some((line) => /\.claude\/|\.codex\/|\.agents\/|\.github\/|\.harness\/(?!agents\/)/.test(line)), `every Harness-managed path, including the contract runner, stays out of git status:\n${status.join('\n')}`);
    assert.match(git('check-ignore', '-v', '.harness/contracts.mjs'), /\.git\/info\/exclude:\d+:\/\.harness\/contracts\.mjs\t\.harness\/contracts\.mjs/, 'the contract runner is excluded like every other managed file');
  } finally { await rm(root, { recursive: true, force: true }); }
});
