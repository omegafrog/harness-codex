import { statSync } from 'node:fs';
import { join } from 'node:path';

export const MAX_WORKER_REPAIRS = 3;
export const DEAD_WORKER_QUIET_MS = 60 * 1000;
export const DEAD_WORKER_FEEDBACK = 'The previous worker of this stage ended on an API error (for example a usage limit) and recorded no result. Continue from the committed documents and the previous input, and keep any answers already given.';

// Feedback for the relaunched worker: why the previous one failed, plus its own original task feedback so a correction task is not lost.
export function workerFailureFeedback({ failure, original }) {
  const task = typeof original === 'string' && original ? `\n\nThe previous attempt's own task feedback (still to do):\n${original.slice(0, 4000)}` : '';
  if (failure?.rejected_result) return `The previous worker's final result was refused by Harness and nothing was recorded.${failure.rejected_result.errors ? ` Refusal: ${String(failure.rejected_result.errors).replace(/\s+/g, ' ').slice(0, 1500)}` : ''} Return one JSON object that matches your stage schema exactly (the envelope with schema_version, skill, status, code, result), as your final message.${task}`;
  return `${DEAD_WORKER_FEEDBACK}${task}`;
}
export const nextLaunchPath = (root, executionId) => join(root, '.io', 'runtime/next-launch', `${executionId}.json`);

export function workerTranscriptQuiet(path) {
  try { return Date.now() - statSync(path).mtimeMs > DEAD_WORKER_QUIET_MS; } catch { return false; }
}

export const MAX_TURN_ENDED_NUDGES = 2;
const clip = (text, max) => String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
export const turnEndedFeedback = (lastMessage) => `The previous worker of this stage ended its turn without submitting a result${lastMessage ? ` (its last message: "${clip(lastMessage, 600)}")` : ''}. Do the stage's work to the end and finish only by submitting the result; never end the turn to report progress.`;
export function turnEndedNudgeText({ lastMessage, why }) {
  return `Your turn ended without submitting a result. Your last message was: "${clip(lastMessage, 600)}"\n\nreceive could not read a result from it (${clip(why, 400)}).\n\nDo not end your turn to report progress or findings. Continue the stage from the assignment (fix what the last command reported if it is within this stage's authority), and end only by submitting one JSON result to receive_command.\n`;
}
// Returns the next nudge number (1-based), or 0 when the nudges of this execution are used up.
export function nextTurnEndedNudge(count) { return (count || 0) < MAX_TURN_ENDED_NUDGES ? (count || 0) + 1 : 0; }
// The same worker keeps its context, so it is continued as long as each turn changed the workspace documents; turns without a
// change count against MAX_TURN_ENDED_NUDGES. `total` bounds one execution. null when it must not be nudged again.
export const MAX_TURN_ENDED_NUDGES_TOTAL = 12;
export function turnEndedNudgeRecord(previous, signature) {
  const total = (previous?.total ?? previous?.count ?? 0) + 1;
  const progressed = Boolean(previous?.signature) && previous.signature !== signature;
  const count = nextTurnEndedNudge(progressed ? 0 : previous?.count);
  return count && total <= MAX_TURN_ENDED_NUDGES_TOTAL ? { count, total, signature } : null;
}
