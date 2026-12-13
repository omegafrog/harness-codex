import './support/trusted-codex-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, readdir, realpath, rm, unlink, utimes, writeFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { updateProject } from '../.harness/src/installer/update.mjs';
import { runDoctor } from '../.harness/src/doctor/doctor.mjs';
import { TAKEOVER_FEEDBACK, explainError, foreignRunningStage } from '../.harness/src/workflow/stage-cli.mjs';
import { PRE_SPEC_STAGES } from '../.harness/src/workflow/worktree-stages.mjs';
import { consumerWorkflow, sourceRoot, stakeholderAnalysisDocument } from './support/consumer-workflow.mjs';
import { withDecisionContext, withScopeEffect } from './support/decision-question.mjs';

const REQUEST = '게시글 삭제 기능을 추가해줘';
const STAGE = 'discover';
const NATIVE = 'harness-native-stage.mjs';
const PREPARE = 'harness-prepare-input.mjs';
const MODULE = '.harness/src/workflow/stage-takeover.mjs';
const question = withScopeEffect(withDecisionContext({ question_id: 'q-1', title: '삭제한 글을 복구할 수 있나요?', options: [{ id: 'no', label: '복구할 수 없다', consequence: '삭제는 되돌릴 수 없다', evidence: [] }, { id: 'yes', label: '복구할 수 있다', consequence: '삭제 상태를 보관한다', evidence: [] }], recommended_option_id: 'no', rationale: '요구사항이 그렇게 말한다', decision_kind: null }));
const SKIPPED = (analysis) => ({ files: { [analysis]: '# Stakeholder 분석\n\n- 판정: 생략\n- 근거: 기존 승인 Spec의 업무 하나 안의 변경\n' }, artifacts: [{ path: analysis, kind: 'stakeholder_analysis' }], summary: '생략 판정' });

// A printed `node .harness/scripts/<script> ...` command, run the way the orchestrator runs it.
const printed = (workspace, command, sessionId) => {
  const parts = command.split(' ');
  assert.equal(parts[0], 'node', command);
  return spawnSync(process.execPath, parts.slice(1), { cwd: workspace, encoding: 'utf8', env: { ...process.env, CODEX_THREAD_ID: sessionId } });
};

