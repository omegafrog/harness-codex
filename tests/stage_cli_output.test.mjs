import './support/trusted-codex-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { appendFile, mkdir, readFile, readdir, symlink, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { updateProject } from '../.harness/src/installer/update.mjs';
import { runDoctor } from '../.harness/src/doctor/doctor.mjs';
import { compactFinished, compactQuestions, explainError, extractVerbose, launchResult, spawnInstruction, stageEnvelope } from '../.harness/src/workflow/stage-cli.mjs';
import { consumerWorkflow, sourceRoot } from './support/consumer-workflow.mjs';
import { withDecisionContext } from './support/decision-question.mjs';
import { childRollout, parentRollout, rolloutPath, writeRollout } from './support/codex-subagent-rollout.mjs';

const REQUEST = '게시글 삭제 기능을 추가해줘';
const NATIVE = 'harness-native-stage.mjs';
const PREPARE = 'harness-prepare-input.mjs';
const exec = (workspace, script, args = [], input) => spawnSync(process.execPath, [join(workspace, '.harness/scripts', script), ...args], { cwd: workspace, encoding: 'utf8', input });
const ok = (result) => { assert.equal(result.status, 0, result.stderr || result.stdout); return JSON.parse(result.stdout); };
// A refusal is one JSON object: what happened, why, and the exact next step or the decision the user makes.
function assertActionable(body) {
  assert.equal(typeof body.why, 'string', `says why: ${JSON.stringify(body)}`);
  assert.ok(body.why.length > 10);
  assert.ok((Array.isArray(body.next) && body.next.length && body.next.every((step) => typeof step === 'string' && step.trim())) || (typeof body.user_decision === 'string' && body.user_decision.trim()), `a next step or a user decision: ${JSON.stringify(body)}`);
}
const refusal = (result, code) => {
  assert.notEqual(result.status, 0, 'the command refuses');
  const body = JSON.parse(result.stderr || result.stdout);
  assert.equal(body.code, code, JSON.stringify(body));
  assertActionable(body);
  return body;
};
// Runs a printed `node .harness/scripts/<script> ...` command the way the orchestrator does, filling the agent placeholder.
const runPrinted = (workspace, command, agentId = 'agent-1') => {
  const parts = command.replace('<agent_id>', agentId).split(' ');
  assert.equal(parts[0], 'node', command);
  return spawnSync(process.execPath, parts.slice(1), { cwd: workspace, encoding: 'utf8' });
};
const SKIPPED = (analysis) => ({ files: { [analysis]: '# Stakeholder 분석\n\n- 판정: 생략\n- 근거: 기존 승인 Spec의 업무 하나 안의 변경\n' }, artifacts: [{ path: analysis, kind: 'stakeholder_analysis' }], summary: '생략 판정' });
const question = withDecisionContext({ question_id: 'q-1', title: '삭제한 글을 복구할 수 있나요?', options: [{ id: 'no', label: '복구할 수 없다', consequence: '삭제는 되돌릴 수 없다', evidence: [] }, { id: 'yes', label: '복구할 수 있다', consequence: '삭제 상태를 보관한다', evidence: [] }], recommended_option_id: 'no', rationale: '요구사항이 그렇게 말한다', decision_kind: null });

