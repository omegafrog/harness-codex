// Claude Code stage path. The orchestrator makes one Agent call per stage (prompt `harness-stage: <stage> [options]`);
// hooks do the rest, each with the identity Claude Code gives it:
//   PreToolUse(Agent)  admitStageDispatch  runs `launch`, reserves the execution and rewrites the call into the stage worker
//   SubagentStart      bindStageWorker     binds the reserved execution to the real agent id (same checks as `bind`)
//   SubagentStop       finishStageWorker   records the worker's final JSON (`receive` + `finish`); a format or gate error
//                                          goes back to the same worker, which continues and answers again
//   PostToolUse(Agent) stageResultOutput   replaces the Agent result with the compact envelope Harness recorded
// The orchestrator never authors, relays or reads a result; the worker never needs a receive command.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, existsSync, fstatSync, openSync, readFileSync, readSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { assertWorkspaceTarget } from '../eval/case-workspace.mjs';
import { lastAssistantText, lastHandbackMessage } from './subagent-transcript.mjs';
import { transcriptUsage } from './claude-transcript-usage.mjs';
import { recordUnitBoundary } from './compaction-boundary.mjs';
import { additionalRejectionsText, clipText, formatErrorsText, gateErrorsText } from './gate-rejection-clip.mjs';
import { buildAssignment, inlineSchema } from './stage-assignment.mjs';
import { canonicalStageId } from './worktree-stages.mjs';
import { recordWorkflowWorkerBoundary, startWorkflowSpan, workflowTimingPreference } from '../observability/workflow-timing.mjs';

import { DEAD_WORKER_FEEDBACK, DEAD_WORKER_QUIET_MS, MAX_WORKER_REPAIRS, nextLaunchPath } from './stage-worker-policy.mjs';
export { DEAD_WORKER_FEEDBACK, DEAD_WORKER_QUIET_MS, MAX_WORKER_REPAIRS, nextLaunchPath };

