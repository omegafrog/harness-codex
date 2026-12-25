// Format notes: a check that only concerns how something is written (an exact word, marker, line shape or citation spelling)
// does not refuse a result. It records a note here instead; reviewers judge content, and the note is only a hint for them.
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { stageExecutionPaths } from './session-output.mjs';

export const FORMAT_NOTES_FILE = 'format-notes.jsonl';

const notesPath = (root, executionId) => `${stageExecutionPaths(root, executionId).directory}/${FORMAT_NOTES_FILE}`;

// notes: [{ gate, code, why, path?, line? }]. Without an execution id the notes are dropped: they never block.
export function recordFormatNotes(root, executionId, notes = []) {
  if (!root || !executionId || !notes.length) return;
  try {
    const path = notesPath(root, executionId);
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    appendFileSync(path, notes.map((note) => JSON.stringify({ at: new Date().toISOString(), ...note })).join('\n') + '\n', { mode: 0o600 });
  } catch { /* a note is advisory */ }
}

export function readFormatNotes(root, executionId) {
  try {
    const path = notesPath(root, executionId);
    if (!existsSync(path)) return [];
    return readFileSync(path, 'utf8').split('\n').filter(Boolean).flatMap((line) => { try { return [JSON.parse(line)]; } catch { return []; } });
  } catch { return []; }
}
