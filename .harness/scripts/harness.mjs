#!/usr/bin/env node
// The orchestrator's whole loop: `next` says what to do now, `reply` records the user's answer.
//   node .harness/scripts/harness.mjs next
//   node .harness/scripts/harness.mjs reply --text '<verbatim>' (--intent approve|recommended | --choices '<JSON>')
// Each prints one JSON object of kind spawn | ask | wait | recover | done. It composes the existing stage runner
// (launch, answer, bind, finish) and never reads the meaning of the user's words.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PRE_SPEC_STAGES, TACTICAL_DESIGN_STAGES, TACTICAL_IMPLEMENTATION_STAGES, isCurrentStage } from '../src/workflow/worktree-stages.mjs';
import { continuesWithoutApproval } from '../src/workflow/stage-cli.mjs';
import { DEAD_WORKER_FEEDBACK, DEAD_WORKER_QUIET_MS, MAX_WORKER_REPAIRS, nextLaunchPath, readRecords, transcriptApiError, workerTranscriptPath, writeRecord } from '../src/workflow/claude-stage-dispatch.mjs';

const USAGE = "Usage: node .harness/scripts/harness.mjs next | reply --text '<verbatim>' (--intent approve|recommended | --choices '<JSON>') | reply --revise-text '<verbatim>' --revise-stage <stage-id>";
const NATIVE = join(dirname(fileURLToPath(import.meta.url)), 'harness-native-stage.mjs');
const root = process.cwd();
const io = join(root, '.io');
const statePath = join(io, 'runtime/orchestrator/state.json');
const pendingPath = join(io, 'runtime/orchestrator/next-pending.json');
const repairsPath = join(io, 'runtime/orchestrator/next-repairs.json');
const lastReplyPath = join(io, 'runtime/orchestrator/last-reply.json');
const SEQUENCE = [...PRE_SPEC_STAGES, ...TACTICAL_DESIGN_STAGES.filter((id) => !PRE_SPEC_STAGES.includes(id)), ...TACTICAL_IMPLEMENTATION_STAGES];

