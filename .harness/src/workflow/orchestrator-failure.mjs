// ADR-016 D4: an orchestrator-facing failure carries only a class and a short next step. Gate codes and messages
// stay in the worker feedback file and in the failure-detail log.
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

// Finish refusals the stage worker repairs itself (it writes the missing evidence and resubmits).
export const WORKER_REPAIRABLE = new Set(['DOMAIN_SYNC_MISSING', 'RESULT_REJECTED']);
export const FAILURE_CLASS = Object.freeze({ WORKER_RETURN: 'worker_return', RUNNER_RECOVER: 'runner_recover', USER_DECISION: 'user_decision' });

const HARNESS = 'node .harness/scripts/harness.mjs';
export const FAILURE_NEXT = Object.freeze({
  worker_return: `Run \`${HARNESS} next\`; Harness returns the finding or submission instructions to the worker.`,
  runner_recover: `Run \`${HARNESS} next\` again.`,
  user_decision: `Ask the user with AskUserQuestion, then run \`${HARNESS} reply --text '<verbatim>'\`.`,
});

const WORKER_STATUSES = new Set(['gate_error', 'format_error', 'output_missing', 'submission']);

export function failureClassOf(payload = {}, { workerRepairable = new Set() } = {}) {
  if (WORKER_STATUSES.has(payload.status) || workerRepairable.has(payload.code) || payload.runner_owned === true) return FAILURE_CLASS.WORKER_RETURN;
  // `user_decision` is also used by runner diagnostics to describe recovery
  // instructions. Only an actual action_required stage result is a user ask.
  if (payload.status === 'action_required' && payload.user_decision) return FAILURE_CLASS.USER_DECISION;
  return FAILURE_CLASS.RUNNER_RECOVER;
}

export function logFailureDetail(root, detail) {
  try {
    const dir = join(root, '.io/runtime/orchestrator');
    mkdirSync(dir, { recursive: true });
    appendFileSync(join(dir, 'failure-detail.jsonl'), `${JSON.stringify({ at: new Date().toISOString(), ...detail })}\n`);
  } catch { /* logging never fails the caller */ }
}

// The reason of the failure logged last; the same one again means that repeating the command does not help.
export function lastFailure(root) {
  try { return JSON.parse(readFileSync(join(root, '.io/runtime/orchestrator/failure-detail.jsonl'), 'utf8').trimEnd().split('\n').pop()); } catch { return null; }
}

export const orchestratorFailure = (failureClass, fields = {}) => ({ ...fields, failure_class: failureClass, next: FAILURE_NEXT[failureClass] });

// A JavaScript programming error (or an unloadable module) inside Harness: running the same command again fails the same way.
export const isProgrammingError = (error) => error instanceof ReferenceError || error instanceof TypeError || error instanceof SyntaxError || error instanceof RangeError || error?.code === 'ERR_MODULE_NOT_FOUND';

// The user-decision output for such an error. It is not an ask() with a pending question file: nothing is answerable, and a
// stale pending file would have the next `next` replay it instead of failing visibly.
export function harnessDefectAsk(error) {
  const text = `${error?.name || 'Error'}: ${error?.message}`;
  return { kind: 'ask', code: 'HARNESS_DEFECT', failure_class: FAILURE_CLASS.USER_DECISION,
    summary: `Harness 내부 코드 오류로 진행할 수 없습니다. 같은 명령을 다시 실행해도 같은 오류가 나므로 재시도하지 않고 멈췄습니다. Harness를 고친 뒤 다시 진행해야 합니다. 오류: ${text}`,
    instruction: 'Show the summary to the user in Korean and stop. Do not run next again until Harness is fixed.' };
}