test('an installed stage honors an explicit model and effort and refuses a mismatched Codex worker', async (t) => {
  const { workspace, tree, treeGit, specPath, submitStage } = await consumerWorkflow(t, REQUEST);
  const record = JSON.parse(await readFile(tree.worktree_ref, 'utf8'));
  const priorBinding = { provider: 'codex', model: 'codex-workflow', reasoning_effort: 'low' };
  record.workflow_binding = priorBinding;
  await writeFile(tree.worktree_ref, JSON.stringify(record));
  const { session_id: parentId } = record.agent_sessions.orchestrator;
  const selected = { provider: 'codex', model: 'gpt-6-luna', reasoning_effort: 'medium' };
  const stage = 'discover';
  const launched = ok(exec(workspace, NATIVE, ['launch', '--stage-id', stage, '--stage-binding', JSON.stringify(selected)]));
  const { model_tier, ...binding } = launched.binding;
  assert.deepEqual(binding, selected);
  assert.deepEqual(JSON.parse(await readFile(tree.worktree_ref, 'utf8')).workflow_binding, priorBinding);
  const agent = 'bound-worker';
  ok(runPrinted(workspace, launched.next.bind, agent));
  const assignment = await readFile(join(workspace, '.io/runtime/executions', launched.execution_id, 'assignment.md'), 'utf8');
  assert.match(assignment, /^- agent_id: bound-worker$/m);
  assert.match(assignment, /^- receive_command: .*--agent-id 'bound-worker'$/m);
  const command = exec(workspace, 'harness-native-command.mjs', ['--root', workspace, '--execution-id', launched.execution_id, '--agent-id', agent, '--', process.execPath, '-e', 'process.stdout.write("ok")']);
  assert.equal(command.status, 0, command.stderr);
  assert.equal(command.stdout, 'ok');
  await submitStage({ stage, started: launched }, SKIPPED(specPath('stakeholder-analysis.md')));
  const head = treeGit('rev-parse', 'HEAD');
  const missing = refusal(runPrinted(workspace, launched.next.finish), 'MODEL_BINDING_UNVERIFIED');
  assert.ok(missing.next.some((step) => step.endsWith(launched.next.finish)));

  const sessions = join(process.env.CODEX_HOME, 'sessions');
  const thread = randomUUID();
  const rollout = (id, events) => writeFile(join(sessions, `rollout-fixture-${id}.jsonl`), `${events.map((event) => JSON.stringify(event)).join('\n')}\n`);
  await mkdir(sessions, { recursive: true });
  await rollout(parentId, [
    { type: 'session_meta', payload: { id: parentId, cwd: workspace } },
    { type: 'event_msg', timestamp: new Date().toISOString(), payload: { type: 'item_completed', item: { type: 'SubAgentActivity', kind: 'started', agent_path: `/root/${agent}`, agent_thread_id: thread } } },
  ]);
  const worker = (model, effort) => rollout(thread, [
    { type: 'session_meta', payload: { id: thread, cwd: workspace, parent_thread_id: parentId, source: { subagent: { thread_spawn: { parent_thread_id: parentId, depth: 1, agent_path: `/root/${agent}` } } } } },
    { type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn' } },
    { type: 'turn_context', payload: { turn_id: 'turn', model, effort } },
    { type: 'event_msg', payload: { type: 'task_complete', turn_id: 'turn', last_agent_message: 'fixture complete' } },
  ]);
  const attest = async (model, effort) => {
    const directory = join(workspace, '.io/runtime/executions', launched.execution_id);
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, 'native-attestation.jsonl'), `${JSON.stringify({
      schema_version: 1, execution_id: launched.execution_id, stage_id: stage,
      parent_session_id: parentId, native_agent_id: agent, thread_id: thread,
      status: 'captured', turns: [{ turn_id: 'turn', status: 'completed', model, reasoning_effort: effort }],
    })}\n`);
  };
  for (const [model, effort] of [['gpt-6.2-astra', 'medium'], ['gpt-6-luna', 'low']]) {
    await worker(selected.model, selected.reasoning_effort);
    await attest(selected.model, selected.reasoning_effort);
    await appendFile(join(sessions, `rollout-fixture-${thread}.jsonl`), [
      { type: 'event_msg', payload: { type: 'task_started', turn_id: 'repair' } },
      { type: 'turn_context', payload: { turn_id: 'repair', model, effort } },
      { type: 'event_msg', payload: { type: 'task_complete', turn_id: 'repair', last_agent_message: 'mismatching repair' } },
    ].map((event) => `${JSON.stringify(event)}\n`).join(''));
    const mismatch = refusal(runPrinted(workspace, launched.next.finish), 'MODEL_BINDING_MISMATCH');
    assert.ok(mismatch.why.includes(`${model}/${effort} (completed)`));
    assert.ok(mismatch.next.every((step) => !step.includes('finish')));
    assert.equal(treeGit('rev-parse', 'HEAD'), head);
  }
  await worker(selected.model, selected.reasoning_effort);
  await attest(selected.model, selected.reasoning_effort);
  const inspected = ok(exec(workspace, NATIVE, ['inspect', '--execution-id', launched.execution_id]));
  assert.deepEqual(inspected.requested_binding, selected);
  assert.deepEqual(inspected.observed_bindings, [{ model: selected.model, reasoning_effort: selected.reasoning_effort, turn_id: 'turn' }]);
  assert.equal(ok(runPrinted(workspace, launched.next.finish)).code, 'OK');
  assert.equal(treeGit('status', '--short', '-uall'), '');
  const asset = '.harness/scripts/harness-native-stage.mjs';
  await unlink(join(workspace, asset));
  assert.ok((await runDoctor({ root: workspace })).diagnostics.some(({ code, path }) => code === 'execution_asset_missing' && path === join(workspace, asset)));
  await writeFile(join(workspace, 'app.txt'), 'application edit\n');
  await updateProject({ sourceRoot, targetRoot: workspace });
  assert.equal(await readFile(join(workspace, asset), 'utf8'), await readFile(join(sourceRoot, asset), 'utf8'));
  assert.equal(await readFile(join(workspace, 'app.txt'), 'utf8'), 'application edit\n');
  assert.equal(treeGit('status', '--short', '-uall'), ' M app.txt\n');
  for (const path of [asset, '.harness/schemas/input.schema.json']) assert.match(treeGit('check-ignore', '-v', path), /info\/exclude/);
});

test('update restores the output module of an installed consumer and Doctor requires it', async (t) => {
  const flow = await consumerWorkflow(t, REQUEST);
  const { primary } = flow;
  const module = '.harness/src/workflow/stage-cli.mjs';
  const git = (...args) => spawnSync('git', ['-C', primary, ...args], { encoding: 'utf8' }).stdout;
  await unlink(join(primary, module));
  const lockPath = join(primary, '.harness/harness-lock.json');
  const lock = JSON.parse(await readFile(lockPath, 'utf8'));
  delete lock.files[module];
  await writeFile(lockPath, `${JSON.stringify(lock, null, 2)}\n`);
  assert.ok((await runDoctor({ root: primary, sourceRoot })).diagnostics.some((item) => item.code === 'execution_asset_missing' && item.path === join(primary, module)), 'Doctor requires the module');
  assert.ok(!existsSync(join(primary, module)));
  await updateProject({ sourceRoot, targetRoot: primary });
  assert.equal(await readFile(join(primary, module), 'utf8'), await readFile(join(sourceRoot, module), 'utf8'), 'update installs the module');
  assert.ok(JSON.parse(await readFile(lockPath, 'utf8')).files[module], 'update records it');
  assert.equal((await runDoctor({ root: primary, sourceRoot })).diagnostics.some((item) => item.code === 'execution_asset_missing'), false);
  assert.match(git('check-ignore', '-v', module), /info\/exclude/);
  assert.equal(git('status', '--short', '--untracked-files=all').trim(), '');
});

