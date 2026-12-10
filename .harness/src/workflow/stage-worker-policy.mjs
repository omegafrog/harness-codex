import { statSync } from 'node:fs';
import { join } from 'node:path';

export const MAX_WORKER_REPAIRS = 3;
export const DEAD_WORKER_QUIET_MS = 60 * 1000;
export const DEAD_WORKER_FEEDBACK = 'The previous worker of this stage ended on an API error (for example a usage limit) and recorded no result. Continue from the committed documents and the previous input, and keep any answers already given.';
export const nextLaunchPath = (root, executionId) => join(root, '.io', 'runtime/next-launch', `${executionId}.json`);

export function workerTranscriptQuiet(path) {
  try { return Date.now() - statSync(path).mtimeMs > DEAD_WORKER_QUIET_MS; } catch { return false; }
}