// A consumer whose orchestrator Codex conversation (`old`) started a native stage and died, as a Codex process that was
// killed leaves it: the stage is `running`, its agent was bound, and the agent transcript ends without a terminal event.
async function interruptedWorkflow(t, { stage = STAGE, before = null, bind = true, asked = false } = {}) {
  const flow = await consumerWorkflow(t, REQUEST);
  if (before) await before(flow);
  const { workspace, treeGit } = flow;
  const session = join(workspace, '.io');
  const stateFile = join(session, 'runtime/orchestrator/state.json');
  const readState = async () => JSON.parse(await readFile(stateFile, 'utf8'));
  const old = (await readState()).orchestrator_session_id;
  const fresh = randomUUID();
  const workspaceReal = await realpath(workspace);
  const run = (script, args, sessionId = fresh) => spawnSync(process.execPath, [join(workspace, '.harness/scripts', script), ...args], { cwd: workspace, encoding: 'utf8', env: { ...process.env, CODEX_THREAD_ID: sessionId } });
  const ok = (result) => { assert.equal(result.status, 0, result.stderr || result.stdout); return JSON.parse(result.stdout); };
  const refusal = (result, code = 'TAKEOVER_REFUSED') => {
    assert.notEqual(result.status, 0, 'the command refuses');
    const body = JSON.parse(result.stderr);
    assert.equal(body.code, code, result.stderr);
    assert.equal(typeof body.why, 'string');
    assert.ok((Array.isArray(body.next) && body.next.length) || body.user_decision, 'a next step or a user decision');
    return body;
  };
  const analysis = flow.specPath('stakeholder-analysis.md');

  // The last design stage starts only with the user's approval of its predecessor.
  const approval = [];  // design approval now covers only to-ticket (DESIGN_APPROVAL_PAIRS)
  const withOutput = (value) => ({ ...value, output_path: join(session, 'runtime/executions', value.execution_id, 'output.json') });
  let launched = withOutput(ok(run(NATIVE, ['launch', '--stage-id', stage, ...approval], old)));
  let answers;
  if (asked) {
    ok(printed(workspace, launched.next.bind.replace('<agent_id>', 'analysis-agent-1'), old));
    await flow.submitStage({ stage, started: launched }, { status: 'action_required', code: 'USER_DECISION_REQUIRED', summary: '질문', questions: [question], files: { [analysis]: stakeholderAnalysisDocument(REQUEST) } });
    assert.equal(ok(printed(workspace, launched.next.finish, old)).code, 'USER_DECISION_REQUIRED');
    // The runner checked the waiting document. This fixture is about the takeover of the resumed run, which requires a clean
    // project tree, so the uncommitted question-time document is removed here.
    await rm(join(workspace, analysis));
    launched = withOutput(ok(run(NATIVE, ['launch', '--stage-id', stage, '--answer', 'no'], old)));
    answers = await readFile(join(session, 'runtime/executions', launched.execution_id, 'answers.json'), 'utf8');
  }
  const agent = 'analysis-agent-2';
  if (bind) ok(printed(workspace, launched.next.bind.replace('<agent_id>', agent), old));
  const entry = (await readState()).stages[stage];
  assert.equal(entry.status, 'running');

  // The Codex transcripts: the old conversation spawned the agent, then both were killed with no terminal event.
  const sessions = join(process.env.CODEX_HOME, 'sessions');
  await mkdir(sessions, { recursive: true });
  const thread = randomUUID();
  const parentFile = join(sessions, `rollout-2026-11-17T00-00-00-${old}.jsonl`);
  const agentFile = join(sessions, `rollout-2026-11-17T00-00-01-${thread}.jsonl`);
  t.after(async () => { for (const file of [parentFile, agentFile]) await rm(file, { force: true }); });
  const line = (event) => JSON.stringify(event);
  // Real transcripts open with a session_meta line of tens of kilobytes and run to megabytes; the proofs must read both.
  const padding = 'x'.repeat(200_000);
  const filler = Array.from({ length: 3000 }, (_, index) => ({ type: 'response_item', payload: { type: 'message', text: `turn ${index}` } }));
  const parentEvents = (...extra) => [{ type: 'session_meta', payload: { id: old, cwd: workspaceReal, base_instructions: padding } }, ...filler, ...(bind ? [{ timestamp: new Date(Date.parse(entry.started_at) + 1000).toISOString(), type: 'event_msg', payload: { type: 'item_completed', item: { type: 'SubAgentActivity', kind: 'started', agent_path: `/root/${agent}`, agent_thread_id: thread } } }] : []), ...extra];
  const agentEvents = (...events) => [{ type: 'session_meta', payload: { id: thread, cwd: workspaceReal, base_instructions: padding, parent_thread_id: old, source: { subagent: { thread_spawn: { parent_thread_id: old, depth: 1, agent_path: `/root/${agent}` } } } } }, { type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn-1' } }, ...events];
  const writeParent = (...extra) => writeFile(parentFile, `${parentEvents(...extra).map(line).join('\n')}\n`);
  const writeAgent = (...events) => writeFile(agentFile, `${agentEvents(...events).map(line).join('\n')}\n`);
  const hold = async (path) => {
    const holder = spawn(process.execPath, ['-e', 'require("node:fs").openSync(process.argv[1], "r"); process.stdout.write("held\\n"); setInterval(() => {}, 1000);', path], { stdio: ['ignore', 'pipe', 'inherit'] });
    const exited = new Promise((resolve) => holder.once('exit', resolve));
    t.after(() => holder.kill());
    await new Promise((resolve) => holder.stdout.once('data', resolve));
    return async () => { holder.kill(); await exited; };
  };
  // Nothing about the run may change when a takeover is refused.
  const untouched = async (before) => {
    const state = await readState();
    assert.equal(state.stages[stage].status, 'running');
    assert.equal(state.stages[stage].execution_id, before.execution_id);
    assert.equal(state.orchestrator_session_id, old);
    assert.equal(existsSync(join(session, 'runtime/restarts')) ? (await readdir(join(session, 'runtime/restarts'))).filter((name) => name.startsWith('takeover-')).length : 0, 0, 'a refusal archives nothing');
  };
  return { ...flow, session, stateFile, readState, old, fresh, run, ok, refusal, launched, entry, answers, analysis, writeParent, writeAgent, hold, untouched, agent, thread, parentFile, agentFile, workspaceReal, treeGit };
}

test('a rejected completed result can be taken over with its gate feedback', async (t) => {
  const f = await interruptedWorkflow(t, { asked: true });
  const { run, ok, launched, writeParent, writeAgent } = f;
  await writeParent();
  await writeAgent({ type: 'event_msg', payload: { type: 'task_complete', turn_id: 'turn-1', last_agent_message: '{}' } });
  const draft = join(f.session, 'runtime/executions', launched.execution_id, 'document-drafts/workspace');
  await mkdir(draft, { recursive: true });
  await writeFile(join(draft, 'requirements.md'), 'saved draft');
  await writeFile(launched.output_path, '{}');
  const feedback = join(launched.output_path, '..', 'feedback.json');
  await writeFile(feedback, JSON.stringify({ gate_rejections: [{ gate: 'requirements', errors: [{ message: 'review again' }] }] }));
  const taken = ok(run(NATIVE, ['launch', '--stage-id', STAGE, '--take-over', 'true']));
  assert.equal(taken.status, 'launched');
  assert.match(taken.taken_over.verified, /rejected by the completion gate/);
  assert.match(await readFile(taken.feedback_path, 'utf8'), /feedback\.json/);
  assert.match(await readFile(taken.feedback_path, 'utf8'), /saved document draft/);
  assert.equal(await readFile(join(draft, 'requirements.md'), 'utf8'), 'saved draft', 'takeover leaves the prior draft untouched');
});

test('installed consumer: a new conversation takes over a stage its closed predecessor left running, only when that run provably ended', async (t) => {
  const f = await interruptedWorkflow(t, { asked: true });
  const { workspace, treeGit, session, readState, old, fresh, run, ok, refusal, launched, entry, answers, writeParent, writeAgent, hold, untouched, thread, parentFile, agentFile } = f;
  const takeover = ['launch', '--stage-id', STAGE, '--take-over', 'true'];
  const head = treeGit('rev-parse', 'HEAD').trim();
  const command = `node .harness/scripts/${NATIVE} launch --stage-id ${STAGE} --take-over true`;
  // The new conversation is directed through the orchestrator runner wherever it looks first.
  const context = ok(run('harness-context.mjs', []));
  assert.equal(context.current_stage, STAGE);
  assert.ok(context.next.includes(old));
  assert.match(context.next, /harness\.mjs next/);
  assert.equal(ok(run('harness-context.mjs', [], old)).next, undefined, 'the conversation that started the stage waits for it instead');
  const stale = refusal(run(NATIVE, ['launch', '--stage-id', STAGE]), 'STAGE_RUNNING');
  assert.match(stale.next[0], /harness\.mjs next/, 'launch names the orchestrator runner first');
  assert.ok(!stale.next.some((step) => /\bfail --execution-id/.test(step)), 'it is not told to record a failure it cannot observe');
  const inspectId = ['inspect', '--execution-id', launched.execution_id];
  await writeParent();
  await writeAgent();
  const inspected = ok(run(NATIVE, inspectId));
  assert.equal(inspected.session, 'other');
  assert.equal(inspected.thread_id, thread);
  assert.equal(inspected.native_outcome, 'running', 'a killed agent leaves no terminal event');
  assert.match(inspected.next, /harness\.mjs next/);
  const own = ok(run(NATIVE, inspectId, old));
  assert.equal(own.session, 'this');
  assert.equal(own.next, undefined);

  // Refusals: each names its reason and leaves the run, the state and the project exactly as they were.
  await rm(parentFile);
  assert.match(refusal(run(NATIVE, takeover)).why, /orchestrator transcript was not found/);
  await untouched(entry);
  await writeParent();
  await writeAgent();
  const releaseParent = await hold(parentFile);
  const openParent = refusal(run(NATIVE, takeover));
  assert.match(openParent.why, /orchestrator Codex session is still open/);
  assert.ok(openParent.next[0].includes(command), 'close the old conversation, then repeat the same command');
  await untouched(entry);
  await releaseParent();
  const releaseAgent = await hold(agentFile);
  assert.match(refusal(run(NATIVE, takeover)).why, /native agent transcript is still open/);
  await untouched(entry);
  await releaseAgent();
  const own0 = refusal(run(NATIVE, takeover, old));
  assert.match(own0.why, /this conversation started the stage|still open/, 'the conversation that started it is refused until its worker end is confirmed');
  assert.match(own0.next[0], /Wait for the Codex conversation that started the stage/);
  await untouched(entry);
  const unset = spawnSync(process.execPath, [join(workspace, '.harness/scripts', NATIVE), ...takeover], { cwd: workspace, encoding: 'utf8', env: { ...process.env, CODEX_THREAD_ID: '' } });
  assert.match(refusal(unset).why, /CODEX_THREAD_ID is not set/);
  const codexOnly = spawnSync(process.execPath, [join(workspace, '.harness/scripts', NATIVE), ...takeover], { cwd: workspace, encoding: 'utf8', env: { ...process.env, HARNESS_PROVIDER_ID: 'codex', CODEX_THREAD_ID: '' } });
  assert.match(refusal(codexOnly).why, /id of the current Codex conversation \(CODEX_THREAD_ID\)/);
  assert.match(refusal(run(NATIVE, [...takeover, '--answer', 'no'])).error, /must be requested alone/);
  assert.match(refusal(run(NATIVE, ['launch', '--stage-id', STAGE, '--take-over', 'yes'])).error, /must be requested alone/);
  await writeFile(join(workspace, 'app.txt'), 'application change in progress\n');
  const dirty = refusal(run(NATIVE, takeover));
  assert.match(dirty.why, /uncommitted changes/);
  assert.match(dirty.why, /app\.txt/);
  assert.match(dirty.user_decision, /commit or stash/);
  assert.equal(await readFile(join(workspace, 'app.txt'), 'utf8'), 'application change in progress\n', 'the project change is untouched');
  await untouched(entry);
  await writeFile(join(workspace, 'app.txt'), 'baseline\n');
  // An agent that finished and wrote its output is recorded with finish, not taken over.
  await writeAgent({ type: 'event_msg', payload: { type: 'task_complete', turn_id: 'turn-1', last_agent_message: '{}' } });
  await writeFile(launched.output_path, '{}');
  const finished = refusal(run(NATIVE, takeover));
  assert.match(finished.why, /already completed and wrote its output/);
  assert.equal(finished.next[0], `node .harness/scripts/${NATIVE} finish --execution-id ${launched.execution_id}`);
  assert.equal(ok(run(NATIVE, inspectId)).next, `Its agent completed and wrote its output; record it: ${finished.next[0]}`);
  await untouched(entry);
  await rm(launched.output_path);
  await writeAgent();
  assert.equal(treeGit('rev-parse', 'HEAD').trim(), head);
  assert.equal(treeGit('status', '--porcelain', '--untracked-files=all').trim(), '', 'refusals leave the tree clean');
  const foreignBinding = JSON.stringify({ provider: 'claude-code', model: 'sonnet', reasoning_effort: 'medium' });
  assert.match(refusal(run(NATIVE, [...takeover, '--stage-binding', foreignBinding]), 'INSTALL_OR_BINDING').error, /requested stage binding/);
  await untouched(entry);

  // The takeover: the run is recorded as interrupted, this conversation owns the workflow, and the stage runs again.
  const taken = ok(run(NATIVE, takeover));
  assert.equal(taken.status, 'launched');
  assert.equal(taken.stage_id, STAGE);
  assert.notEqual(taken.execution_id, launched.execution_id, 'a fresh execution');
  assert.equal(taken.taken_over.previous_execution_id, launched.execution_id);
  assert.equal(taken.taken_over.previous_session_id, old);
  assert.match(taken.taken_over.verified, /no process holds the orchestrator or agent transcript/);
  assert.equal(taken.taken_over.backup, undefined, 'the archive path is for --verbose');
  assert.match(taken.next.bind, new RegExp(`bind --execution-id ${taken.execution_id} --agent-id <agent_id>$`));
  const state = await readState();
  const running = state.stages[STAGE];
  assert.equal(state.orchestrator_session_id, fresh, 'the workflow follows this conversation');
  assert.equal(state.orchestrator_provider, 'codex');
  assert.equal(running.status, 'running');
  assert.equal(running.execution_id, taken.execution_id);
  assert.equal(running.taken_over, undefined, 'the marker belongs to the interrupted attempt');
  const interrupted = running.attempts.find((attempt) => attempt.execution_id === launched.execution_id);
  assert.equal(interrupted.status, 'failed');
  assert.equal(interrupted.code, 'EXECUTION_ERROR');
  assert.equal(interrupted.native_finished, true);
  assert.equal(interrupted.result_ref, null);
  assert.match(interrupted.reason, /Interrupted: the conversation that started this stage ended/);
  assert.equal(interrupted.taken_over.session_id, fresh);
  assert.equal(interrupted.taken_over.from_session_id, old);
  assert.equal(JSON.parse(await readFile(join(session, 'worktree.json'), 'utf8')).agent_sessions.orchestrator.session_id, fresh);
  // The earlier answers and the interrupted run's input travel with the new execution.
  const executions = join(session, 'runtime/executions', taken.execution_id);
  assert.equal(await readFile(join(executions, 'answers.json'), 'utf8'), answers, 'the answers already given are kept');
  assert.match(JSON.parse(await readFile(join(executions, 'feedback.json'), 'utf8')).feedback, new RegExp(`^${TAKEOVER_FEEDBACK.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
  // A Codex launch leaves the input path to assignment.md (6a68fe10); resolve it the way the product does.
  const { executionInputAbsolutePath } = await import('../.harness/src/workflow/execution-input.mjs');
  const input = JSON.parse(await readFile(await executionInputAbsolutePath(workspace, taken.execution_id), 'utf8'));
  assert.equal(input.context.orchestrator_session_id, fresh);
  assert.ok(input.input_refs.some((reference) => reference.kind === 'previous_execution_input'));
  // The archive keeps the state as the dead conversation left it.
  const [archive] = (await readdir(join(session, 'runtime/restarts'))).filter((name) => name.startsWith('takeover-'));
  const backup = join(session, 'runtime/restarts', archive);
  const before = JSON.parse(await readFile(join(backup, 'state.json'), 'utf8'));
  assert.equal(before.orchestrator_session_id, old);
  assert.equal(before.stages[STAGE].status, 'running');
  assert.equal(before.stages[STAGE].execution_id, launched.execution_id);
  const record = JSON.parse(await readFile(join(backup, 'takeover.json'), 'utf8'));
  assert.deepEqual([record.stage, record.execution_id, record.from_session_id, record.session_id, record.head], [STAGE, launched.execution_id, old, fresh, head]);
  assert.equal(JSON.parse(await readFile(join(session, 'runtime/orchestrator/progress.json'), 'utf8')).orchestrator_session_id, fresh, 'the progress view follows');
  // A second takeover while the new run is live is not a takeover: this conversation owns it.
  // The live conversation's own transcript exists; its worker is not bound yet, so it is still refused, as its own stage.
  const freshFile = join(process.env.CODEX_HOME, 'sessions', `rollout-2026-11-17T00-00-02-${fresh}.jsonl`);
  t.after(() => rm(freshFile, { force: true }));
  await writeFile(freshFile, `${[{ type: 'session_meta', payload: { id: fresh, cwd: await realpath(workspace), base_instructions: "x" } }, { type: "turn_context", timestamp: new Date().toISOString(), payload: { cwd: await realpath(workspace) } }].map((event) => JSON.stringify(event)).join('\n')}\n`);
  assert.match(refusal(run(NATIVE, takeover)).why, /started the stage/);

  // The new run completes as any other run.
  ok(printed(workspace, taken.next.bind.replace('<agent_id>', 'analysis-agent-3'), fresh));
  await f.submitStage({ stage: STAGE, started: taken }, SKIPPED(f.analysis));
  const done = ok(printed(workspace, taken.next.finish, fresh));
  assert.equal(done.status, 'completed');
  assert.equal(done.code, 'OK');
  assert.deepEqual(treeGit('show', '--name-only', '--format=', 'HEAD').trim().split('\n'), [f.analysis], 'the runner commits the stage document only');
  assert.equal((await readState()).stages[STAGE].status, 'completed');

  // Git: Harness-owned files stay out, the project's own change stays visible and untouched.
  await writeFile(join(workspace, 'app.txt'), 'application change in progress\n');
  const status = treeGit('status', '--short', '--untracked-files=all');
  assert.match(status, /^ M app\.txt$/m);
  assert.doesNotMatch(status, /\.io\/|\.harness\/|\.codex\/|\.claude\/|\.agents\//);
  for (const path of [MODULE, relative(workspace, join(backup, 'state.json')), '.io/runtime/orchestrator/state.json']) assert.match(treeGit('check-ignore', '-v', path), /exclude/, path);
  assert.equal(await readFile(join(workspace, 'app.txt'), 'utf8'), 'application change in progress\n');
});

test('takeover accepts a later worktree turn when session metadata cwd is the source checkout', async (t) => {
  const f = await interruptedWorkflow(t);
  const source = await realpath(sourceRoot);
  const claim = Date.parse(f.entry.started_at);
  const event = (value) => JSON.stringify(value);
  const meta = { type: 'session_meta', payload: { id: f.old, cwd: source } };
  const started = { timestamp: new Date(claim + 1000).toISOString(), type: 'event_msg', payload: { type: 'item_completed', item: { type: 'SubAgentActivity', kind: 'started', agent_path: `/root/${f.agent}`, agent_thread_id: f.thread } } };
  const turnContext = (at) => ({ timestamp: new Date(at).toISOString(), type: 'turn_context', payload: { cwd: f.workspaceReal } });
  await writeFile(f.parentFile, [meta, turnContext(claim + 1000), started].map(event).join('\n') + '\n');
  assert.match(f.refusal(f.run(NATIVE, ['launch', '--stage-id', STAGE, '--take-over', 'true'])).why, /does not belong to this worktree/);
  await writeFile(f.parentFile, [meta, turnContext(claim - 1000), started].map(event).join('\n') + '\n');
  await f.writeAgent();
  const result = f.ok(f.run(NATIVE, ['launch', '--stage-id', STAGE, '--take-over', 'true']));
  assert.equal(result.status, 'launched');
  assert.match(result.taken_over.verified, /no process holds the orchestrator or agent transcript/);
});

test('takeover of a bound stage with no spawned child requires proof no subagent started after the claim', async (t) => {
  const f = await interruptedWorkflow(t);
  const claim = Date.parse(f.entry.started_at);
  const row = (value) => JSON.stringify(value);
  const meta = { type: 'session_meta', payload: { id: f.old, cwd: f.workspaceReal } };
  const turn = { timestamp: new Date(claim - 1000).toISOString(), type: 'turn_context', payload: { cwd: f.workspaceReal } };
  const startedWithoutThread = { timestamp: new Date(claim + 1000).toISOString(), type: 'event_msg', payload: { type: 'item_completed', item: { type: 'SubAgentActivity', kind: 'started', agent_path: `/root/${f.agent}`, agent_thread_id: randomUUID() } } };
  await writeFile(f.parentFile, [meta, turn, startedWithoutThread].map(row).join('\n') + '\n');
  assert.match(f.refusal(f.run(NATIVE, ['launch', '--stage-id', STAGE, '--take-over', 'true'])).why, /subagent started after the claim but its bound transcript cannot be found/);
  await writeFile(f.parentFile, [meta, turn].map(row).join('\n') + '\n');
  const result = f.ok(f.run(NATIVE, ['launch', '--stage-id', STAGE, '--take-over', 'true']));
  assert.equal(result.status, 'launched');
  assert.match(result.taken_over.verified, /no subagent started after the claim/);
});

test('installed consumer: the two steps and a repeated command are safe, and an unbound stage is taken over only when no subagent started', async (t) => {
  const f = await interruptedWorkflow(t, { bind: false });
  const { treeGit, readState, old, fresh, run, ok, refusal, launched, entry, writeParent, hold, untouched, parentFile } = f;
  const prepare = (args, sessionId = fresh) => run(PREPARE, args, sessionId);

  // Nothing proves the old conversation ended yet: its transcript is held open.
  await writeParent();
  const release = await hold(parentFile);
  assert.match(refusal(prepare(['--stage-id', STAGE, '--take-over-interrupted', 'true'])).why, /still open/);
  await untouched(entry);
  await release();
  // With no binding and no post-claim spawn event, the closed parent transcript proves no child is running.
  await writeParent();
  const savedDraft = join(f.session, 'runtime/executions', launched.execution_id, 'document-drafts/workspace');
  await mkdir(savedDraft, { recursive: true });
  await writeFile(join(savedDraft, 'requirements.md'), 'draft from interrupted run');

  // The mutation alone prints the exact next command; repeating it changes nothing and still names the same one.
  const first = ok(prepare(['--stage-id', STAGE, '--take-over-interrupted', 'true']));
  assert.equal(first.status, 'ready');
  assert.equal(first.already_taken_over, undefined);
  assert.equal(first.previous_session_id, old);
  assert.match(first.verified, /no subagent started after the claim/);
  assert.match(first.next, new RegExp(`--feedback '${TAKEOVER_FEEDBACK} Reuse the saved document drafts from the interrupted execution at \.io/runtime/executions/${launched.execution_id}/document-drafts/workspace as source material; do not overwrite them automatically.'`));
  const printedCommand = first.next.slice(first.next.indexOf(`node .harness/scripts/${NATIVE}`));
  assert.equal(spawnSync('bash', ['-n', '-c', printedCommand]).status, 0, 'the prep-only next command is valid shell syntax');
  assert.equal(await readFile(join(savedDraft, 'requirements.md'), 'utf8'), 'draft from interrupted run');
  const failed = (await readState()).stages[STAGE];
  assert.equal(failed.status, 'failed');
  assert.equal(failed.native_finished, true);
  assert.equal((await readState()).status, 'failed');
  assert.equal((await readdir(join(f.session, 'runtime/restarts'))).filter((name) => name.startsWith('takeover-')).length, 1);
  const requestedBinding = { provider: 'codex', model: 'gpt-6-luna', reasoning_effort: 'medium' };
  const bindingArgs = ['--stage-binding', JSON.stringify(requestedBinding)];
  const again = ok(prepare(['--stage-id', STAGE, '--take-over-interrupted', 'true', ...bindingArgs]));
  assert.equal(again.already_taken_over, true);
  assert.equal(again.execution_id, launched.execution_id);
  assert.equal(again.next, `${first.next} --stage-binding '${bindingArgs[1]}'`);
  assert.equal((await readdir(join(f.session, 'runtime/restarts'))).filter((name) => name.startsWith('takeover-')).length, 1, 'repeating archives nothing');
  // Another conversation cannot reuse this conversation's takeover.
  assert.equal(refusal(prepare(['--stage-id', STAGE, '--take-over-interrupted', 'true'], randomUUID())).code, 'TAKEOVER_REFUSED');
  // The failed stage reads as an interrupted one everywhere else: context, and a launch with `--take-over true` that continues.
  assert.equal(ok(run('harness-context.mjs', [])).stages[STAGE].status, 'failed');
  const relaunched = ok(run(NATIVE, ['launch', '--stage-id', STAGE, '--take-over', 'true', ...bindingArgs]));
  assert.equal(relaunched.status, 'launched');
  const { model_tier, ...binding } = relaunched.binding;
  assert.deepEqual(binding, requestedBinding);
  assert.equal(relaunched.taken_over.previous_execution_id, launched.execution_id);
  assert.equal((await readState()).stages[STAGE].execution_id, relaunched.execution_id);
  assert.equal(treeGit('status', '--porcelain', '--untracked-files=all').trim(), '');
});

test('a takeover is offered for a foreign native stage across providers, and every refusal explains itself', () => {
  const stage = { status: 'running', native_managed: true, execution_id: 'x-1' };
  const state = (overrides = {}) => ({ current_stage: STAGE, orchestrator_provider: 'codex', orchestrator_session_id: 'old-session', stages: { [STAGE]: { ...stage, ...overrides } } });
  assert.equal(foreignRunningStage(state(), { provider: 'codex', sessionId: 'new-session' }).stage, STAGE);
  assert.equal(foreignRunningStage(state(), { provider: 'codex', sessionId: 'old-session' }), null, 'the conversation that started it');
  assert.equal(foreignRunningStage(state(), { provider: 'claude-code', sessionId: 'new-session' }).stage, STAGE, 'a Claude Code caller can take over a Codex stage');
  assert.equal(foreignRunningStage(state(), { provider: 'claude-code', sessionId: null }), null, 'unknown Claude session');
  const before = process.env.HARNESS_PROVIDER_ID;
  process.env.HARNESS_PROVIDER_ID = 'claude-code';
  try { assert.equal(foreignRunningStage({ ...state(), orchestrator_provider: 'claude-code' }, { provider: 'claude-code', sessionId: 'new-session' })?.stage, STAGE, 'a known different Claude session can resume a Claude stage'); }
  finally { if (before === undefined) delete process.env.HARNESS_PROVIDER_ID; else process.env.HARNESS_PROVIDER_ID = before; }
  assert.equal(foreignRunningStage({ ...state(), orchestrator_provider: 'claude-code' }, { provider: 'codex', sessionId: 'new-session' })?.stage, STAGE, 'Codex caller can take over a foreign Claude stage');
  assert.equal(foreignRunningStage(state({ status: 'waiting' }), 'new-session'), null);
  assert.equal(foreignRunningStage(state({ native_managed: false }), 'new-session'), null);
  assert.equal(foreignRunningStage(state({ result_ref: 'r' }), 'new-session'), null);
  assert.equal(foreignRunningStage({ ...state(), current_stage: 'other' }, 'new-session'), null);
  const explain = (message, context = {}) => explainError(new Error(message), { root: join(sourceRoot, 'no-such-workspace'), stageId: STAGE, executionId: 'x-1', ...context });
  for (const message of [
    'Takeover refused: the project worktree has uncommitted changes that the interrupted stage may have left ( M app.txt)',
    'Takeover refused: its native agent already completed and wrote its output; record it with node .harness/scripts/harness-native-stage.mjs finish --execution-id x-1',
    'Takeover refused: this conversation started discover itself, so its agent is waited for here, not taken over',
    'Takeover refused: discover must be the current native stage and be running without a result (it is completed)',
    'Takeover refused: this command needs the id of the current Codex conversation (CODEX_THREAD_ID), which is not set',
    'Takeover refused: only a stage started by a supported conversation can be taken over by another conversation',
    'Takeover refused: this command needs the id of the current Claude Code session, which was not found for this worktree',
    'Takeover refused: another stage is running',
    'Taking over an interrupted stage must be requested alone',
  ]) {
    const body = explain(message);
    assert.equal(body.code, 'TAKEOVER_REFUSED', message);
    assert.ok(body.why.length > 10 && ((body.next || []).length || body.user_decision), message);
  }
  assert.equal(explain('Running stage cannot be verified stopped: the orchestrator Codex session is still open; close it first', { mode: 'takeover' }).code, 'TAKEOVER_REFUSED');
  assert.match(explain('Running stage cannot be verified stopped: x', { mode: 'takeover' }).next[0], /launch --stage-id discover --take-over true$/);
  assert.equal(explain('Running stage cannot be verified stopped: x', { mode: 'discard' }).code, 'DISCARD_REFUSED');
  assert.equal(explain('Running stage cannot be verified stopped: x').code, 'RESTART_REFUSED');
});

test('update installs the takeover module in a consumer, Doctor requires it, Git ignores it, and the guides name the command', async (t) => {
  const flow = await consumerWorkflow(t, REQUEST);
  const { primary, workspace } = flow;
  const git = (...args) => spawnSync('git', ['-C', primary, ...args], { encoding: 'utf8' }).stdout;
  const assets = [MODULE, ...['workflow-recovery', 'codex-recovery', 'codex-rollouts', 'claude-recovery'].map((name) => `.harness/src/providers/${name}.mjs`)];
  const lockPath = join(primary, '.harness/harness-lock.json');
  const lock = JSON.parse(await readFile(lockPath, 'utf8'));
  for (const path of assets) {
    assert.ok(lock.files[path], `fresh install records ${path}`);
    assert.match(git('check-ignore', '-v', path), /info\/exclude/);
    assert.equal(await readFile(join(workspace, path), 'utf8'), await readFile(join(sourceRoot, path), 'utf8'));
    await unlink(join(primary, path));
    delete lock.files[path];
  }
  await writeFile(lockPath, `${JSON.stringify(lock, null, 2)}\n`);
  const missing = (await runDoctor({ root: primary, sourceRoot })).diagnostics.filter((item) => item.code === 'execution_asset_missing');
  for (const path of assets) assert.ok(missing.some((item) => item.path === join(primary, path)), `Doctor requires ${path}`);
  await updateProject({ sourceRoot, targetRoot: primary });
  const updatedLock = JSON.parse(await readFile(lockPath, 'utf8'));
  for (const path of assets) {
    assert.equal(await readFile(join(primary, path), 'utf8'), await readFile(join(sourceRoot, path), 'utf8'), `update installs ${path}`);
    assert.ok(updatedLock.files[path], `update records ${path}`);
    assert.match(git('check-ignore', '-v', path), /info\/exclude/);
  }
  assert.equal((await runDoctor({ root: primary, sourceRoot })).diagnostics.some((item) => item.code === 'execution_asset_missing'), false);
  assert.equal(git('status', '--short', '--untracked-files=all').trim(), '');

  const read = (path) => readFile(join(sourceRoot, path), 'utf8');
  const skill = await read('.codex/skills/orchestrator/SKILL.md');
  assert.doesNotMatch(skill, /\]\(references\//);
  const dispatch = await read('.codex/skills/orchestrator/references/dispatch.md');
  assert.match(dispatch, /harness\.mjs next/);
  assert.match(await read('docs/architecture/enforcement-rules.md'), /stage-takeover\.mjs[\s\S]*takeOverInterruptedStage/);
});

test('installed consumer: the last tactical design stage is taken over, and spec-me is retired', async (t) => {
  const STAGE_LAST = 'tactical-design';
  const f = await interruptedWorkflow(t, {
    stage: STAGE_LAST,
    before: async (flow) => {
      const analysis = flow.specPath('stakeholder-analysis.md');
      await flow.runStage('discover', SKIPPED(analysis));
      for (const stage of PRE_SPEC_STAGES.slice(1, PRE_SPEC_STAGES.indexOf(STAGE_LAST))) await flow.runStage(stage, { summary: `생략: stakeholder-analysis 판정 생략 (${analysis})`, expectCommit: false });
    },
  });
  const { workspace, treeGit, readState, old, fresh, run, ok, launched, writeParent, writeAgent } = f;
  const head = treeGit('rev-parse', 'HEAD').trim();
  await writeParent();
  await writeAgent();
  assert.equal((await readState()).current_stage, STAGE_LAST);

  // Context must hand the orchestrator a command its tool lock permits.
  assert.match(ok(run('harness-context.mjs', [])).next, /node \.harness\/scripts\/harness\.mjs next/);
  const handed = 'node .harness/scripts/harness-native-stage.mjs launch --stage-id tactical-design --take-over true';
  const taken = JSON.parse((() => { const result = printed(workspace, handed, fresh); assert.equal(result.status, 0, result.stderr); return result.stdout; })());
  assert.equal(taken.status, 'launched');
  assert.equal(taken.stage_id, STAGE_LAST);
  assert.equal(taken.taken_over.previous_execution_id, launched.execution_id);
  assert.equal(taken.taken_over.previous_session_id, old);
  const state = await readState();
  assert.equal(state.orchestrator_session_id, fresh);
  assert.equal(state.current_stage, STAGE_LAST);
  assert.equal(state.stages[STAGE_LAST].attempts.at(-1).status, 'failed');
  assert.equal(ok(run('harness-context.mjs', [])).next, undefined, 'nothing is left to take over');

  // The resumed stage finishes like any other; new-feature work continues through tactical-to-code.
  ok(printed(workspace, taken.next.bind.replace('<agent_id>', 'context-boundary-resumed'), fresh));
  await f.submitStage({ stage: STAGE_LAST, started: taken }, { summary: `생략: stakeholder-analysis 판정 생략 (${f.analysis})` });
  const done = ok(printed(workspace, taken.next.finish, fresh));
  assert.equal(done.status, 'completed');
  assert.equal(done.code, 'OK');
  const ready = run(PREPARE, ['--verbose', '--stage-id', 'spec-me']);
  assert.equal(ready.status, 1);
  assert.match(ready.stderr, /spec-me has been removed/);
  const implementation = ok(run(PREPARE, ['--verbose', '--stage-id', 'tactical-technology']));
  assert.equal(implementation.input.context.stage_id, 'tactical-technology');
  assert.equal(treeGit('rev-parse', 'HEAD').trim(), head, 'the takeover committed nothing');
  assert.equal(treeGit('status', '--porcelain', '--untracked-files=all').trim(), '', 'Harness-owned state stays out of Git');
});

test('a Claude Code conversation takes over a stage a closed Codex conversation left running, and only that', async (t) => {
  const f = await interruptedWorkflow(t, { bind: false });
  const { workspace, session, readState, old, refusal, launched, entry, writeParent, hold, parentFile, untouched } = f;
  const claude = { provider: 'claude-code', sessionId: randomUUID() };
  const call = (extra = {}) => spawnSync(process.execPath, ['--input-type=module', '-e', `import { takeOverInterruptedStage } from ${JSON.stringify(new URL(`../${MODULE}`, import.meta.url).href)};
    const root = ${JSON.stringify(workspace)};
    try { console.log(JSON.stringify(await takeOverInterruptedStage({ root, session: ${JSON.stringify(session)}, stageId: ${JSON.stringify(STAGE)}, ...JSON.parse(process.argv[1]) }))); } catch (error) { console.error(error.message); process.exit(1); }`, JSON.stringify({ ...claude, ...extra })], { cwd: workspace, encoding: 'utf8', env: { ...process.env, CODEX_THREAD_ID: '' } });

  // The previous Codex transcript is still open: refused, nothing changes.
  await writeParent();
  const release = await hold(parentFile);
  const open = call();
  assert.notEqual(open.status, 0);
  assert.match(open.stderr, /still open/);
  await untouched(entry);
  await release();

  // A session that is not a UUID is refused, naming the provider.
  assert.match(call({ sessionId: 'not-a-session' }).stderr, /Claude Code session/);

  // Closed transcript and no agent ever bound: the Claude Code conversation takes the stage over.
  const taken = call();
  assert.equal(taken.status, 0, taken.stderr);
  assert.equal(JSON.parse(taken.stdout).previous_session_id, old);
  const state = await readState();
  assert.equal(state.orchestrator_provider, 'claude-code');
  assert.equal(state.orchestrator_session_id, claude.sessionId);
  const failed = state.stages[STAGE];
  assert.equal(failed.status, 'failed');
  assert.equal(failed.taken_over.provider, 'claude-code');
  assert.match(failed.reason, /claude-code conversation/);
  assert.deepEqual(JSON.parse(await readFile(join(session, 'worktree.json'), 'utf8')).agent_sessions.orchestrator, { ...JSON.parse(await readFile(join(session, 'worktree.json'), 'utf8')).agent_sessions.orchestrator, session_id: claude.sessionId, provider: 'claude-code' });
  const [archive] = (await readdir(join(session, 'runtime/restarts'))).filter((name) => name.startsWith('takeover-'));
  assert.equal(JSON.parse(await readFile(join(session, 'runtime/restarts', archive, 'takeover.json'), 'utf8')).provider, 'claude-code');
  // Repeating from the same Claude Code session changes nothing; a Codex caller with that id is a different conversation.
  assert.equal(JSON.parse(call().stdout).already_taken_over, true);
  assert.notEqual(call({ provider: 'codex' }).status, 0);
});

test('a Claude Code stage whose worker has not ended on an API error is not taken over', async (t) => {
  const f = await interruptedWorkflow(t, { bind: false });
  const { workspace, session, stateFile, readState, old, writeParent, entry } = f;
  const state = await readState();
  state.orchestrator_provider = 'claude-code';
  await writeFile(stateFile, `${JSON.stringify(state, null, 2)}\n`);
  await writeParent();
  const script = `import { takeOverInterruptedStage } from ${JSON.stringify(new URL(`../${MODULE}`, import.meta.url).href)};
    try { await takeOverInterruptedStage({ root: ${JSON.stringify(workspace)}, session: ${JSON.stringify(session)}, stageId: ${JSON.stringify(STAGE)}, provider: 'claude-code', sessionId: ${JSON.stringify(randomUUID())} }); } catch (error) { console.error(error.message); process.exit(1); }`;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], { cwd: workspace, encoding: 'utf8' });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /no recorded Claude Code process exit or terminal worker API error could be verified/);
  assert.equal((await readState()).stages[STAGE].status, 'running');
  assert.equal((await readState()).orchestrator_session_id, old);
  assert.equal((await readState()).stages[STAGE].execution_id, entry.execution_id);
});

test('installed consumer verifies Claude owner process identity before takeover', async (t) => {
  if (process.platform !== 'linux') return t.skip('Linux process identity verification');
  const f = await interruptedWorkflow(t, { bind: false });
  const { workspace, stateFile, readState, run, ok, fresh, old, entry } = f;
  const { readFile } = await import('node:fs/promises');
  const machine = (await readFile('/etc/machine-id', 'utf8')).trim();
  const boot = (await readFile('/proc/sys/kernel/random/boot_id', 'utf8')).trim();
  const pidNamespace = await (await import('node:fs/promises')).readlink('/proc/self/ns/pid');
  const stat = (await readFile(`/proc/${process.pid}/stat`, 'utf8')).split(') ').at(-1).split(' ');
  const state = await readState();
  state.orchestrator_provider = 'claude-code';
  state.stages[STAGE].claude_host = { machine, boot, pidNamespace, pid: process.pid, start: stat[19], sessionId: old };
  await writeFile(stateFile, `${JSON.stringify(state, null, 2)}\n`);

  const context = ok(run('harness-context.mjs', [], fresh));
  assert.match(context.next, /harness\.mjs next/, 'context offers the orchestrator runner');
  const inspected = ok(run(NATIVE, ['inspect', '--execution-id', entry.execution_id], fresh));
  assert.match(inspected.next, /harness\.mjs next/, 'inspect offers the orchestrator runner');

  const live = run(PREPARE, ['--stage-id', STAGE, '--take-over-interrupted', 'true'], fresh);
  assert.notEqual(live.status, 0);
  assert.match(live.stderr, /Claude Code process that started this stage is still running/);
  assert.equal((await readState()).stages[STAGE].status, 'running');

  const changedBoot = await readState();
  changedBoot.stages[STAGE].claude_host.boot = randomUUID();
  await writeFile(stateFile, `${JSON.stringify(changedBoot, null, 2)}\n`);
  const taken = ok(run(PREPARE, ['--stage-id', STAGE, '--take-over-interrupted', 'true'], fresh));
  assert.equal(taken.status, 'ready');
  assert.match(taken.verified, /host rebooted/);
  assert.equal((await readState()).stages[STAGE].status, 'failed');

  // A legacy Claude claim without host identity and without terminal API evidence fails closed.
  const missing = await readState();
  missing.stages[STAGE].status = 'running';
  missing.stages[STAGE].native_finished = undefined;
  delete missing.stages[STAGE].taken_over;
  missing.stages[STAGE].claude_host = undefined;
  missing.orchestrator_session_id = old;
  missing.orchestrator_provider = 'claude-code';
  await writeFile(stateFile, `${JSON.stringify(missing, null, 2)}\n`);
  const noEvidence = run(PREPARE, ['--stage-id', STAGE, '--take-over-interrupted', 'true'], fresh);
  assert.notEqual(noEvidence.status, 0);
  assert.match(noEvidence.stderr, /no recorded Claude Code process exit or terminal worker API error could be verified/);
  assert.equal((await readState()).stages[STAGE].status, 'running');
});

test('inspect treats 0-byte execution files as absent instead of failing on JSON', async (t) => {
  const f = await interruptedWorkflow(t, { bind: false });
  const { session, ok, run, launched, readState, old } = f;
  const directory = join(session, 'runtime/executions', launched.execution_id);
  const zeros = ['result.json', 'return.json', 'return.schema.json', 'output.json'];
  for (const name of zeros) await writeFile(join(directory, name), '');
  for (const other of await readdir(join(session, 'runtime/executions'))) for (const name of ['result.json', 'return.json', 'return.schema.json']) await writeFile(join(session, 'runtime/executions', other, name), '');
  const inspected = ok(run(NATIVE, ['inspect', '--execution-id', launched.execution_id]));
  assert.equal(inspected.status, 'running');
  assert.equal(inspected.agent_id, null);
  assert.match(inspected.next, /harness\.mjs next/);
  // The conversation that started it is not told to take over its own run.
  assert.equal(ok(run(NATIVE, ['inspect', '--execution-id', launched.execution_id], old)).next, undefined);
  assert.equal((await readState()).stages[STAGE].status, 'running');
});

test('takeover resumes after a killed host left 0-byte input, schema and result files, and names a malformed one', async (t) => {
  const f = await interruptedWorkflow(t, { bind: false });
  const { workspace, session, ok, run, launched, writeParent, fresh } = f;
  await writeParent();
  // The files the killed host left: the interrupted run's input and schema, and an upstream stage's result and return.
  const { executionInputAbsolutePath } = await import('../.harness/src/workflow/execution-input.mjs');
  const inputPath = await executionInputAbsolutePath(workspace, launched.execution_id);
  await writeFile(inputPath, '');
  const directory = join(session, 'runtime/executions', launched.execution_id);
  await writeFile(join(directory, 'return.schema.json'), '');
  const upstream = join(session, 'runtime/executions/upstream-0001');
  await mkdir(upstream, { recursive: true });
  await writeFile(join(upstream, 'result.json'), '');
  await writeFile(join(upstream, 'return.json'), '');

  // takeover plus the `--feedback` prepare phase used to fail with "Unexpected end of JSON input".
  const taken = ok(run(NATIVE, ['launch', '--stage-id', STAGE, '--take-over', 'true']));
  assert.equal(taken.status, 'launched');
  assert.equal(taken.taken_over.previous_execution_id, launched.execution_id);
  const resumed = ok(run(NATIVE, ['inspect', '--execution-id', taken.execution_id], fresh));
  assert.equal(resumed.status, 'running');
  const input = JSON.parse(await readFile(await executionInputAbsolutePath(workspace, taken.execution_id), 'utf8'));
  assert.equal(input.input_refs.some((reference) => reference.kind === 'previous_execution_input'), false, 'the lost input is not carried over');
  assert.equal(await readFile(join(session, 'runtime/executions', taken.execution_id, 'feedback.json'), 'utf8').then((text) => JSON.parse(text).feedback), TAKEOVER_FEEDBACK);

  // A completed stage whose result.json is empty is read from its recorded output.json envelope; otherwise the error names the file.
  const { readStageResult } = await import('../.harness/src/workflow/stage-runtime.mjs');
  const read = (id) => readStageResult({ root: workspace, session_directory: session, executionId: id, resultRef: `runtime/executions/${id}/result.json` });
  await writeFile(join(upstream, 'output.json'), JSON.stringify({ status: 'completed', code: 'OK', result: { summary: 'published' } }));
  assert.deepEqual(await read('upstream-0001'), { summary: 'published' });
  await writeFile(join(upstream, 'output.json'), '');
  await assert.rejects(read('upstream-0001'), /runtime\/executions\/upstream-0001\/result\.json is empty \(0 bytes\).*output\.json/);
  await writeFile(join(upstream, 'result.json'), '{"summary":');
  await assert.rejects(read('upstream-0001'), /upstream-0001\/result\.json is not valid JSON/);
  await writeFile(inputPath, '{"execution_id":');
  const { readExecutionInput } = await import('../.harness/src/workflow/stage-runtime.mjs');
  await assert.rejects(readExecutionInput({ root: workspace, execution_id: launched.execution_id }), /input\.json is not valid JSON/);
});

test('takeover of a stage whose dirty worktree holds only its own documents saves a patch and untracked copies, then proceeds', async (t) => {
  const f = await interruptedWorkflow(t, { bind: false });
  await mkdir(join(f.workspace, f.analysis, '..'), { recursive: true });
  await writeFile(join(f.workspace, f.analysis), '# 임시 분석\n');
  await f.writeParent();
  const taken = f.ok(f.run(NATIVE, ['launch', '--stage-id', STAGE, '--take-over', 'true']));
  assert.equal(taken.status, 'launched');
  const [backup] = (await readdir(join(f.session, 'runtime/restarts'))).filter((name) => name.startsWith('takeover-')).map((name) => join(f.session, 'runtime/restarts', name));
  assert.ok(backup, 'the takeover archive exists');
  assert.equal(await readFile(join(backup, 'untracked', f.analysis), 'utf8'), '# 임시 분석\n', 'the stage document copy is archived');
  assert.match(await readFile(join(backup, 'worktree.patch'), 'utf8'), /^$|diff/);
  assert.equal(existsSync(join(f.workspace, f.analysis)), false, 'the stage document is restored out of the tree');
  assert.equal((await f.readState()).orchestrator_session_id, f.fresh);
});

test('takeover preserves unrelated project files while archiving the interrupted stage documents', async (t) => {
  const f = await interruptedWorkflow(t, { bind: false });
  await writeFile(join(f.workspace, 'project-note.txt'), 'owned by the project\n');
  await mkdir(join(f.workspace, f.analysis, '..'), { recursive: true });
  await writeFile(join(f.workspace, f.analysis), '# 임시 분석\n');
  await f.writeParent();
  const taken = f.ok(f.run(NATIVE, ['launch', '--stage-id', STAGE, '--take-over', 'true']));
  assert.equal(taken.status, 'launched');
  assert.equal(await readFile(join(f.workspace, 'project-note.txt'), 'utf8'), 'owned by the project\n');
  const [backup] = (await readdir(join(f.session, 'runtime/restarts'))).filter((name) => name.startsWith('takeover-')).map((name) => join(f.session, 'runtime/restarts', name));
  assert.equal(await readFile(join(backup, 'untracked', f.analysis), 'utf8'), '# 임시 분석\n');
});

test('a self-started stage is taken over by its own conversation only after the worker end is confirmed', async (t) => {
  const f = await interruptedWorkflow(t);
  const claim = Date.parse(f.entry.started_at);
  await f.writeParent();
  const refused = f.refusal(f.run(NATIVE, ['launch', '--stage-id', STAGE, '--take-over', 'true'], f.old));
  assert.match(refused.why, /worker end is not confirmed/);
  await f.untouched(f.launched);
  await f.writeAgent({ timestamp: new Date(claim + 2000).toISOString(), type: 'event_msg', payload: { type: 'turn_aborted', turn_id: 'turn-1' } });
  const taken = f.ok(f.run(NATIVE, ['launch', '--stage-id', STAGE, '--take-over', 'true'], f.old));
  assert.equal(taken.status, 'launched');
});

test('takeover accepts a completed worker with no result but preserves a transcript result', async (t) => {
  for (const message of [null, '', '{"status":"completed"}']) {
    await t.test(JSON.stringify(message), async (t) => {
      const f = await interruptedWorkflow(t);
      await f.writeParent();
      await f.writeAgent({ type: 'event_msg', payload: { type: 'task_complete', turn_id: 'turn-1', last_agent_message: message } });
      const { failedWorker } = await import('../.harness/src/providers/codex-recovery.mjs');
      const failure = await failedWorker({ root: f.workspace, state: await f.readState(), entry: f.entry });
      if (message) assert.equal(failure, null, 'a transcript result must not be discarded as a dead worker');
      else assert.match(failure.reason, /without recording a result/);
      const run = f.run(NATIVE, ['launch', '--stage-id', STAGE, '--take-over', 'true'], f.old);
      if (message) {
        assert.match(f.refusal(run).why, /result in its transcript/);
        await f.untouched(f.launched);
      } else {
        assert.equal(f.ok(run).status, 'launched');
      }
    });
  }
});

test('takeover checks the worker’s original conversation after the workflow owner changed', async (t) => {
  const f = await interruptedWorkflow(t);
  await f.writeParent();
  await f.writeAgent();
  const { verifyPreviousRunEnded } = await import('../.harness/src/providers/codex-recovery.mjs');
  const state = await f.readState();
  state.previous_orchestrator_session_ids = [f.old];
  state.orchestrator_session_id = f.fresh;
  const entry = { ...f.entry, native_agent_session_id: f.old };
  const check = () => verifyPreviousRunEnded({ root: f.workspace, state, entry, selfOwned: true, callerSessionId: f.fresh, hasRejectedOutput: async () => false });
  const release = await f.hold(f.agentFile);
  await assert.rejects(check(), /native agent transcript is still open/);
  await release();
  assert.match((await check()).reason, /no process holds/);
  state.previous_orchestrator_session_ids = [];
  await assert.rejects(check(), /not a recorded orchestrator/);
});

test('next waits for a live worker and automatically relaunches an abandoned claim even after retries were exhausted', async (t) => {
  const f = await interruptedWorkflow(t);
  await f.writeParent();
  await f.writeAgent();
  const state = await f.readState();
  state.stages[STAGE].native_agent_session_id = f.old;
  await writeFile(f.stateFile, JSON.stringify(state));
  await writeFile(join(f.session, 'runtime/orchestrator/next-repairs.json'), JSON.stringify({ [STAGE]: 3 }));
  const past = new Date(Date.now() - 120000);
  await utimes(f.agentFile, past, past);
  const release = await f.hold(f.agentFile);
  assert.equal(f.ok(f.run('harness.mjs', ['next'])).kind, 'wait');
  await release();
  const resumed = f.ok(f.run('harness.mjs', ['next']));
  assert.equal(resumed.kind, 'spawn', JSON.stringify(resumed));
  assert.notEqual(resumed.execution_id, f.launched.execution_id);
});

test('a worker that ends without output is recorded failed, and the next command is one launch with the error as feedback', async (t) => {
  const f = await interruptedWorkflow(t);
  await f.writeParent();
  await f.writeAgent({ type: 'event_msg', payload: { type: 'task_complete', turn_id: 'turn-1', last_agent_message: '' } });
  const received = f.run(NATIVE, ['receive', '--execution-id', f.launched.execution_id, '--agent-id', f.agent], f.old);
  assert.notEqual(received.status, 0, 'receive refuses the empty output');
  const state = await f.readState();
  assert.equal(state.stages[STAGE].status, 'failed');
  assert.equal(state.stages[STAGE].code, 'EXECUTION_ERROR');
  const body = JSON.parse(received.stderr || received.stdout);
  assert.equal(body.next.length, 1, received.stderr);
  assert.match(body.next[0], new RegExp(`^node .*harness-native-stage\\.mjs launch --stage-id ${STAGE} --feedback '`));
});

test('a completion that fails its gate after the worker ended is recorded failed, and the next command is one launch with the gate error', async (t) => {
  const f = await interruptedWorkflow(t);
  const claim = Date.parse(f.entry.started_at);
  await f.writeParent();
  await f.writeAgent({ timestamp: new Date(claim + 2000).toISOString(), type: 'event_msg', payload: { type: 'turn_aborted', turn_id: 'turn-1' } });
  await writeFile(f.launched.output_path, JSON.stringify({ schema_version: 1, skill: STAGE, status: 'completed', code: 'OK', result: { schema_version: 1, skill: STAGE, status: 'completed', code: 'OK', summary: '완료', artifacts: [{ base: 'workspace', path: f.analysis, kind: 'stakeholder_analysis' }], questions: [], review_request: null, owner_stage: null, dependency_gap: null } }));
  const finished = f.run(NATIVE, ['finish', '--execution-id', f.launched.execution_id], f.old);
  assert.notEqual(finished.status, 0, 'the gate refuses the completion');
  const state = await f.readState();
  assert.equal(state.stages[STAGE].status, 'failed');
  assert.equal(state.stages[STAGE].code, 'EXECUTION_ERROR');
  const body = JSON.parse(finished.stderr || finished.stdout);
  assert.equal(body.status, 'gate_error');
  assert.equal(body.next.length, 1, finished.stderr);
  assert.match(body.next[0], new RegExp(`^node .*harness-native-stage\\.mjs launch --stage-id ${STAGE} --feedback '`));
});