const readJson = (path) => { try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return null; } };
const writeJson = (path, value) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`); };
const readState = () => { const raw = readJson(statePath); return raw?.state || raw; };

function native(args) {
  const run = spawnSync(process.execPath, [NATIVE, ...args], { cwd: root, encoding: 'utf8', env: process.env });
  let out = null;
  try { out = JSON.parse(run.stdout.trim().split('\n').pop()); } catch { /* not JSON */ }
  return { ok: run.status === 0 && out !== null, out, error: (run.stderr || run.stdout || '').trim().slice(-2000) };
}

const recover = (code, why, next = 'Fix the cause, then run `node .harness/scripts/harness.mjs next` again.') => ({ kind: 'recover', code, why, next });

function spawnOf(launched) {
  return { kind: 'spawn', execution_id: launched.execution_id, stage_id: launched.stage_id, subagent_type: launched.agent_profile, model: launched.binding?.model ?? null, effort: launched.binding?.reasoning_effort ?? null, prompt: `harness-execution: ${launched.execution_id}` };
}

function launched(result) {
  writeJson(nextLaunchPath(root, result.execution_id), result);
  try { writeFileSync(pendingPath, 'null\n'); } catch { /* no pending ask */ }
  return spawnOf(result);
}

function launch(stageId, extra = []) {
  const run = native(['launch', '--stage-id', stageId, ...extra]);
  if (!run.ok) return recover('LAUNCH_FAILED', run.out?.message || run.error || `${stageId} could not be launched.`);
  if (run.out.status === 'launched') return launched(run.out);
  return ask({ stage_id: stageId, summary: run.out.message || run.out.summary || '', instruction: run.out.next || null, result: run.out });
}

function ask(pending) {
  writeJson(pendingPath, pending);
  return { kind: 'ask', ...pending };
}

// Codex: the worker's thread is the orchestrator's direct child rollout whose first user message carries the execution token.
// A rebound orchestrator (ADR-016 D7) may find a worker its previous session spawned, so earlier parents are searched too.
async function codexThreadOf(state, entry) {
  const { findCodexChildByToken } = await import('../src/workflow/native-context.mjs');
  for (const parent of [state.orchestrator_session_id, ...(state.previous_orchestrator_session_ids || []).slice().reverse()]) {
    const thread = parent && await findCodexChildByToken({ root, parentSessionId: parent, since: entry.started_at, token: `harness-execution: ${entry.execution_id}` });
    if (thread) return thread;
  }
  return null;
}

// ADR-016 D7: each user turn may start a fresh orchestrator session. The session running next/reply inside this worktree
// becomes the recorded orchestrator (state, .io/worktree.json) and the change is logged as `orchestrator_session_rebound`.
async function rebindOrchestrator() {
  if (process.env.HARNESS_STAGE_EXECUTION_ID) return;
  const raw = readJson(statePath);
  const state = raw?.state || raw;
  if (!state || state.status === 'completed') return;
  const { callerConversation } = await import('../src/workflow/worker-outcome.mjs');
  const caller = await callerConversation(root).catch(() => null);
  const provider = state.orchestrator_provider || 'codex';
  if (!caller?.sessionId || caller.provider !== provider || caller.sessionId === state.orchestrator_session_id) return;
  const previous = state.orchestrator_session_id || null;
  const next = { ...state, orchestrator_session_id: caller.sessionId, ...(provider === 'codex' ? { codex_session_id: caller.sessionId } : {}), previous_orchestrator_session_ids: [...(state.previous_orchestrator_session_ids || []), ...(previous ? [previous] : [])] };
  writeJson(statePath, raw?.state ? { ...raw, state: next } : next);
  try {
    const { recordWorkflowSession } = await import('../src/workflow/worktrees.mjs');
    await recordWorkflowSession({ workspace_root: root, key: 'orchestrator', session_id: caller.sessionId, execution_id: state.stages?.[state.current_stage]?.execution_id || 'orchestrator-rebind', provider });
  } catch { /* the state rebinding stands; the worktree record is refreshed on the next entry */ }
  const { appendStageEventsBestEffort } = await import('../src/workflow/stage-events.mjs');
  await appendStageEventsBestEffort(io, [{ kind: 'orchestrator_session_rebound', provider, previous_session_id: previous, session_id: caller.sessionId }]);
}

// What the user was last asked and answered, from runner records only (ADR-016 D7). No wording is interpreted.
function conversation() {
  const last = readJson(lastReplyPath);
  const pending = readJson(pendingPath);
  return { last_ask: pending || last?.asked || null, last_reply: last?.reply || null, handled_as: last?.handled_as || null };
}

// Whether the bound worker of a running stage ended without a result: an API error, a quiet transcript, or a finished run.
// Returns a short reason or null while the worker may still be working. The orchestrator never sees the details.
async function failedWorker(state, stageId, entry) {
  const now = Date.now();
  const quiet = (path) => { try { return now - statSync(path).mtimeMs > DEAD_WORKER_QUIET_MS; } catch { return false; } };
  if ((state.orchestrator_provider || 'codex') === 'claude-code') {
    const record = readRecords(root).find((item) => item.execution_id === entry.execution_id && item.status === 'bound' && item.agent_id === entry.native_agent_id);
    if (!record) return null;
    const path = workerTranscriptPath({ root, sessionId: record.session_id, agentId: record.agent_id });
    const error = path && transcriptApiError(path);
    if (error && quiet(path)) return { reason: `Worker ended on an API error: ${String(error.message).slice(0, 300)}`, record };
    if (path && quiet(path)) return { reason: 'Worker went silent without recording a result', record };
    if (record.agent_returned_at) return { reason: 'Worker ended without recording a result', record };
    return null;
  }
  const { readNativeCodexOutcome, resolveNativeCodexThread } = await import('../src/workflow/native-context.mjs');
  const target = { root, parentSessionId: state.orchestrator_session_id, stage: entry };
  const outcome = await readNativeCodexOutcome(target).catch(() => null);
  if (outcome?.status === 'failed' || outcome?.status === 'interrupted') return { reason: `Worker ${outcome.status}: ${outcome.error || 'no result'}` };
  if (outcome?.status === 'completed') return { reason: 'Worker ended without recording a result' };
  const thread = await resolveNativeCodexThread(target).catch(() => null);
  if (!thread) return null;
  const { findRollout } = await import('../../.codex/harness/providers/codex.mjs');
  const path = await findRollout(join(resolve(process.env.CODEX_HOME || join(process.env.HOME || '', '.codex')), 'sessions'), thread).catch(() => null);
  return path && quiet(path) ? { reason: 'Worker went silent without recording a result' } : null;
}

// The runner owns worker retries (ADR-016 D10): fail the dead execution and spawn the same stage again, up to MAX_WORKER_REPAIRS.
async function repairWorker(stageId, entry, failure) {
  const repairs = readJson(repairsPath) || {};
  const count = (repairs[stageId] || 0) + 1;
  if (count > MAX_WORKER_REPAIRS) return recover('WORKER_FAILED', `${stageId}'s worker failed ${MAX_WORKER_REPAIRS} times in a row without a result. Last: ${failure.reason}`, 'Tell the user the stage could not finish and ask whether to try again later; when they agree, run `node .harness/scripts/harness.mjs next`.');
  const failed = native(['fail', '--execution-id', entry.execution_id, '--reason', failure.reason.replace(/\s+/g, ' ')]);
  if (!failed.ok && readState()?.stages?.[stageId]?.status === 'running') return recover('WORKER_FAILED', `${stageId}'s worker ended without a result and its execution could not be closed: ${failed.out?.message || failed.error}`);
  if (failure.record) await writeRecord(root, { ...failure.record, status: 'failed' }).catch(() => {});
  writeJson(repairsPath, { ...repairs, [stageId]: count });
  return launch(stageId, ['--feedback', DEAD_WORKER_FEEDBACK]);
}