export const STAGE_DISPATCH_DIRECTORY = 'runtime/claude-dispatch';
export const CODEX_STAGE_DISPATCH_DIRECTORY = 'runtime/codex-dispatch';
// Sending the worker back to dispatch a fresh reviewer (missing, stale or incomplete review) is a protocol step, not a worker
// error: it has its own cap so that one revise round (review, fix, re-review) does not use up the worker's repairs.
export const MAX_REVIEW_DISPATCHES = 6;
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
// Errors a worker can fix by itself in the same turn. Anything else goes to the orchestrator with its `next`.
import { WORKER_REPAIRABLE } from './orchestrator-failure.mjs';
export { WORKER_REPAIRABLE };
const NATIVE = 'node .harness/scripts/harness-native-stage.mjs';
// A worker whose last transcript entry is an API error (usage limit, overload, 5xx) cannot answer anything. The runner fails its
// execution itself once the transcript has been quiet this long and the dispatching Agent call is not the current session's live call.
export const WORKER_API_ERROR = 'WORKER_API_ERROR';
export const DISPATCH_AGAIN = 'Dispatch the same stage again after the limit resets';
const API_ERROR_MESSAGE = /^\s*(?:You['\u2019]ve (?:hit|reached) your\b|API Error\b|Claude (?:AI )?usage limit\b|Overloaded\b|Request timed out\b)/i;

export function shellSplit(text) {
  const tokens = [];
  let current = '', quote = null, started = false;
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    if (quote) {
      if (char === quote) quote = null;
      else if (char === '\\' && quote === '"' && i + 1 < text.length) current += text[++i];
      else current += char;
    } else if (char === "'" || char === '"') { quote = char; started = true; }
    else if (char === '\\' && i + 1 < text.length) { current += text[++i]; started = true; }
    else if (/\s/.test(char)) { if (started || current) tokens.push(current); current = ''; started = false; }
    else { current += char; started = true; }
  }
  if (quote) throw new Error('Unclosed quote in the harness-stage line');
  if (started || current) tokens.push(current);
  return tokens;
}

// `harness-stage: <stage-id|answer> [launch options]` on the first line; the lines below are the body, which an option
// takes with the value `@body` (feedback or a user reply with any quotes or line breaks). The orchestrator declares what
// a reply means: `answer` takes the JSON choices on the first body line and the verbatim reply below it, `approve` and
// `recommended` add the declared `--intent`, and `revise <stage-id>` names the stage to reopen with the verbatim request.
export function parseStageCall(prompt) {
  if (typeof prompt !== 'string') return null;
  const match = /^harness-stage:[ \t]*([^\n]*)(?:\n([\s\S]*))?$/.exec(prompt.replace(/^\s+/, ''));
  if (!match) return null;
  const body = (match[2] ?? '').trim();
  const [head, ...options] = shellSplit(match[1]);
  if (!head || !(head === 'answer' || head === 'revise' || /^[a-z][a-z0-9-]*$/.test(head))) throw new Error('The first line must be "harness-stage: <stage-id>" or "harness-stage: answer"');
  const values = options.map((option) => option === '@body' ? body : option);
  if (values.some((value) => value === '')) throw new Error('A harness-stage option value is empty; put long text below the first line and pass @body');
  if (['answer', 'approve', 'recommended'].includes(head)) {
    if (!body) throw new Error(`"harness-stage: ${head}" needs the user's reply verbatim on the lines below it`);
    if (head !== 'answer') return { stage: null, args: ['--answer-text', body, '--intent', head, ...values] };
    const [first, ...below] = body.split('\n');
    if (!first.startsWith('[')) return { stage: null, args: ['--answer-text', body, ...values] };
    const reply = below.join('\n').trim();
    if (!reply) throw new Error('"harness-stage: answer" needs the user\'s reply verbatim below the choices line');
    return { stage: null, args: ['--answer-text', reply, '--choices', first.trim(), ...values] };
  }
  if (head === 'revise') {
    if (!body) throw new Error('"harness-stage: revise" needs the user\'s change request verbatim on the lines below it');
    const owner = values.length && !values[0].startsWith('--') ? values.shift() : null;
    return { stage: null, args: ['--revise-text', body, ...(owner ? ['--revise-stage', owner] : []), ...values] };
  }
  return { stage: head, args: ['--stage-id', head, ...values] };
}

function lastJson(text) {
  const output = String(text || '').trimEnd();
  const start = output.lastIndexOf('\n') + 1;
  for (const candidate of [output.slice(start), output]) {
    try { const parsed = JSON.parse(candidate); if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed; } catch { /* try the whole output */ }
  }
  return null;
}

export function runNative(root, args, { input } = {}) {
  const end = startWorkflowSpan(root, args[0] === 'finish' ? 'local_gate' : 'local_runner');
  let out = null;
  try {
    const run = spawnSync(process.execPath, [join(root, '.harness/scripts/harness-native-stage.mjs'), ...args], {
      cwd: root, input, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 9 * 60 * 1000,
      // HARNESS_CLAUDE_DISPATCH marks this launch as the admission hook's own, so the runner does not refuse it like a launch typed in a shell.
      env: { ...process.env, HARNESS_PROVIDER_ID: 'claude-code', HARNESS_CLAUDE_DISPATCH: '1', HARNESS_NATIVE_ADMISSION: '', HARNESS_STAGE_EXECUTION_ID: '', HARNESS_REVIEW_EXECUTION_ID: '' },
    });
    out = lastJson(run.stdout);
    return { status: run.status ?? 1, stdout: run.stdout || '', stderr: run.stderr || '', out, err: lastJson(run.stderr), error: run.error };
  } finally {
    const idAt = args.indexOf('--execution-id');
    end({ execution_id: out?.execution_id ?? (idAt >= 0 ? args[idAt + 1] : null), stage: out?.stage_id });
  }
}

// ---- dispatch records ---------------------------------------------------------------------------------------------------

const sessionOf = (root) => join(root, '.io');
const recordRef = (toolUseId, directory = STAGE_DISPATCH_DIRECTORY) => `${directory}/${toolUseId}.json`;

export async function writeRecord(root, record, directory = STAGE_DISPATCH_DIRECTORY) {
  if (!SAFE_ID.test(record.tool_use_id || '')) throw new Error('Agent tool_use_id is unavailable');
  const session = sessionOf(root), ref = recordRef(record.tool_use_id, directory);
  await assertWorkspaceTarget(session, ref);
  await mkdir(join(session, directory), { recursive: true, mode: 0o700 });
  const temporary = join(session, `${directory}/.${record.tool_use_id}.tmp`);
  await writeFile(temporary, `${JSON.stringify({ ...record, updated_at: new Date().toISOString() }, null, 2)}\n`, { mode: 0o600 });
  await rename(temporary, join(session, ref));
}

export function readRecords(root, dirName = STAGE_DISPATCH_DIRECTORY) {
  const directory = join(sessionOf(root), dirName);
  if (!existsSync(directory)) return [];
  return readdirSync(directory).filter((name) => name.endsWith('.json') && !name.startsWith('.')).flatMap((name) => {
    try { return [JSON.parse(readFileSync(join(directory, name), 'utf8'))]; } catch { return []; }
  });
}

export const isHarnessWorktree = (root) => existsSync(join(root, '.harness/scripts/harness-native-stage.mjs')) && existsSync(join(sessionOf(root), 'worktree.json'));

// ---- sub-agents of a stage worker ---------------------------------------------------------------------------------------------
// The host starts a worker's own Agent calls without waiting for them, so a worker can end its turn while they still run. A
// submission is refused while the worker transcript directory lists one as unfinished (unfinishedTranscriptSubagents).
// Admission denies run_in_background for stage workers itself (harness-agent-admission.mjs).
export const SUBAGENT_PENDING = 'SUBAGENT_PENDING';
// A sub-agent whose stop was never delivered stops blocking a submission after this long.
export const OPEN_SUBAGENT_MAX_MS = 60 * 60 * 1000;
// The worker's sub-agents at any depth that the transcript directory still lists as running. Sub-agents started by a sub-agent
// (depth 2 and deeper) get no SubagentStart/SubagentStop hook record, so only the transcript directory shows them; Claude writes each
// sub-agent's `agent-<id>.meta.json` next to the worker's transcript with its parentAgentId and a `finished` flag.
export function unfinishedTranscriptSubagents({ transcriptPath, agentId, now = Date.now() }) {
  if (typeof transcriptPath !== 'string' || !transcriptPath || !SAFE_ID.test(agentId || '')) return [];
  const directory = dirname(transcriptPath);
  let names;
  try { names = readdirSync(directory); } catch { return []; }
  return names.filter((name) => name.endsWith('.meta.json')).flatMap((name) => {
    let meta;
    try { meta = JSON.parse(readFileSync(join(directory, name), 'utf8')); } catch { return []; }
    if (meta?.parentAgentId !== agentId || meta.finished === true) return [];
    const id = name.replace(/^agent-/, '').replace(/\.meta\.json$/, '');
    let modified = now;
    try { modified = statSync(join(directory, `agent-${id}.jsonl`)).mtimeMs; } catch { /* no transcript yet: counts as just started */ }
    if (now - modified >= OPEN_SUBAGENT_MAX_MS) return [];
    return [{ agent_id: id, agent_type: typeof meta.agentType === 'string' ? meta.agentType : 'unknown' }];
  });
}

// ---- dead worker detection ---------------------------------------------------------------------------------------------------

// Claude Code keeps a project's transcripts in <config dir>/projects/<path with every non-alphanumeric character as "-">/; a
// subagent's own transcript is <session id>/subagents/agent-<agent id>.jsonl beside the session's transcript.
export const claudeProjectSlug = (path) => String(path).replace(/[^A-Za-z0-9]/g, '-');
const claudeProjectsDirectory = () => join(process.env.CLAUDE_CONFIG_DIR || join(process.env.HOME || '', '.claude'), 'projects');

export function workerTranscriptPath({ root, sessionId, agentId, transcriptPath = null }) {
  if (!SAFE_ID.test(sessionId || '') || !SAFE_ID.test(agentId || '')) return null;
  const file = join(sessionId, 'subagents', `agent-${agentId}.jsonl`);
  const projects = claudeProjectsDirectory();
  const bases = [];
  if (typeof transcriptPath === 'string' && transcriptPath) bases.push(dirname(transcriptPath));
  for (const directory of [root, (() => { try { return realpathSync(root); } catch { return root; } })()]) bases.push(join(projects, claudeProjectSlug(directory)));
  try { bases.push(...readdirSync(projects).map((name) => join(projects, name))); } catch { /* no projects directory */ }
  return bases.map((base) => join(base, file)).find((candidate) => existsSync(candidate)) ?? null;
}

function tailRows(path, bytes = 512 * 1024) {
  const fd = openSync(path, 'r');
  try {
    const { size } = fstatSync(fd);
    const length = Math.min(size, bytes);
    const buffer = Buffer.alloc(length);
    readSync(fd, buffer, 0, length, size - length);
    const lines = buffer.toString('utf8').split('\n');
    if (size > length) lines.shift();
    return lines.filter(Boolean).flatMap((line) => { try { return [JSON.parse(line)]; } catch { return []; } });
  } finally { closeSync(fd); }
}

const rowText = (row) => {
  const content = row.message?.content;
  return typeof content === 'string' ? content : Array.isArray(content) ? content.filter((block) => block?.type === 'text').map((block) => block.text).join('\n') : '';
};

// -> { message } when the last assistant entry of the transcript is an API error (rate limit, overload, 5xx), else null.
export function transcriptApiError(path) {
  if (typeof path !== 'string' || !path) return null;
  try {
    const rows = tailRows(path);
    const last = rows.findLast((row) => row?.type === 'assistant' || row?.message?.role === 'assistant');
    if (!last) return null;
    const synthetic = last.message?.model === '<synthetic>' && typeof last.error === 'string';
    return last.isApiErrorMessage === true || synthetic ? { message: rowText(last).trim() || String(last.error ?? 'API error'), error: last.error ?? null } : null;
  } catch { return null; }
}

// A usage limit or request rate limit (HTTP 429) is not a failure: the worker is paused and continued after the reset.
// Decided from the structured `error` field when the row has one, else from the message wording. No other API error counts.
export function usageLimitError(apiError) {
  if (!apiError) return false;
  const structured = typeof apiError.error === 'string' && apiError.error.trim() ? apiError.error : null;
  if (structured) return /rate[_ -]?limit|\b429\b/i.test(structured);
  return /rate[_ -]?limit|\bHTTP 429\b|\bhit your\b[^\n]{0,40}\blimit\b|usage limit/i.test(String(apiError.message ?? ''));
}

// Whether the bound worker of `record` is provably dead. Safe by construction: a live worker is never reported dead.
// Dead needs all of: an API error as the worker's last assistant entry; a transcript quiet for DEAD_WORKER_QUIET_MS;
// a dispatching session that is not the current one, or whose Agent call already returned.
export function deadWorkerEvidence({ root, record, currentSessionId = null, transcriptPath = null, now = Date.now() }) {
  if (record?.status !== 'bound' || !record.agent_id) return null;
  if ((!currentSessionId || record.session_id === currentSessionId) && !record.agent_returned_at) return null;
  const path = workerTranscriptPath({ root, sessionId: record.session_id, agentId: record.agent_id, transcriptPath });
  const error = path && transcriptApiError(path);
  if (!error) return null;
  let quiet;
  try { quiet = now - statSync(path).mtimeMs; } catch { return null; }
  if (quiet <= DEAD_WORKER_QUIET_MS) return null;
  return { reason: `Worker ended on an API error: ${clipText(error.message, 300)}`, message: error.message, transcript: path, ...(usageLimitError(error) ? { usage_limit: true } : {}) };
}

const readStateSync = (root) => { try { return JSON.parse(readFileSync(join(sessionOf(root), 'runtime/orchestrator/state.json'), 'utf8')); } catch { return null; } };

// The dead worker (record and evidence) of the stage the workflow state records as running, or null.
// The execution id of a stage left `running` by a launch whose worker never started: no agent bound and no dispatch record names it.
export function unboundExecutionOfStage({ root, state = readStateSync(root), stage }) {
  const entry = state?.stages?.[stage];
  if (!entry || entry.status !== 'running' || !entry.native_managed || entry.native_agent_id || entry.result_ref || !SAFE_ID.test(entry.execution_id || '')) return null;
  return readRecords(root).some((item) => item.execution_id === entry.execution_id) ? null : entry.execution_id;
}

export function deadWorkerOfStage({ root, state = readStateSync(root), stage, parentSessionId = state?.orchestrator_session_id, currentSessionId = null, transcriptPath = null, now }) {
  const entry = state?.stages?.[stage];
  if (!entry || entry.status !== 'running' || !entry.native_managed || entry.result_ref || !SAFE_ID.test(entry.execution_id || '')) return null;
  const record = readRecords(root).find((item) => item.execution_id === entry.execution_id && item.status === 'bound'
    && (!parentSessionId || item.session_id === parentSessionId) && item.agent_id === entry.native_agent_id);
  const evidence = record && deadWorkerEvidence({ root, record, currentSessionId, transcriptPath, now });
  return evidence ? { record, ...evidence } : null;
}

// The envelope Harness recorded for the running stage's current execution, or null. When the host ran the stage Agent in the
// background, its result was only "launched" and the completion notice carries the worker's raw JSON: this is the result to follow.
export function recordedEnvelopeOfStage({ root, state = readStateSync(root), stage }) {
  const entry = state?.stages?.[stage];
  if (!entry || entry.status !== 'running' || !entry.native_managed || !SAFE_ID.test(entry.execution_id || '')) return null;
  const records = readRecords(root).filter((item) => item.execution_id === entry.execution_id);
  if (records.some((item) => item.status === 'bound' || item.status === 'dispatched' || item.status === 'paused_limit')) return null;
  const latest = records.filter((item) => item.envelope).sort((a, b) => String(b.updated_at || '').localeCompare(String(a.updated_at || '')))[0];
  return latest ? { ...latest.envelope, agent_id: latest.agent_id } : null;
}

export const WORKER_USAGE_LIMIT = 'WORKER_USAGE_LIMIT';
export const workerUsageLimitEnvelope = (record, message) => ({ status: 'paused', code: WORKER_USAGE_LIMIT, stage_id: record.stage_id, execution_id: record.execution_id, agent_id: record.agent_id, error: clipText(message, 400),
  next: 'When the usage limit has reset, run node .harness/scripts/harness.mjs next: it continues this same worker.' });

// Pauses the worker on a usage limit: the execution stays, the record waits as paused_limit until `next` continues the same worker.
async function pauseWorkerOnUsageLimit(root, record, message, { directory = STAGE_DISPATCH_DIRECTORY } = {}) {
  const envelope = workerUsageLimitEnvelope(record, message);
  await writeRecord(root, { ...record, status: 'paused_limit', paused_at: new Date().toISOString(), paused_message: clipText(message, 400), envelope }, directory);
  return envelope;
}

export const workerApiErrorEnvelope =(record, message) => ({ status: 'error', code: WORKER_API_ERROR, stage_id: record.stage_id, execution_id: record.execution_id, error: clipText(message, 400), next: DISPATCH_AGAIN });

// Fails the worker's execution through the existing fail path and records the dispatch as failed with the envelope.
// `keepOnError` leaves the record bound when the fail path refused (admission then keeps today's refusal) and returns null.
async function failWorkerOnApiError(root, record, message, { keepOnError = false, directory = STAGE_DISPATCH_DIRECTORY } = {}) {
  const failed = runNative(root, ['fail', '--execution-id', record.execution_id, '--reason', `Worker ended on an API error: ${clipText(message, 300).replace(/\s+/g, ' ')}`]);
  if (failed.status !== 0 && keepOnError) return null;
  const envelope = workerApiErrorEnvelope(record, message);
  await writeRecord(root, { ...record, status: 'failed', envelope, ...(failed.status === 0 ? {} : { fail_error: explain(failed) }) }, directory);
  return envelope;
}

// ---- compact refusal text -------------------------------------------------------------------------------------------------

export function explain(run) {
  const payload = run.err?.error ? run.err : run.out;
  if (payload?.error && payload.code) return `${payload.error} (${payload.code}). ${payload.why || ''}${payload.next?.length ? ` Next: ${[payload.next].flat().join(' | ')}` : ''}${payload.user_decision ? ` Decision: ${payload.user_decision}` : ''}`.trim();
  if (payload) return JSON.stringify(payload);
  return `The stage command failed${run.error ? `: ${run.error.message}` : ''}${run.stderr ? `: ${run.stderr.trim().slice(-600)}` : ''}`;
}

// ---- PreToolUse(Agent) --------------------------------------------------------------------------------------------------

export { inlineSchema };

// The worker starts with its GUIDE, input and schema in the prompt (see stage-assignment.mjs).
const workerPrompt = (root, launched) => buildAssignment(root, launched, { provider: 'claude-code' });

// -> null (not a stage dispatch) | { deny: reason } | { updatedInput }
// `harness-execution: <id>` names an execution `harness.mjs next` already launched: bind this Agent call to it, never launch.
export const EXECUTION_TOKEN = /^\s*harness-execution:[ \t]*([A-Za-z0-9][A-Za-z0-9._-]*)\s*$/;

async function admitExecutionToken(event, executionId) {
  const tool = event.tool_input || {};
  if (event.agent_id) return { deny: 'Only the main orchestrator starts stage workers.' };
  const root = typeof event.cwd === 'string' ? event.cwd : process.cwd();
  if (!isHarnessWorktree(root)) return { deny: `Nothing was started: ${root} is not a Harness workflow worktree. Change to the workflow worktree first.` };
  let launched;
  try { launched = JSON.parse(readFileSync(nextLaunchPath(root, executionId), 'utf8')); }
  catch { return { deny: `Nothing was started: execution ${executionId} was not launched by \`node .harness/scripts/harness.mjs next\`. Run it and spawn what it returns.` }; }
  let state;
  try { state = JSON.parse(readFileSync(join(sessionOf(root), 'runtime/orchestrator/state.json'), 'utf8')); } catch { state = null; }
  const entry = state?.stages?.[launched.stage_id];
  if (entry?.execution_id !== executionId || entry.status !== 'running') return { deny: `Nothing was started: execution ${executionId} is no longer running. Run \`node .harness/scripts/harness.mjs next\`.` };
  if (entry.native_agent_id) return { deny: `Nothing was started: execution ${executionId} already has its worker. Run \`node .harness/scripts/harness.mjs next\`.` };
  if (launched.binding?.provider !== 'claude-code' || typeof launched.agent_profile !== 'string') return { deny: 'Nothing was started: the stage binding does not belong to Claude Code.' };
  try {
    await writeRecord(root, { schema_version: 1, tool_use_id: event.tool_use_id, session_id: event.session_id, stage_id: launched.stage_id, execution_id: executionId, agent_profile: launched.agent_profile, status: 'dispatched', repairs: 0 });
  } catch (error) { return { deny: `Nothing was started: the dispatch could not be recorded: ${error.message}` }; }
  const effort = ['low', 'medium', 'high', 'xhigh', 'max'].includes(launched.binding.reasoning_effort) ? { effort: launched.binding.reasoning_effort } : {};
  const { resume, fork, fork_context, ...kept } = tool;
  let prompt;
  try { prompt = workerPrompt(root, launched); } catch (error) { return { deny: `Nothing was started: the worker assignment could not be read: ${error.message}` }; }
  return { updatedInput: { ...kept, description: kept.description || launched.stage_id, subagent_type: launched.agent_profile, ...(launched.binding.model ? { model: launched.binding.model } : {}), ...effort, run_in_background: false, prompt } };
}

export async function admitStageDispatch(event) {
  const tool = event.tool_input || {};
  const token = typeof tool.prompt === 'string' ? EXECUTION_TOKEN.exec(tool.prompt) : null;
  if (token) return admitExecutionToken(event, token[1]);
  let call;
  try { call = parseStageCall(tool.prompt); } catch (error) { return { deny: `Stage dispatch refused: ${error.message}` }; }
  if (!call) return null;
  if (event.agent_id) return { deny: 'Only the main orchestrator dispatches stages.' };
  const root = typeof event.cwd === 'string' ? event.cwd : process.cwd();
  if (!isHarnessWorktree(root)) return { deny: `Stage dispatch refused: ${root} is not a Harness workflow worktree with the installed stage runner. Change to the workflow worktree first.` };
  // A worker that ended on an API error left its stage `running`: the runner fails it and launches the stage again in this call.
  let launchArgs = call.args;
  const dead = call.stage && !call.args.includes('--take-over') ? deadWorkerOfStage({ root, stage: call.stage, currentSessionId: event.session_id, transcriptPath: event.transcript_path }) : null;
  if (dead) {
    if (dead.usage_limit) {
      const paused = await pauseWorkerOnUsageLimit(root, dead.record, dead.message);
      return { deny: `The worker is paused on a usage limit, not failed. ${paused.next}` };
    }
    if (await failWorkerOnApiError(root, dead.record, dead.message, { keepOnError: true }) && !launchArgs.includes('--feedback')) launchArgs = [...launchArgs, '--feedback', DEAD_WORKER_FEEDBACK];
  }
  // A launch that never got its worker (no agent bound, no dispatch record) left the stage `running` with nobody on it:
  // the runner fails that empty execution and launches the stage again in this call, so this Agent call becomes its worker.
  const orphan = call.stage && !dead ? unboundExecutionOfStage({ root, stage: call.stage }) : null;
  if (orphan) {
    const failed = runNative(root, ['fail', '--execution-id', orphan, '--reason', 'The stage was launched but no worker was ever started for it']);
    if (failed.status !== 0) return { deny: `Nothing was started: execution ${orphan} of ${call.stage} is running with no worker and could not be failed (${explain(failed)}). Run \`node .harness/scripts/harness-native-stage.mjs fail --execution-id ${orphan} --reason 'no worker was started'\` in the workflow worktree, then dispatch \`harness-stage: ${call.stage}\` again.` };
  }
  const launch = runNative(root, ['launch', ...launchArgs]);
  if (launch.status !== 0 || !launch.out) return { deny: `Nothing was started. ${explain(launch)}` };
  const launched = launch.out;
  if (launched.status !== 'launched') return { deny: `Nothing was started. ${JSON.stringify(launched)}` };
  const failLaunch = (reason) => { runNative(root, ['fail', '--execution-id', launched.execution_id, '--reason', reason]); return { deny: `Nothing was started: ${reason}` }; };
  if (launched.binding?.provider !== 'claude-code' || typeof launched.agent_profile !== 'string') return failLaunch('The stage binding does not belong to Claude Code.');
  try {
    await writeRecord(root, { schema_version: 1, tool_use_id: event.tool_use_id, session_id: event.session_id, stage_id: launched.stage_id, execution_id: launched.execution_id, agent_profile: launched.agent_profile, status: 'dispatched', repairs: 0 });
  } catch (error) { return failLaunch(`The stage dispatch could not be recorded: ${error.message}`); }
  const effort = ['low', 'medium', 'high', 'xhigh', 'max'].includes(launched.binding.reasoning_effort) ? { effort: launched.binding.reasoning_effort } : {};
  const { resume, fork, fork_context, ...kept } = tool;
  let prompt;
  try { prompt = workerPrompt(root, launched); } catch (error) { return failLaunch(`The worker assignment could not be read: ${error.message}`); }
  return { updatedInput: { ...kept, description: kept.description || launched.stage_id, subagent_type: launched.agent_profile, ...(launched.binding.model ? { model: launched.binding.model } : {}), ...effort, run_in_background: false, prompt } };
}

// True while the workflow still runs the tactical-data execution of this review handoff, with the same worker bound.
async function isActiveHandoff(root, handoff) {
  const statePath = join(sessionOf(root), 'runtime/orchestrator/state.json');
  const flowPath = join(sessionOf(root), 'runtime/orchestrator/workflow.json');
  let state;
  try { const flow = JSON.parse(await readFile(flowPath, 'utf8')); state = flow.state || flow; }
  catch (error) { if (error.code !== 'ENOENT') throw error; state = JSON.parse(await readFile(statePath, 'utf8')); }
  const entry = state.stages?.['interface'];
  return state.current_stage === 'interface' && entry?.status === 'running' && entry.execution_id === handoff.execution_id && entry.native_agent_id === handoff.agent_id;
}

// Continue the same stopped tactical-data worker only after the independent reviewer returned a current revision finding.
// This preserves its draft directory and native execution; the host still supplies the actual reviewer result via the hook.
export async function admitContractReviewResume(event) {
  const tool = event.tool_input || {};
  if (typeof tool.prompt !== 'string' || !/^\s*harness-contract-resume\s*$/.test(tool.prompt)) return null;
  const root = typeof event.cwd === 'string' ? event.cwd : process.cwd();
  if (event.agent_id || tool.fork || tool.fork_context || tool.run_in_background || !SAFE_ID.test(tool.resume || '')) return { deny: 'Only the main orchestrator can resume the original tactical-data worker after a contract review.' };
  const previous = readRecords(root).find((item) => item.status === 'contract_review_handoff' && item.session_id === event.session_id && item.agent_id === tool.resume);
  if (!previous) return { deny: 'No matching tactical-data review handoff exists for this worker.' };
  if (!(await isActiveHandoff(root, previous))) return { deny: 'The tactical-data execution is no longer the active review handoff.' };
  const { findExecutionInput } = await import('./execution-input.mjs');
  const { input } = await findExecutionInput(root, previous.execution_id);
  const { tacticalContractReview } = await import('./tactical-contract-review.mjs');
  const { planSetIdOf } = await import('./execution-input.mjs');
  const review = await tacticalContractReview({ root, planSetId: await planSetIdOf(input), executionId: previous.execution_id });
  if (review.reason !== 'REVISE') return { deny: 'Resume requires a current independent review with actionable findings; if the review passed, finish the existing execution instead.' };
  const record = { ...previous, tool_use_id: event.tool_use_id, status: 'bound', repairs: 0 };
  delete record.envelope;
  await writeRecord(root, { ...previous, status: 'continued' });
  await writeRecord(root, record);
  const prompt = `The independent tactical contract reviewer returned these current findings: ${JSON.stringify(review.findings)}. Repair only tactical-data's own document draft and run a fresh independent review through the main orchestrator. For a finding owned by an earlier stage, return blocked / DEPENDENCY_INCOMPLETE with its owner_stage and dependency_gap. Reply with the complete stage result JSON.`;
  return { updatedInput: { ...tool, subagent_type: previous.agent_profile, resume: previous.agent_id, run_in_background: false, prompt } };
}

// ---- SubagentStart ------------------------------------------------------------------------------------------------------

// Reservations still waiting for a worker. Nothing closes the reservation of an execution that ended or was bound by hand, so the
// stage's own state decides: only its current, running, unbound execution waits.
export function waitingRecords(root, directory, state = readStateSync(root)) {
  return readRecords(root, directory).filter((record) => {
    if (record.status !== 'dispatched') return false;
    const entry = state?.stages?.[record.stage_id];
    return !entry || (entry.execution_id === record.execution_id && entry.status === 'running' && !entry.native_agent_id);
  });
}

// -> null (not a dispatched stage worker) | { additionalContext }
export async function bindStageWorker(event, directory = STAGE_DISPATCH_DIRECTORY) {
  if (event.hook_event_name !== 'SubagentStart' || event.parent_agent_id) return null;
  const root = typeof event.cwd === 'string' ? event.cwd : process.cwd();
  const observedAt = workflowTimingPreference(root).enabled ? new Date().toISOString() : null;
  // A Codex reservation has no session id until its worker binds, so it matches by profile alone.
  const pending = waitingRecords(root, directory).filter((record) => (record.session_id === event.session_id || record.session_id === null) && record.agent_profile === event.agent_type);
  if (!pending.length) return null;
  if (pending.length > 1) throw new Error('More than one stage dispatch is waiting for its worker; dispatch stages one at a time');
  const [record] = pending;
  const bound = runNative(root, ['bind', '--execution-id', record.execution_id, '--agent-id', event.agent_id]);
  if (bound.status !== 0) {
    await writeRecord(root, { ...record, status: 'bind_failed', error: explain(bound) }, directory);
    throw new Error(`Could not bind ${record.execution_id} to ${event.agent_id}: ${explain(bound)}`);
  }
  await writeRecord(root, { ...record, status: 'bound', agent_id: event.agent_id, session_id: event.session_id }, directory);
  recordWorkflowWorkerBoundary(root, event.hook_event_name, record.execution_id, observedAt);
  
  return { record, additionalContext: `Harness: you are the bound worker of stage ${record.stage_id} (execution ${record.execution_id}, agent_id ${event.agent_id}). Run Harness commands from ${root} as: node .harness/scripts/harness-native-command.mjs --root ${root} --execution-id ${record.execution_id} --agent-id ${event.agent_id} -- node .harness/scripts/<command> ... Your final message is your submission (one JSON object). ${SUBAGENT_ADVISORY}` };
}

// Called by `launch` for a Codex worker: the orchestrator spawns it next, and its SubagentStart binds it here.
export async function reserveCodexStageWorker(root, launched) {
  const agent_profile = launched.agent_profile ?? launched.binding?.agent_profile;
  await writeRecord(root, { schema_version: 1, tool_use_id: `codex-${launched.execution_id}`, session_id: null, stage_id: launched.stage_id, execution_id: launched.execution_id, agent_profile, status: 'dispatched', repairs: 0 }, CODEX_STAGE_DISPATCH_DIRECTORY);
  // Two waiting reservations of one profile cannot be told apart by the hook, so the orchestrator must bind this one itself.
  return { ambiguous: waitingRecords(root, CODEX_STAGE_DISPATCH_DIRECTORY).filter((record) => record.agent_profile === agent_profile).length > 1 };
}

const SUBAGENT_ADVISORY = '하위 에이전트(Agent 호출)는 호출한 같은 턴 안에서 끝날 때까지 기다려 결과를 받으세요. run_in_background(기다리지 않고 넘어가는 실행 옵션)는 켜지 마세요. 끝나지 않은 하위 에이전트가 있는 채로 어떤 상태(completed·blocked·failed)든 결과를 제출하면 Harness가 거부하고, 반복되면 SUBAGENT_PENDING(하위 조사 미완료) 오류로 기록합니다.';
const pendingSubagentsReason = (open) => `하위 조사 미완료: 끝나지 않은 하위 에이전트 ${open.length}개(${open.map((item) => `${item.agent_type} ${item.agent_id}`).join(', ')})가 있어 단계 결과를 받을 수 없습니다. 하위 에이전트가 끝나 결과가 도착할 때까지 이 턴에서 기다리고, 받은 결과를 현재 소스와 대조해 반영한 뒤 완성된 단계 결과 JSON 한 개를 마지막 메시지로 다시 제출하세요. 끝낼 수 없다면 하위 에이전트를 기다리지 말고 그 사실을 blocked 또는 failed 결과의 사유에 적어 제출하세요.`;
const submissionStatus = (submission) => { try { const parsed = JSON.parse(submission); return parsed?.status ?? parsed?.result?.status; } catch { return undefined; } };

// ---- SubagentStop -------------------------------------------------------------------------------------------------------

// The worker's one JSON object, from its final message (bare, fenced, or with prose around it).
export function extractSubmission(message) {
  const text = String(message ?? '').trim();
  if (!text) return null;
  const candidates = [text, text.replace(/^```[a-z]*\s*\n/i, '').replace(/\n```\s*$/, '')];
  const open = text.indexOf('{'), close = text.lastIndexOf('}');
  if (open >= 0 && close > open) candidates.push(text.slice(open, close + 1));
  for (const candidate of candidates) {
    try { const parsed = JSON.parse(candidate); if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return candidate; } catch { /* next */ }
  }
  return null;
}


// The repair message that sends an interface or tactical-design worker back to run its own fresh reviewer before finishing again.
async function reviewRepairReason(review, { root, planSetId, mode }) {
  const { reviewStartPlan, reviewStartText } = await import('./review-start-line.mjs');
  // The contract reviewer's documents, scope, ids and output contract are injected at its start; only the count and order are said here.
  const plan = review.agent_profile === 'tactical_contract_reviewer' ? await reviewStartPlan({ root, planSetId, executionId: review.execution_id, mode })
    : { text: reviewStartText({ ruleCheckPending: 1, shardsToStart: [] }) };
  return `Finish refused: the ${review.agent_profile} review of this execution is missing or stale. ${plan.text} Start them yourself (the main session cannot), each with workspace_root, plan_set_id and execution_id ${review.execution_id} only; Harness injects the rest. Wait until they stop; Harness records their JSON. If one returns revise, close the findings your stage owns or return blocked / DEPENDENCY_INCOMPLETE naming the earliest owner. Then reply again with your complete stage result JSON as your final message.`;
}

function repairReason(run) {
  const { out, err } = run;
  if (out?.status === 'format_error') {
    // A missing key says so first, then the value it needs; an allowed-value list is kept whole so the worker never guesses past it.
    const errors = formatErrorsText(out.errors);
    return `Harness rejected your final message (format_error): ${errors}. Schema: ${out.schema_path}. Fix only these and reply again with the whole corrected JSON object as your final message.`;
  }
  if (out?.status === 'gate_error') {
    const errors = gateErrorsText(out);
    const others = additionalRejectionsText(out);
    return `Harness gate ${out.gate} rejected your result: ${errors}. Instruction: ${clipText(out.instruction, 900)}${others ? ` ${others}` : ''} The persisted rejection is in ${out.feedback_path}; read it, correct only what it names (documents under document_draft_root and the result), and reply again with the whole corrected JSON object as your final message. If an error names an earlier owner_stage, return blocked / DEPENDENCY_INCOMPLETE with result.owner_stage and result.dependency_gap instead.`;
  }
  if (out?.status === 'output_missing') return 'Harness found no recorded result. Reply with the one JSON object that matches your schema as your whole final message.';
  const steps = [err?.next].flat().filter(Boolean).filter((step) => !/^Send this|^Then run the same finish|^Then run again|finish --execution-id/.test(step));
  return `Harness refused your result (${err?.code}): ${err?.error}. ${err?.why || ''}${steps.length ? ` Do this yourself: ${steps.join(' ')}` : ''} Then reply again with the whole result JSON object as your final message.`;
}

const repairable = (run) => ['format_error', 'gate_error', 'output_missing'].includes(run.out?.status) || (run.status !== 0 && WORKER_REPAIRABLE.has(run.err?.code));

export async function envelopeOf(run, record) {
  const { stageEnvelope } = await import('./stage-cli.mjs');
  const out = run.out;
  if (run.status === 0 && out?.code && out.status) return stageEnvelope({ ...out, stage_id: out.stage_id || record.stage_id });
  if (run.status === 0 && out?.status) {
    return { status: out.status, stage_id: record.stage_id, execution_id: record.execution_id, ...(out.review ? { review: out.review } : {}), ...(out.agent_profile ? { agent_profile: out.agent_profile, binding: out.binding } : {}), next: `${out.status} is a hand-off the orchestrator completes: follow Harness's dispatch.md section "결과 처리" (writer or independent review), then run ${NATIVE} finish --execution-id ${record.execution_id}.` };
  }
  const payload = run.err || out || {};
  // ADR-016 D4: the orchestrator gets the failure class only; the gate detail goes to the failure-detail log.
  const { failureClassOf, logFailureDetail, orchestratorFailure } = await import('./orchestrator-failure.mjs');
  logFailureDetail(record.root || process.cwd(), { stage_id: record.stage_id, execution_id: record.execution_id, code: payload.code || 'HARNESS_ERROR', error: clipText(payload.error || run.stderr || 'finish failed', 400), why: clipText(payload.why, 400) });
  return orchestratorFailure(failureClassOf(payload, { workerRepairable: WORKER_REPAIRABLE }), { status: 'error', stage_id: record.stage_id, execution_id: record.execution_id });
}

// -> null (not a dispatched stage worker) | { block: reason } | { recorded: envelope }
export async function finishStageWorker(event, directory = STAGE_DISPATCH_DIRECTORY) {
  if (event.hook_event_name !== 'SubagentStop') return null;
  const root = typeof event.cwd === 'string' ? event.cwd : process.cwd();
  const observedAt = workflowTimingPreference(root).enabled ? new Date().toISOString() : null;
  const save = (record) => writeRecord(root, record, directory), records = () => readRecords(root, directory);
  let record = records().find((item) => item.agent_id === event.agent_id && item.session_id === event.session_id && item.status === 'bound');
  if (!record) {
    // The host may continue the stopped tactical-data worker by message instead of an Agent resume (its Agent tool has no resume).
    // Its next final message is still the stage's submission: rebind the handoff so the same receive + finish records it.
    const handoff = records().find((item) => item.agent_id === event.agent_id && item.session_id === event.session_id && item.status === 'contract_review_handoff');
    if (!handoff || !(await isActiveHandoff(root, handoff))) return null;
    record = { ...handoff, status: 'bound', repairs: 0 };
    delete record.envelope;
    await save(record);
  }
  recordWorkflowWorkerBoundary(root, event.hook_event_name, record.execution_id, observedAt);
  const repair = async (reason, code, { review = false } = {}) => {
    const [count, cap] = review ? ['review_dispatches', MAX_REVIEW_DISPATCHES] : ['repairs', MAX_WORKER_REPAIRS];
    const used = record[count] || 0;
    if (used >= cap) {
      const envelope = { status: 'repair_exhausted', ...(code ? { code } : {}), stage_id: record.stage_id, execution_id: record.execution_id, error: clipText(reason, 600), next: `The worker could not fix this in ${cap} tries. Run node .harness/scripts/harness.mjs next: it relaunches the stage with this feedback and asks the user after its own cap. Do not edit documents, fail the execution or record completion yourself.` };
      await save({ ...record, status: 'repair_exhausted', envelope });
      return { recorded: envelope };
    }
    await save({ ...record, [count]: used + 1 });
    recordUnitBoundary(root, event.agent_id);
    return { block: reason };
  };
  let message = event.last_assistant_message || lastAssistantText(event.agent_transcript_path);
  let submission = extractSubmission(message);
  if (!submission) {
    const handback = lastHandbackMessage(event.agent_transcript_path || workerTranscriptPath({ root, sessionId: record.session_id, agentId: event.agent_id, transcriptPath: event.transcript_path }));
    const handed = extractSubmission(handback);
    if (handed) { message = handback; submission = handed; }
  }
  // An API error (usage limit, overload) ended the worker: it cannot answer a repair request, so the execution is failed here.
  const ended = submission ? null : transcriptApiError(event.agent_transcript_path || workerTranscriptPath({ root, sessionId: record.session_id, agentId: event.agent_id, transcriptPath: event.transcript_path })) ?? (API_ERROR_MESSAGE.test(message) ? { message: message.trim() } : null);
  if (ended) return { recorded: usageLimitError(ended) ? await pauseWorkerOnUsageLimit(root, record, ended.message, { directory }) : await failWorkerOnApiError(root, record, ended.message, { directory }) };
  const transcriptOpen = unfinishedTranscriptSubagents({ transcriptPath: event.agent_transcript_path || workerTranscriptPath({ root, sessionId: record.session_id, agentId: event.agent_id, transcriptPath: event.transcript_path }), agentId: event.agent_id });
  const open = [...transcriptOpen];
  if (!submission) return repair(`Your final message holds no JSON object. Reply with exactly one JSON object that matches your schema (schema_path) as your whole final message.${open.length ? ` ${pendingSubagentsReason(open)}` : ''}`, open.length ? SUBAGENT_PENDING : undefined);
  // A sub-agent still running will deliver a result nobody reads, so the worker is sent back whatever its status (completed, blocked or failed):
  // the execution is not finalized while the sub-investigation is incomplete.
  if (open.length) return repair(pendingSubagentsReason(open), SUBAGENT_PENDING);
  const received = runNative(root, ['receive', '--execution-id', record.execution_id, '--agent-id', event.agent_id], { input: submission });
  if (received.status !== 0) {
    // A schema refusal is the worker's to fix: block its stop and send it the exact errors, so the same worker rewrites its JSON.
    const refusal = [received.out, received.err].find((item) => item?.code === 'FORMAT_ERROR' || item?.status === 'format_error');
    if (refusal) return repair(`Harness refused your final JSON because it does not match your schema (${refusal.schema_path || 'schema_path'}): ${clipText(refusal.errors_text || JSON.stringify(refusal.errors || refusal.error || ''), 1500)}. Reply with the whole corrected JSON object as your final message.`, 'FORMAT_ERROR');
    const envelope = await envelopeOf(received, record);
    await save({ ...record, status: 'failed', envelope });
    return { recorded: envelope };
  }
  const finished = runNative(root, ['finish', '--execution-id', record.execution_id]);
  if (directory === STAGE_DISPATCH_DIRECTORY && ((canonicalStageId(record.stage_id) === 'interface' && finished.out?.gate === 'tactical_contract_review') || (canonicalStageId(record.stage_id) === 'tactical-design' && finished.out?.gate === 'tactical_design_review')) && finished.out?.status === 'gate_error' && ['MISSING', 'STALE', 'INVALID', 'UNVERIFIED', 'INCOMPLETE'].includes(finished.out.errors?.[0]?.reason)) {
    const { findExecutionInput, planSetIdOf } = await import('./execution-input.mjs');
    const { input } = await findExecutionInput(root, record.execution_id);
    const planSetId = await planSetIdOf(input);
    const { resolveSkillBinding } = await import('./stage-runtime.mjs');
    const binding = await resolveSkillBinding({ root, skill: 'tactical-contract-review', executionProvider: 'claude-code' });
    const design = canonicalStageId(record.stage_id) === 'tactical-design';
    const { tacticalReviewAssignment } = await import('./tactical-contract-review.mjs');
    const assignment = await tacticalReviewAssignment({ root, planSetId, executionId: record.execution_id, mode: design ? 'design' : 'interface' });
    const envelope = { status: 'review_dispatch_required', code: 'REVIEW_REQUIRED', stage_id: record.stage_id, execution_id: record.execution_id, review: { agent_profile: 'tactical_contract_reviewer', workspace_root: root, plan_set_id: planSetId, execution_id: record.execution_id, documents: assignment.documents, scope: assignment.scope, required_ids: assignment.required_ids, requirement_ids: assignment.requirement_ids, output_contract: assignment.output_contract }, binding,
      next: `Dispatch the fresh tactical_contract_reviewer with the supplied binding and review context. Harness injects the assignment (documents, scope, required ids) into the reviewer when it starts, so its prompt needs only workspace_root, plan_set_id and execution_id. harness-contract-review.mjs is not the tactical review path. After it stops, run ${NATIVE} finish --execution-id ${record.execution_id}. If it reports REVISE, resume the original worker using Agent resume=${record.agent_id} with prompt harness-contract-resume; where the Agent tool has no resume, send the original worker (agent ${record.agent_id}) the message "harness-contract-resume: reply again with your complete stage result JSON as your final message" instead. Harness records that final message and returns the review findings to the worker itself. Do not modify its draft, relay findings, or run receive or finish for it yourself. ${assignment.output_contract}` };
    // E2E 2026-12-09 finding 25: the D9 tool lock lets the orchestrator spawn only what `next` named, so the review is not
    // handed to it; the still-running worker is sent back to dispatch the fresh reviewer itself and submit again.
    return repair(await reviewRepairReason(envelope.review, { root, planSetId, mode: design ? 'design' : 'interface' }), undefined, { review: true });
  }
  if (directory === STAGE_DISPATCH_DIRECTORY && canonicalStageId(record.stage_id) === 'interface' && finished.out?.status === 'gate_error' && finished.out.gate === 'design_consistency_check' && ['MISSING', 'STALE', 'INVALID', 'UNVERIFIED'].includes(finished.out.errors?.[0]?.reason)) {
    const { findExecutionInput, planSetIdOf } = await import('./execution-input.mjs');
    const { input } = await findExecutionInput(root, record.execution_id);
    const planSetId = await planSetIdOf(input);
    const { resolveSkillBinding } = await import('./stage-runtime.mjs');
    const binding = await resolveSkillBinding({ root, skill: 'design-consistency-review', executionProvider: 'claude-code' });
    const { designConsistencyReviewDocuments } = await import('./tactical-contract-review.mjs');
    const documents = await designConsistencyReviewDocuments({ root, planSetId, executionId: record.execution_id });
    const envelope = { status: 'review_dispatch_required', code: 'REVIEW_REQUIRED', stage_id: record.stage_id, execution_id: record.execution_id, review: { agent_profile: 'design_consistency_reviewer', workspace_root: root, plan_set_id: planSetId, execution_id: record.execution_id, binding, documents, output_contract: 'Reply with exactly one JSON object as your final message, no prose, no code fence: {"conflicts":[...]} as specified by the design-consistency-review GUIDE.' }, next: `Dispatch the fresh design_consistency_reviewer with the supplied binding and review context. Pass it review.documents (the exact absolute paths of this execution's draft documents) and have it read those files, not the canonical docs/ files. After it stops, run ${NATIVE} finish --execution-id ${record.execution_id}.` };
    // E2E 2026-12-09 finding 25: the D9 tool lock lets the orchestrator spawn only what `next` named, so the review is not
    // handed to it; the still-running worker is sent back to dispatch the fresh reviewer itself and submit again.
    return repair(await reviewRepairReason(envelope.review, { root, planSetId, mode: 'interface' }), undefined, { review: true });
  }
  // A rule check that is only missing is a review to start, not a mistake of the worker.
  if (finished.out?.gate === 'design_rule_check' && finished.out.errors?.every((item) => item.code === 'DESIGN_RULES_UNCHECKED')) return repair(`${repairReason(finished)} Start the design_consistency_reviewer(s) named there first and wait for them; do not start tactical_contract_reviewer yet.`, undefined, { review: true });
  if (repairable(finished)) return repair(repairReason(finished));
  const envelope = await envelopeOf(finished, record);
  try {
    const usage = transcriptUsage(event.agent_transcript_path || workerTranscriptPath({ root, sessionId: record.session_id, agentId: event.agent_id, transcriptPath: event.transcript_path }));
    if (usage) {
      envelope.usage = usage;
      const usageDir = join(sessionOf(root), 'runtime', 'executions', record.execution_id);
      await mkdir(usageDir, { recursive: true });
      await writeFile(join(usageDir, 'usage.json'), JSON.stringify(usage, null, 2));
    }
  } catch { /* usage is advisory */ }
  await save({ ...record, status: finished.status === 0 && envelope.code ? 'finished' : finished.status === 0 ? 'handoff' : 'failed', envelope });
  return { recorded: envelope };
}

// ---- PostToolUse(Agent) --------------------------------------------------------------------------------------------------

// -> null (not a stage dispatch) | the Agent tool response with the envelope as its text
export async function stageResultOutput(event) {
  const root = typeof event.cwd === 'string' ? event.cwd : process.cwd();
  if (!SAFE_ID.test(event.tool_use_id || '') || !existsSync(join(sessionOf(root), recordRef(event.tool_use_id)))) return null;
  let record = JSON.parse(await readFile(join(sessionOf(root), recordRef(event.tool_use_id)), 'utf8'));
  if (!record.envelope && record.status === 'bound') {
    // The Agent call returned without a recorded result: an API error as the worker's last entry fails it now; any other end is noted
    // so that the next dispatch of the stage can tell that this call is over.
    const path = workerTranscriptPath({ root, sessionId: record.session_id, agentId: record.agent_id, transcriptPath: event.transcript_path });
    const ended = path && transcriptApiError(path);
    if (ended && usageLimitError(ended)) record = { ...record, envelope: await pauseWorkerOnUsageLimit(root, record, ended.message), status: 'paused_limit' };
    else if (ended) record = { ...record, envelope: await failWorkerOnApiError(root, record, ended.message), status: 'failed' };
    else await writeRecord(root, record = { ...record, agent_returned_at: new Date().toISOString() });
  }
  const envelope = record.envelope || { status: 'no_result', stage_id: record.stage_id, execution_id: record.execution_id, error: record.error || 'The worker ended without a recorded result.', next: `Check ${NATIVE} inspect --execution-id ${record.execution_id}. If the worker is gone and recorded nothing: ${NATIVE} fail --execution-id ${record.execution_id} --reason '<cause>', then dispatch the stage again with --feedback.` };
  return { ...(event.tool_response && typeof event.tool_response === 'object' ? event.tool_response : {}), content: [{ type: 'text', text: JSON.stringify(envelope) }] };
}

export const claimKey = (event, root = null) => {
  const active = root ? readRecords(root).find((item) => item.status === 'bound' && item.agent_id === event.agent_id && item.session_id === event.session_id) : null;
  return `${event.hook_event_name}-${event.agent_id}-${active?.tool_use_id || 'initial'}-${createHash('sha256').update(String(event.last_assistant_message ?? '')).digest('hex').slice(0, 8)}`;
};

// A stage hook that threw is a Harness defect, not the worker's mistake: record it on the bound dispatch so `next` stops instead of relaunching.
export async function recordHookError(event, error, directory = STAGE_DISPATCH_DIRECTORY) {
  const root = typeof event.cwd === 'string' ? event.cwd : process.cwd();
  const record = readRecords(root, directory).find((item) => item.agent_id === event.agent_id && item.session_id === event.session_id && ['bound', 'contract_review_handoff'].includes(item.status));
  if (!record) return null;
  const envelope = { status: 'harness_error', code: 'HARNESS_HOOK_ERROR', stage_id: record.stage_id, execution_id: record.execution_id, error: clipText(String(error?.message || error), 600), next: 'Run node .harness/scripts/harness.mjs next: Harness stops and reports this as a Harness defect.' };
  await writeRecord(root, { ...record, status: 'harness_error', envelope }, directory);
  const { logFailureDetail } = await import('./orchestrator-failure.mjs');
  logFailureDetail(root, { code: 'HARNESS_HOOK_ERROR', stage_id: record.stage_id, execution_id: record.execution_id, error: envelope.error });
  return envelope;
}