test('the explanation catalogue covers the errors the stage commands throw and each explanation leaves a next step', async () => {
  const files = ['.harness/src/workflow/stage-input.mjs', '.harness/src/workflow/requirements-restart.mjs', '.harness/src/workflow/stage-takeover.mjs', '.harness/src/workflow/execution-state.mjs', '.harness/src/workflow/worktree-stages.mjs', '.harness/scripts/harness-prepare-input.mjs', '.harness/scripts/harness-native-stage.mjs', '.harness/src/workflow/cli-context.mjs', '.harness/src/workflow/execution-input.mjs', '.harness/src/workflow/tactical-tickets.mjs'];
  // Internal integrity failures name no recovery the orchestrator can run; they fall back to a report-to-user decision.
  const INTEGRITY = /^(spawn-record |Invalid process identity|Invalid workflow state schema|Workflow reference mismatch|Workflow already active|Current stage is not|Current workflow stage is not completed|Recovery target|Stage execution changed|Invalid terminal transition|Invalid orchestrator session|Unsafe|Invalid, duplicate|Invalid canonical|Invalid restart|Invalid interrupted|Cannot (archive|recover|establish)|Unknown interrupted|Stage workspace must|Planning workspace|Producer|Execution session|Restart input session|Invalid active worktree|Invalid execution input identity|Canonical worktree|Invalid E2E|Invalid test defect|Invalid deferred|Invalid ID|Cannot verify|Blocked implementation result|Legacy SUBTASK_REQUIRED|Multiple restart|Spec approval|Pending answers|Recorded decision|Dependency incomplete|Native output|Native agent|Native subagent (output|binding is)|Tactical contract revalidation|Reconciliation|Input|Restart archive|Archived restart|Worktree reference does not match workflow|harness-.*printed no result)/;
  const messages = new Set();
  for (const file of files) {
    const text = await readFile(join(sourceRoot, file), 'utf8');
    for (const [, quote, body] of text.matchAll(/new Error\((['`])((?:\\.|(?!\1)[^\\])*)\1/g)) messages.add(body.replace(/\$\{[^}]*\}/g, 'X').replace(/\\(.)/g, '$1'));
  }
  assert.ok(messages.size > 100, `scanned ${messages.size} messages`);
  const generic = [];
  for (const message of messages) {
    const body = explainError(new Error(message), { root: join(sourceRoot, 'no-such-workspace'), stageId: 'requirements-fix', executionId: 'x-1' });
    assertActionable(body);
    if (['HARNESS_ERROR', 'UNCLASSIFIED_HARNESS_ERROR'].includes(body.code) && !INTEGRITY.test(message)) generic.push(message);
  }
  assert.deepEqual(generic, [], 'every error the orchestrator can act on has an explanation; add a rule (or list an integrity failure)');

  // The refusals that cannot be provoked on a clean consumer, each with its own explanation.
  const explain = (message, context = {}) => explainError(new Error(message), { root: join(sourceRoot, 'no-such-workspace'), stageId: 'requirements-fix', executionId: 'x-1', ...context });
  for (const [message, code] of [
    ['DESIGN_NOT_FROZEN: reviewed design/source changed', 'DESIGN_NOT_FROZEN'],
    ['Revision repeated without changed evidence; inspect and report before retrying', 'REVISION_REPEATED'],
    ['Revision must return to requirements-fix', 'REVISION_TARGET'],
    ['Resolve the previous stage before selecting another: requirements-fix returned waiting/REVIEW_REQUIRED', 'PREVIOUS_UNRESOLVED'],
    ['Previous stage has no usable result: requirements-fix is failed without a recorded result', 'PREVIOUS_RESULT_MISSING'],
    ['Dependency incomplete: requirements-fix', 'DEPENDENCY_INCOMPLETE'],
    ['User revision cannot start while another stage is running', 'USER_REVISION_REFUSED'],
    ['User revision requires a completed stage or one waiting on its question', 'USER_REVISION_REFUSED'],
    ['Native stage must be bound to the actual subagent ID', 'NOT_BOUND'],
    ['The active independent review belongs to a different stage execution', 'REVIEW_EXECUTION_MISMATCH'],
    ['Native subagent binding mismatch', 'BIND_MISMATCH'],
    ['Stage already running; check the native subagent before retrying', 'STAGE_RUNNING'],
    ['aggregate-design cannot start before domain-model: the flow runs a in order, and domain-model is failed/EXECUTION_ERROR, not completed/OK. Complete domain-model next.', 'STAGE_ORDER'],
    ['Running stage cannot be verified stopped: the orchestrator Codex session is still open; close it first', 'RESTART_REFUSED'],
    ['PERMISSION_REQUIRED: the Harness subagent hook in /x/hooks.json is not trusted; open Codex, run /hooks and trust "Recording Harness subagent" for SubagentStart and SubagentStop. Stages do not start without it.', 'HOOK_NOT_TRUSTED'],
    ['Command failed: git commit -m x', 'COMMIT_BLOCKED'],
    ['Result rejected: Questions require a waiting decision or review', 'RESULT_REJECTED'],
    ['Skill instruction is missing: requirements-fix', 'INSTALL_OR_BINDING'],
    ['to-ticket requires completed/OK tactical design stage domain-model', 'STAGE_ORDER'],
    ['tracker-publish has been removed: the runner publishes after the user approves the completed to-ticket (ADR-016 D3c)', 'STAGE_RETIRED'],
    ['Publication approval answer was not recorded: no user message after the reviewed plan set contains it', 'PRECONDITION'],
    ['tactical-code needs --plan <ticket-id>: the orchestrator assigns the next ready ticket (ready_tickets in harness-context.mjs)', 'PLAN_ARGUMENT'],
    ['tactical-code post-write cannot start before its prerequisite ticket auth is completed; ready tickets: auth', 'TICKET_ORDER'],
    ['Ticket auth is already completed; ready tickets: none', 'TICKET_ORDER'],
  ]) {
    const body = explain(message);
    assert.equal(body.code, code, message);
    assert.equal(body.error, message);
    assertActionable(body);
    if (code === 'DESIGN_NOT_FROZEN') { assert.match(body.next[0], /launch --stage-id interface --feedback/); assert.doesNotMatch(JSON.stringify(body), /tactical-data/); }
  }
  assert.ok(explain('Revision repeated without changed evidence; inspect and report before retrying').user_decision, 'a repeated revision is the user\'s decision');
  assert.ok(explain('PERMISSION_REQUIRED: the Harness subagent hook in /x is missing; run setup with the codex provider').user_decision);
  assert.match(explain('Previous stage has no usable result: requirements-fix is failed without a recorded result', { stageId: 'to-ticket' }).next.join('\n'), /launch --stage-id requirements-fix --feedback/);
  assert.match(explain('Something nobody planned for').next.join('\n'), /Do not read Harness source/);
  assert.deepEqual(extractVerbose(['--stage-id', 'x', '--verbose']), { args: ['--stage-id', 'x'], verbose: true });
  assert.deepEqual(extractVerbose(['--verbose', 'true', '--stage-id', 'x']), { args: ['--stage-id', 'x'], verbose: true });
  assert.deepEqual(extractVerbose(['--stage-id', 'x']), { args: ['--stage-id', 'x'], verbose: false });
});

test('finish preserves harness-result stdout, stderr, exit status and signal when recording fails', async (t) => {
  const { workspace, beginStage, submitStage, finishStage, specPath } = await consumerWorkflow(t, REQUEST);
  const begun = await beginStage('discover');
  await submitStage(begun, SKIPPED(specPath('stakeholder-analysis.md')));

  await writeFile(join(workspace, '.harness/scripts/harness-result.mjs'), "process.stdout.write('fixture stdout\\n'); process.exitCode = 23;\n");
  const result = await finishStage(begun);
  assert.notEqual(result.status, 0);
  const body = JSON.parse(result.stderr);
  assert.equal(body.code, 'RESULT_REJECTED');
  assert.match(body.why, /status 23/);
  assert.equal(body.result_command.exit_code, 23);
  assert.equal(body.result_command.signal, null);
  assert.equal(body.result_command.spawn_error, null);

  const stdoutPath = join(workspace, '.io', body.result_command.stdout_path);
  const stderrPath = join(workspace, '.io', body.result_command.stderr_path);
  const metadataPath = join(workspace, '.io', body.result_command.process_path);
  assert.equal(await readFile(stdoutPath, 'utf8'), 'fixture stdout\n');
  assert.equal(await readFile(stderrPath, 'utf8'), '');
  const metadata = JSON.parse(await readFile(metadataPath, 'utf8'));
  assert.ok(Number.isInteger(metadata.pid) && metadata.pid > 0);
  assert.equal(metadata.exit_code, 23);
  assert.equal(metadata.signal, null);
  assert.deepEqual(metadata.command.slice(1, 2), [join(workspace, '.harness/scripts/harness-result.mjs')]);
});

test('launch preserves prepare spawn failures and signals, then recovers an exact input when prepare exits with empty stdout', async (t) => {
  const { workspace, tree, treeGit } = await consumerWorkflow(t, REQUEST);
  const io = join(workspace, '.io');
  const stage = 'discover';
  const args = ['launch', '--stage-id', stage];
  const preparePath = join(workspace, '.harness/scripts', PREPARE);
  const originalPrepare = await readFile(preparePath, 'utf8');
  const wrapper = join(io, 'missing-executable.cjs');
  const missingExecutable = join(io, 'nonexistent-node');
  await writeFile(wrapper, `Object.defineProperty(process, 'execPath', { value: ${JSON.stringify(missingExecutable)} });\n`);
  const failedSpawn = refusal(spawnSync(process.execPath, ['--require', wrapper, join(workspace, '.harness/scripts', NATIVE), ...args], { cwd: workspace, encoding: 'utf8' }), 'LAUNCH_CHILD_FAILED');
  assert.equal(failedSpawn.launch_command.exit_code, null);
  assert.equal(failedSpawn.launch_command.signal, null);
  assert.equal(failedSpawn.launch_command.spawn_error.code, 'ENOENT');
  assert.equal(failedSpawn.prepared_execution_id, undefined);
  const spawnEvidence = JSON.parse(await readFile(join(io, failedSpawn.launch_command.process_path), 'utf8'));
  assert.deepEqual(spawnEvidence, failedSpawn.launch_command);

  await writeFile(preparePath, "process.kill(process.pid, 'SIGTERM');\n");
  const signalled = refusal(exec(workspace, NATIVE, args), 'LAUNCH_CHILD_FAILED');
  assert.equal(signalled.launch_command.signal, 'SIGTERM');
  assert.equal(signalled.launch_command.exit_code, null);
  assert.equal(signalled.launch_command.spawn_error, null);
  assert.equal(signalled.prepared_execution_id, undefined);

  await writeFile(preparePath, originalPrepare.replace(/  process\.stdout\.write\(`\$\{JSON\.stringify\(verbose \? prepared : compactPrepared\(prepared\)\)\}.*\);/, "  process.stderr.write('prepare fixture diagnostic\\n');"));
  const noOutput = refusal(exec(workspace, NATIVE, args), 'LAUNCH_RESULT_MISSING');
  assert.equal(noOutput.launch_command.exit_code, 0);
  assert.equal(noOutput.launch_command.stdout_bytes, 0);
  assert.equal(await readFile(join(io, noOutput.launch_command.stdout_path), 'utf8'), '');
  assert.equal(await readFile(join(io, noOutput.launch_command.stderr_path), 'utf8'), 'prepare fixture diagnostic\n');
  assert.match(noOutput.prepared_execution_id, /^discover-/);
  assert.deepEqual(await readdir(join(io, tree.plan_set_id, stage)), [noOutput.prepared_execution_id]);
  const statePath = join(io, 'runtime/orchestrator/state.json');
  assert.equal(JSON.parse(await readFile(statePath, 'utf8')).stages[stage], undefined);
  assert.deepEqual(noOutput.next, [`node .harness/scripts/${NATIVE} start --execution-id ${noOutput.prepared_execution_id}`]);
  ok(runPrinted(workspace, noOutput.next[0]));
  assert.equal(JSON.parse(await readFile(statePath, 'utf8')).stages[stage].execution_id, noOutput.prepared_execution_id);
  assert.equal(treeGit('status', '--short', '-uall'), '');
});

test('launch diagnoses malformed start output without restarting an existing claim and retains bounded child evidence', async (t) => {
  const { workspace } = await consumerWorkflow(t, REQUEST);
  const io = join(workspace, '.io');
  const nativePath = join(workspace, '.harness/scripts', NATIVE);
  const originalNative = await readFile(nativePath, 'utf8');
  await writeFile(nativePath, originalNative.replace("process.stdout.write(`${JSON.stringify(verbose ? started : compactStarted(started, { executionId: id }))}\\n`);", "process.stdout.write('x'.repeat(80 * 1024) + '\\n{truncated json');"));
  const failure = refusal(exec(workspace, NATIVE, ['launch', '--stage-id', 'discover']), 'LAUNCH_RESULT_MISSING');
  assert.equal(failure.launch_command.phase, 'start');
  assert.equal(failure.launch_command.exit_code, 0);
  assert.equal(failure.launch_command.stdout_truncated, true);
  const stdout = await readFile(join(io, failure.launch_command.stdout_path));
  assert.equal(stdout.length, 64 * 1024);
  assert.match(stdout.toString(), /\{truncated json$/);
  assert.deepEqual(failure.next, [`node .harness/scripts/${NATIVE} inspect --execution-id ${failure.prepared_execution_id}`]);
  assert.equal(ok(runPrinted(workspace, failure.next[0])).execution_id, failure.prepared_execution_id);
});

test('launch preserves the child refusal when writing evidence is unsafe', async (t) => {
  const { workspace } = await consumerWorkflow(t, REQUEST);
  const outside = join(dirname(workspace), 'outside-launch-evidence');
  await mkdir(outside);
  await symlink(outside, join(workspace, '.io/runtime/launch-attempts'));
  const result = refusal(exec(workspace, NATIVE, ['launch', '--stage-id', 'requirements']), 'STAGE_ORDER');
  assert.equal(result.launch_command.exit_code, 1);
  assert.match(result.launch_command.evidence_error, /must not be a symlink/);
  assert.equal(result.launch_command.process_path, undefined);
  assert.deepEqual(await readdir(outside), []);
});

test('the orchestrator and the dispatch guide name launch, the compact output and the rule against reading Harness source', async () => {
  const skill = await readFile(join(sourceRoot, '.codex/skills/orchestrator/SKILL.md'), 'utf8');
  assert.match(skill, /node \.harness\/scripts\/harness\.mjs next/);
  assert.match(skill, /harness\.mjs reply --text/);
  assert.match(skill, /--revise-text '<사용자 답 원문>' --revise-stage <stage-id>/);
  assert.doesNotMatch(skill, /\]\(references\//);
  assert.doesNotMatch(skill, /harness-stage:|harness-native-stage\.mjs/);
  assert.match(skill, /Harness 소스·state 파일은 읽지 않는다/);
  const dispatch = await readFile(join(sourceRoot, '.codex/skills/orchestrator/references/dispatch.md'), 'utf8');
  assert.match(dispatch, /harness\.mjs next/);
  assert.doesNotMatch(dispatch, /harness-native-stage\.mjs/);
  const enforcement = await readFile(join(sourceRoot, 'docs/architecture/enforcement-rules.md'), 'utf8');
  assert.match(enforcement, /stage-cli\.mjs/);
});

test('a Claude launch names the model and effort for Agent and one command that binds and finishes; Codex keeps its own steps', () => {
  const claude = { agent_profile: 'workflow_stage', binding: { provider: 'claude-code', model: 'sonnet', reasoning_effort: 'low' } };
  assert.match(spawnInstruction(claude), /subagent_type "workflow_stage", model: "sonnet", effort: "low" and without the parent conversation, in the foreground/);
  assert.doesNotMatch(spawnInstruction({ ...claude, binding: { ...claude.binding, reasoning_effort: 'minimal' } }), /effort/, 'an effort Agent does not accept is not passed');
  const prepared = { input: { execution_id: 'e-1', skill: 'event-storming', context: {} } };
  const launched = launchResult({ prepared, started: { ...claude, execution_id: 'e-1', guide: 'g', input_path: 'i', schema_path: 's' } });
  assert.match(launched.next.spawn, /effort: "low"/);
  assert.equal(launched.next.after_agent, `${launched.next.bind} && ${launched.next.finish}`);
  const codex = launchResult({ prepared, started: { agent_profile: 'workflow_stage', binding: { provider: 'codex', model: 'm', reasoning_effort: 'low' }, execution_id: 'e-1' } });
  assert.equal(codex.next.after_agent, undefined);
  assert.match(codex.next.spawn, /fork_turns: "none"/);
});

test('a completed non-approval stage keeps a 900-character summary whole and clips a 1500-character one at 1200', () => {
  const summaryOf = (text) => stageEnvelope({ status: 'completed', code: 'OK', stage_id: 'requirements-fix', execution_id: 'e', result: { summary: text, artifacts: [] } }).summary;
  assert.ok(JSON.stringify(summaryOf('가'.repeat(900))).includes('가'.repeat(900)), 'a 900-character line arrives whole');
  const clipped = JSON.stringify(summaryOf('가'.repeat(1500)));
  assert.ok(!clipped.includes('가'.repeat(1201)) && clipped.includes('가'.repeat(1100)) && /more characters/.test(clipped));
});

test('finish carries the compact questions, so no result file is opened', () => {
  const questions = [{ question_id: 'e:1', title: '무엇을?', recommended_option_id: 'b', context: { settled_rules: ['r1', 'r2'], why_now: 'w' }, options: [{ id: 'a', label: 'A', consequence: 'ca', effect: 'ea', example: 'xa' }, { id: 'b', label: 'B', consequence: 'cb', effect: 'eb'.padEnd(300, 'b'), example: 'xb' }] }];
  const envelope = { status: 'action_required', code: 'USER_DECISION_REQUIRED', result_ref: 'runtime/executions/e/result.json', result: { summary: '질문', artifacts: [], questions } };
  const finished = compactFinished({ envelope, stageId: 'event-storming', executionId: 'e' });
  const [shown] = finished.result.questions;
  assert.deepEqual(shown.context, ['w', 'r1'], 'at most two context lines: why now and the first settled rule');
  assert.deepEqual(shown.options.map(({ id, label, recommended }) => ({ id, label, recommended })), [{ id: 'a', label: 'A', recommended: undefined }, { id: 'b', label: 'B', recommended: true }]);
  assert.ok(shown.options[1].effect.length <= 200 && shown.options[1].effect.startsWith('eb'), 'the effect is one clipped line');
  assert.equal(finished.result.questions_path, undefined);
  assert.equal(shown.options[0].consequence, undefined, 'consequence stays in the result file');
  assert.deepEqual(shown.options.map((option) => option.example), ['xa', 'xb'], 'each option shows its one-line example');
  assert.equal(shown.reason, undefined, 'no rationale, no reason');
  assert.equal(compactQuestions([{ ...questions[0], rationale: '이유 한 줄' }])[0].reason, '이유 한 줄');
  const marked = compactQuestions([{ ...questions[0], options: questions[0].options.map((option, index) => ({ ...option, scope_effect: index ? 'extends' : 'within' })) }])[0].options;
  assert.deepEqual(marked.map((option) => option.scope), [undefined, '[범위 확장]']);
  assert.match(finished.next, /harness\.mjs reply --text/);
  assert.match(compactFinished({ envelope, stageId: 'event-storming', executionId: 'e', provider: 'claude-code' }).next, /harness\.mjs reply --text/);
});

test('installed consumer: a worker that completed without a result is recorded as failed and the same stage is relaunched with the printed commands', async (t) => {
  const { workspace, tree } = await consumerWorkflow(t, REQUEST);
  const parentId = JSON.parse(await readFile(tree.worktree_ref, 'utf8')).agent_sessions.orchestrator.session_id;
  const launched0 = ok(exec(workspace, NATIVE, ['launch', '--stage-id', 'discover']));
  const launched = { ...launched0, output_path: join(workspace, '.io/runtime/executions', launched0.execution_id, 'output.json') };
  const id = launched.execution_id;
  const agent = '/root/analysis_worker';
  ok(runPrinted(workspace, launched.next.bind, agent));
  const sessions = join(process.env.CODEX_HOME, 'sessions');
  const childId = randomUUID();
  const child = childRollout({ parentId, childId, cwd: workspace, agentPath: agent });
  await writeRollout(rolloutPath(sessions, parentId), parentRollout({ parentId, cwd: workspace, childId, agentPath: agent }));
  await writeRollout(rolloutPath(sessions, childId), [...child.stoppedRows, child.completeRow(null)]);
  const receive = spawnSync(process.execPath, [join(workspace, '.harness/scripts', NATIVE), 'receive', '--execution-id', id, '--agent-id', agent], { cwd: workspace, encoding: 'utf8', input: '', env: { ...process.env, CODEX_THREAD_ID: parentId } });
  const body = refusal(receive, 'NATIVE_OUTPUT_EMPTY');
  const sh = (command) => spawnSync('sh', ['-c', command.replace('<actual reason or user instruction>', 'The previous worker ended with an empty final message')], { cwd: workspace, encoding: 'utf8' });
  assert.equal(JSON.parse(await readFile(join(workspace, '.io/runtime/orchestrator/state.json'), 'utf8')).stages.discover.status, 'failed', 'receive recorded the empty worker failed');
  const relaunch = body.next.find((step) => step.includes('launch --stage-id discover --feedback')).replace(/^.*?(node \.harness)/, '$1');
  const relaunched = ok(sh(relaunch));
  assert.equal(relaunched.status, 'launched');
  assert.notEqual(relaunched.execution_id, id);
  assert.equal(JSON.parse(await readFile(join(workspace, '.io/runtime/orchestrator/state.json'), 'utf8')).stages.discover.execution_id, relaunched.execution_id);
});

test('revision codes tell the orchestrator to show the summary and not to ask for approval', async () => {
  const { finishNext, compactContext } = await import('../.harness/src/workflow/stage-cli.mjs');
  const { resolveApproval } = await import('../.harness/src/workflow/answer-text.mjs');
  for (const [code, stageId] of [['SPEC_REVISION_REQUIRED', 'to-ticket'], ['PLAN_REVISION_REQUIRED', 'to-ticket'], ['IMPLEMENTATION_REVISION_REQUIRED', 'tactical-code']]) {
    const next = finishNext({ status: 'action_required', code, stageId, executionId: 'e1' });
    assert.match(next, /show result\.summary to the user verbatim in Korean/);
    assert.match(next, /not an approval request/);
    assert.match(next, /no reason/);
    assert.doesNotMatch(next, /Only after the user's own approval/);
  }
  const long = 'x'.repeat(2000);
  const ctx = compactContext({ current_stage: 'to-ticket', stages: { 'to-ticket': { status: 'action_required', code: 'SPEC_REVISION_REQUIRED', summary: long, result_ref: 'r/result.json' }, other: { status: 'action_required', code: 'REVIEW_REQUIRED', summary: long }, 'implement-wrapper': { status: 'action_required', code: 'PLAN_REVISION_REQUIRED' } } });
  assert.equal(ctx.stages['to-ticket'].summary.length < 1600 && ctx.stages['to-ticket'].summary.length > 1000, true);
  assert.equal(ctx.stages['to-ticket'].result_ref, 'r/result.json');
  assert.equal(ctx.stages.other.summary.length < 400, true);
  assert.match(ctx.stages['implement-wrapper'].summary_missing, /no reason/);
  const revision = { current_stage: 'to-ticket', stages: { 'to-ticket': { status: 'action_required', code: 'SPEC_REVISION_REQUIRED', result_ref: 'r/result.json' } } };
  assert.match(resolveApproval(revision, 'ㅇㅇ').error, /SPEC_REVISION_REQUIRED/);
  const done = { current_stage: 'to-ticket', stages: { 'to-ticket': { status: 'completed', code: 'OK' } } };
  assert.equal(resolveApproval(done, 'ㅇㅇ').error, undefined);
});

test('approval is refused for a current revision result on any stage, not only the current stage', async () => {
  const { resolveApproval } = await import('../.harness/src/workflow/answer-text.mjs');
  const stale = { owner_stage: 'tactical-data', blocked_stage: 'tactical-code', reason: 'contract_revalidation', marked_at: '2026-12-02T09:20:36.709Z' };
  const shape = (updated_at) => ({ current_stage: 'tactical-data', stages: { 'tactical-data': { status: 'waiting', updated_at: '2026-12-02T09:00:00Z' }, 'to-ticket': { status: 'waiting', code: 'SPEC_REVISION_REQUIRED', result_ref: 'r.json', updated_at, finished_at: updated_at, stale } } });
  const refused = resolveApproval(shape('2026-12-02T10:00:00Z'), 'ㅇㅇ');
  assert.match(refused.error, /to-ticket.*SPEC_REVISION_REQUIRED/);
  assert.equal(resolveApproval(shape('2026-11-29T10:13:16Z'), 'ㅇㅇ').error?.includes('SPEC_REVISION_REQUIRED') ?? false, false);
  const done = { current_stage: 'to-ticket', stages: { 'to-ticket': { status: 'completed', code: 'OK' } } };
  assert.equal(resolveApproval(done, 'ㅇㅇ').error, undefined);
});

test('a final E2E revision wait is superseded only by a later completed tactical-code result', async () => {
  const { resolveApproval } = await import('../.harness/src/workflow/answer-text.mjs');
  const { isSupersededRevision } = await import('../.harness/src/workflow/worktree-stages.mjs');
  const shape = (codeFinished) => ({ current_stage: 'tactical-code', stages: {
    'e2e-test': { status: 'waiting', code: 'IMPLEMENTATION_REVISION_REQUIRED', result_ref: 'r.json', finished_at: '2026-12-02T10:00:00Z' },
    'tactical-code': { status: 'completed', code: 'OK', finished_at: codeFinished } } });
  const later = shape('2026-12-02T11:00:00Z');
  assert.equal(isSupersededRevision(later.stages, 'e2e-test'), true);
  assert.equal(resolveApproval(later, 'ㅇㅇ').error?.includes('e2e-test') ?? false, false);
  const earlier = shape('2026-12-02T09:00:00Z');
  assert.equal(isSupersededRevision(earlier.stages, 'e2e-test'), false);
  assert.match(resolveApproval(earlier, 'ㅇㅇ').error, /e2e-test.*IMPLEMENTATION_REVISION_REQUIRED/);
});

test('a revision result older than its stale mark is reported stale, not as a live block', async () => {
  const { finishNext, compactContext } = await import('../.harness/src/workflow/stage-cli.mjs');
  const stale = { status: 'action_required', code: 'PLAN_REVISION_REQUIRED', summary: '계획 수정 필요', finished_at: '2026-11-29T00:00:00Z', stale: { marked_at: '2026-12-02T00:00:00Z' } };
  const current = { ...stale, finished_at: '2026-12-03T00:00:00Z' };
  const ctx = compactContext({ current_stage: 'to-ticket', stages: { 'to-ticket': stale, other: current } });
  assert.equal(ctx.stages['to-ticket'].stale_revision, true);
  assert.match(ctx.stages['to-ticket'].next, /to-ticket/);
  assert.equal(ctx.stages.other.stale_revision, undefined);
  const next = finishNext({ status: 'action_required', code: 'PLAN_REVISION_REQUIRED', stageId: 'to-ticket', executionId: 'e1', staleResult: true });
  assert.doesNotMatch(next, /show result\.summary/);
  assert.match(finishNext({ status: 'action_required', code: 'PLAN_REVISION_REQUIRED', stageId: 'to-ticket', executionId: 'e1' }), /show result\.summary/);
});

test('a completed stage that is stale only through legacy merged duties is re-run, not skipped', async () => {
  const { resumeStage } = await import('../.harness/src/workflow/stage-cli.mjs');
  const { WORKTREE_STAGE } = await import('../.harness/src/workflow/worktree-stages.mjs');
  const stage = WORKTREE_STAGE.AGGREGATE_DESIGN;
  const entry = { status: 'completed', code: 'OK' };
  const state = { stages: { [stage]: entry } };
  const { steps } = resumeStage(stage, entry, state);
  assert.doesNotMatch(steps.join('\n'), /already completed/);
  assert.match(steps[0], new RegExp(stage));
  const current = { status: 'completed', code: 'OK', merged_duties: true };
  assert.match(resumeStage(stage, current, { stages: { [stage]: current } }).steps[0], /already completed/);
});

test('receiveAgentMatches binds the assigned /root name to the bound worker thread only', async () => {
  const { receiveAgentMatches, codexTaskName } = await import('../.harness/src/workflow/stage-cli.mjs');
  const exec = 'subdomain-candidates-683be968-bebd-4d88-897c-a0de40548968';
  const thread = '01a24950-455e-7cb1-b9e8-f8d545997e7b';
  const name = `/root/${codexTaskName('subdomain-candidates', exec)}`;
  const base = { bound: thread, provider: 'codex', stageId: 'subdomain-candidates', executionId: exec };
  assert.equal(receiveAgentMatches({ ...base, given: thread, threadId: undefined }), true);
  assert.equal(receiveAgentMatches({ ...base, given: name, threadId: thread }), true);
  assert.equal(receiveAgentMatches({ ...base, given: name, threadId: 'other-thread' }), false);
  assert.equal(receiveAgentMatches({ ...base, given: name, threadId: undefined }), false);
  assert.equal(receiveAgentMatches({ ...base, given: '/root/other_12345678', threadId: thread }), false);
  assert.equal(receiveAgentMatches({ ...base, provider: 'claude', given: name, threadId: thread }), false);
});

test('installed consumer: a worker that submits cancelled is sent back to the same receive command, and only the runner cancel action cancels', async (t) => {
  const { workspace, tree } = await consumerWorkflow(t, REQUEST);
  const parentId = JSON.parse(await readFile(tree.worktree_ref, 'utf8')).agent_sessions.orchestrator.session_id;
  const launched = ok(exec(workspace, NATIVE, ['launch', '--stage-id', 'discover']));
  const id = launched.execution_id;
  const agent = '/root/analysis_worker';
  ok(runPrinted(workspace, launched.next.bind, agent));
  const schema = JSON.parse(await readFile(join(workspace, '.io/runtime/executions', id, 'return.schema.json'), 'utf8'));
  assert.ok(!schema.properties.status.enum.includes('cancelled') && !schema.properties.code.enum.includes('CANCELLED'), 'the worker schema omits cancelled');
  const sessions = join(process.env.CODEX_HOME, 'sessions');
  const childId = randomUUID();
  const child = childRollout({ parentId, childId, cwd: workspace, agentPath: agent });
  await writeRollout(rolloutPath(sessions, parentId), parentRollout({ parentId, cwd: workspace, childId, agentPath: agent }));
  await writeRollout(rolloutPath(sessions, childId), [...child.stoppedRows, child.completeRow('x')]);
  const text = JSON.stringify({ status: 'cancelled', code: 'CANCELLED', result: { status: 'cancelled', code: 'CANCELLED', summary: 'stopped' } });
  const receive = spawnSync(process.execPath, [join(workspace, '.harness/scripts', NATIVE), 'receive', '--execution-id', id, '--agent-id', agent], { cwd: workspace, encoding: 'utf8', input: text, env: { ...process.env, CODEX_THREAD_ID: parentId } });
  const body = JSON.parse(receive.stdout);
  assert.equal(body.status, 'format_error');
  assert.match(JSON.stringify(body.errors), /only the runner cancels an execution/);
  assert.match(body.receive_command, /receive/);
  assert.equal(JSON.parse(await readFile(join(workspace, '.io/runtime/orchestrator/state.json'), 'utf8')).stages.discover.status, 'running');
  const cancelled = ok(exec(workspace, NATIVE, ['cancel', '--execution-id', id, '--reason', 'user asked']));
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(JSON.parse(await readFile(join(workspace, '.io/runtime/orchestrator/state.json'), 'utf8')).stages.discover.status, 'cancelled');
});

for (const [label, extra, accepted] of [
  ['no spawn_agent call', [], false],
  ['a failed spawn_agent call', [['c1', 'collab spawn failed: agent thread limit reached']], true],
  ['only successful spawn_agent calls', [['c1', JSON.stringify({ agent_id: 'x', nickname: 'y' })], ['c2', JSON.stringify({ task_name: '/root/worker/review' })]], false],
  ['an unreadable worker transcript', null, true],
]) {
  test(`installed consumer: MODEL_BINDING_UNAVAILABLE is ${accepted ? 'accepted' : 'sent back'} with ${label}`, async (t) => {
    const { workspace, tree } = await consumerWorkflow(t, REQUEST);
    const parentId = JSON.parse(await readFile(tree.worktree_ref, 'utf8')).agent_sessions.orchestrator.session_id;
    const launched = ok(exec(workspace, NATIVE, ['launch', '--stage-id', 'discover']));
    const id = launched.execution_id;
    const agent = '/root/analysis_worker';
    ok(runPrinted(workspace, launched.next.bind, agent));
    const sessions = join(process.env.CODEX_HOME, 'sessions');
    const childId = randomUUID();
    const child = childRollout({ parentId, childId, cwd: workspace, agentPath: agent });
    await writeRollout(rolloutPath(sessions, parentId), parentRollout({ parentId, cwd: workspace, childId, agentPath: agent }));
    if (extra) {
      const rows = extra.flatMap(([call_id, output]) => [{ type: 'response_item', payload: { type: 'function_call', name: 'spawn_agent', call_id, arguments: '{}' } }, { type: 'response_item', payload: { type: 'function_call_output', call_id, output } }]);
      await writeRollout(rolloutPath(sessions, childId), [...child.stoppedRows.slice(0, 1), ...rows, ...child.stoppedRows.slice(1), child.completeRow('x')]);
    }
    const text = JSON.stringify({ status: 'blocked', code: 'MODEL_BINDING_UNAVAILABLE', result: { status: 'blocked', code: 'MODEL_BINDING_UNAVAILABLE', summary: 'required binding unavailable' } });
    const receive = spawnSync(process.execPath, [join(workspace, '.harness/scripts', NATIVE), 'receive', '--execution-id', id, '--agent-id', agent], { cwd: workspace, encoding: 'utf8', input: text, env: { ...process.env, CODEX_THREAD_ID: parentId } });
    if (accepted) assert.doesNotMatch(receive.stdout, /No spawn_agent call failed/);
    else {
      const body = JSON.parse(receive.stdout);
      assert.equal(body.status, 'format_error');
      assert.match(JSON.stringify(body.errors), /No spawn_agent call failed/);
      assert.equal(JSON.parse(await readFile(join(workspace, '.io/runtime/orchestrator/state.json'), 'utf8')).stages.discover.status, 'running');
    }
  });
}

test('a final E2E USER_DECISION_REQUIRED wait is superseded by a later completed tactical-code and no longer blocks an approval', async () => {
  const { resolveApproval, waitingQuestions } = await import('../.harness/src/workflow/answer-text.mjs');
  const { isSupersededRevision } = await import('../.harness/src/workflow/worktree-stages.mjs');
  const shape = (codeFinished) => ({ current_stage: 'tactical-code', stages: {
    'e2e-test': { status: 'action_required', code: 'USER_DECISION_REQUIRED', result_ref: 'r.json', finished_at: '2026-12-02T10:00:00Z' },
    'tactical-code': { status: 'completed', code: 'OK', finished_at: codeFinished } } });
  assert.equal(isSupersededRevision(shape('2026-12-02T11:00:00Z').stages, 'e2e-test'), true);
  assert.equal(isSupersededRevision(shape('2026-12-02T09:00:00Z').stages, 'e2e-test'), false);
  assert.equal(waitingQuestions('/nonexistent', shape('2026-12-02T11:00:00Z'), 'e2e-test'), null);
  assert.equal(resolveApproval(shape('2026-12-02T11:00:00Z'), 'ㅇㅇ').error?.includes('e2e-test') ?? false, false);
});