function afterFinish(stageId, finished) {
  const repairs = readJson(repairsPath);
  if (repairs?.[stageId]) { delete repairs[stageId]; writeJson(repairsPath, repairs); }
  const state = readState();
  const entry = state?.stages?.[stageId];
  if (isCurrentStage(entry) && continuesWithoutApproval(stageId)) {
    const following = SEQUENCE[SEQUENCE.indexOf(stageId) + 1];
    if (following) return launch(following);
  }
  const stored = readJson(entry?.result_ref ? resolve(entry.result_session_directory || io, entry.result_ref) : '');
  const result = stored?.result || stored || finished.result || {};
  return ask({ stage_id: stageId, status: entry?.status ?? finished.status, code: entry?.code ?? finished.code, summary: result.summary ?? finished.result?.summary ?? finished.summary ?? '', questions: result.questions ?? finished.result?.questions ?? [], artifacts: result.artifacts ?? finished.artifacts ?? [], instruction: 'Show the questions in Korean, then run `node .harness/scripts/harness.mjs reply --text <verbatim> (--intent approve|recommended | --choices <JSON>)`.' });
}

async function next() {
  const state = readState();
  if (!state) return recover('NO_WORKFLOW', `${statePath} does not exist.`, 'Compose the workflow first.');
  if (state.status === 'completed') return { kind: 'done' };
  const stageId = state.current_stage;
  const entry = state.stages?.[stageId];
  if (entry?.status === 'running') {
    const executionId = entry.execution_id;
    if (!entry.native_agent_id && (state.orchestrator_provider || 'codex') === 'codex') {
      const thread = await codexThreadOf(state, entry);
      if (thread) {
        const bound = native(['bind', '--execution-id', executionId, '--agent-id', thread]);
        if (!bound.ok) return recover('BIND_FAILED', bound.out?.message || bound.error);
        return next();
      }
    }
    if (existsSync(join(io, 'runtime/executions', executionId, 'output.json'))) {
      const finished = native(['finish', '--execution-id', executionId]);
      if (!finished.ok) return recover('FINISH_FAILED', finished.out?.message || finished.error);
      return afterFinish(stageId, finished.out);
    }
    const current = readState();
    const bound = current?.stages?.[stageId];
    if (bound?.native_agent_id) {
      const failure = await failedWorker(current, stageId, bound);
      return failure ? repairWorker(stageId, bound, failure) : { kind: 'wait', execution_id: executionId, stage_id: stageId };
    }
    const saved = readJson(nextLaunchPath(root, executionId));
    return saved ? spawnOf(saved) : recover('NO_WORKER', `${stageId} is running without a worker and was not launched by harness.mjs.`);
  }
  const pending = readJson(pendingPath);
  if (pending) return { kind: 'ask', ...pending };
  if (stageId === 'workflow-compose' || !stageId) return launch(PRE_SPEC_STAGES.find((id) => !isCurrentStage(state.stages?.[id])));
  const following = SEQUENCE[SEQUENCE.indexOf(stageId) + 1];
  // A finished stage that needs approval asks again until the following stage starts, even if the pending ask was lost.
  const awaitsApproval = isCurrentStage(entry) && !continuesWithoutApproval(stageId) && !state.stages?.[following]?.status;
  if (entry?.result_ref && (!isCurrentStage(entry) || awaitsApproval)) return afterFinish(stageId, entry);
  return following ? launch(following) : { kind: 'done' };
}

function replyOf(args) {
  const value = (flag) => { const at = args.indexOf(flag); return at >= 0 ? args[at + 1] ?? null : null; };
  let choices = value('--choices');
  try { choices = choices === null ? null : JSON.parse(choices); } catch { /* kept verbatim */ }
  return { text: value('--text') ?? value('--revise-text'), intent: value('--intent') ?? (choices !== null ? 'choices' : value('--revise-stage') ? 'revise' : null), choices, revise_stage: value('--revise-stage') };
}

async function reply(args) {
  const asked = readJson(pendingPath);
  const run = native(['answer', ...args]);
  writeJson(lastReplyPath, { at: new Date().toISOString(), asked, reply: replyOf(args), handled_as: run.ok ? { status: run.out.status ?? null, stage_id: run.out.stage_id ?? asked?.stage_id ?? null } : { status: 'rejected', reason: String(run.out?.message || run.error).slice(0, 500) } });
  if (!run.ok) return recover('ANSWER_FAILED', run.out?.message || run.error, 'Ask the user again or run `node .harness/scripts/harness.mjs next`.');
  try { writeFileSync(pendingPath, 'null\n'); } catch { /* none */ }
  if (run.out.status === 'launched') return launched(run.out);
  return next();
}

try {
  const [command, ...args] = process.argv.slice(2);
  let result;
  if (command === 'next' && args.length === 0) { await rebindOrchestrator(); result = await next(); }
  else if (command === 'reply' && (args.includes('--text') || args.includes('--revise-text'))) { await rebindOrchestrator(); result = await reply(args); }
  else { process.stderr.write(`${USAGE}\n`); process.exit(2); }
  result = { ...result, conversation: conversation() };
  process.stdout.write(`${JSON.stringify(result)}\n`);
} catch (error) {
  process.stdout.write(`${JSON.stringify(recover('INTERNAL', error.message))}\n`);
  process.exit(1);
}
