#!/usr/bin/env node
// The orchestrator's whole loop: `next` says what to do now, `reply` records the user's answer.
//   node .harness/scripts/harness.mjs next
//   node .harness/scripts/harness.mjs reply --text '<verbatim>' (--intent approve|recommended | --choices '<JSON>')
// Each prints one JSON object of kind spawn | ask | wait | recover | done. It composes the existing stage runner
// (launch, answer, bind, finish) and never reads the meaning of the user's words.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PRE_SPEC_STAGES, TACTICAL_DESIGN_STAGES, TACTICAL_IMPLEMENTATION_STAGES, isCurrentStage } from '../src/workflow/worktree-stages.mjs';
import { continuesWithoutApproval } from '../src/workflow/stage-cli.mjs';
import { nextLaunchPath } from '../src/workflow/claude-stage-dispatch.mjs';

const USAGE = "Usage: node .harness/scripts/harness.mjs next | reply --text '<verbatim>' (--intent approve|recommended | --choices '<JSON>') | reply --revise-text '<verbatim>' --revise-stage <stage-id>";
const NATIVE = join(dirname(fileURLToPath(import.meta.url)), 'harness-native-stage.mjs');
const root = process.cwd();
const io = join(root, '.io');
const statePath = join(io, 'runtime/orchestrator/state.json');
const pendingPath = join(io, 'runtime/orchestrator/next-pending.json');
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

function launch(stageId) {
  const run = native(['launch', '--stage-id', stageId]);
  if (!run.ok) return recover('LAUNCH_FAILED', run.out?.message || run.error || `${stageId} could not be launched.`);
  if (run.out.status === 'launched') return launched(run.out);
  return ask({ stage_id: stageId, summary: run.out.message || run.out.summary || '', instruction: run.out.next || null, result: run.out });
}

function ask(pending) {
  writeJson(pendingPath, pending);
  return { kind: 'ask', ...pending };
}

// Codex: the worker's thread is the orchestrator's direct child rollout whose first user message carries the execution token.
async function codexThreadOf(state, entry) {
  const { findCodexChildByToken } = await import('../src/workflow/native-context.mjs');
  return findCodexChildByToken({ root, parentSessionId: state.orchestrator_session_id, since: entry.started_at, token: `harness-execution: ${entry.execution_id}` });
}

function afterFinish(stageId, finished) {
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
    if (readState()?.stages?.[stageId]?.native_agent_id) return { kind: 'wait', execution_id: executionId, stage_id: stageId };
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

async function reply(args) {
  const run = native(['answer', ...args]);
  if (!run.ok) return recover('ANSWER_FAILED', run.out?.message || run.error, 'Ask the user again or run `node .harness/scripts/harness.mjs next`.');
  try { writeFileSync(pendingPath, 'null\n'); } catch { /* none */ }
  if (run.out.status === 'launched') return launched(run.out);
  return next();
}

try {
  const [command, ...args] = process.argv.slice(2);
  let result;
  if (command === 'next' && args.length === 0) result = await next();
  else if (command === 'reply' && (args.includes('--text') || args.includes('--revise-text'))) result = await reply(args);
  else { process.stderr.write(`${USAGE}\n`); process.exit(2); }
  process.stdout.write(`${JSON.stringify(result)}\n`);
} catch (error) {
  process.stdout.write(`${JSON.stringify(recover('INTERNAL', error.message))}\n`);
  process.exit(1);
}
