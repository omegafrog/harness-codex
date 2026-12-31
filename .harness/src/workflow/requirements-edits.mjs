// A small change of the written requirements in one step: exact replacements in the draft. A line the user dictated, old and new, is theirs:
// no reviewer has to judge it, and the document with the old line back in place is the one that was reviewed.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { userWordsIn } from './answer-text.mjs';

const squash = (text) => String(text ?? '').replace(/\s+/g, ' ').trim();
const MARK = /^\s*(?:[-*]|\d+\.)\s+/;
export const lineText = (line) => squash(String(line ?? '').replace(MARK, ''));
const pathOf = (root, executionId) => join(root, '.io/runtime/executions', executionId, 'user-edits.json');
const json = (path) => { try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return null; } };

// What the user said in the request this run was started with; '' when it brings none.
export function userRequest(root, executionId) {
  const stored = json(join(root, '.io/runtime/executions', executionId, 'feedback.json')), text = String(stored?.inbound ?? stored?.feedback ?? ''), words = userWordsIn(text);
  return squash(words.length ? words.join('\n') : text);
}

// `edits`: [{ document: 'requirements' | 'review', before, after }]. Applied together or not at all; returns the problems.
export function applyEdits({ files, edits }) {
  if (!Array.isArray(edits) || !edits.length) return ['`edits` is an empty list or none'];
  const texts = Object.fromEntries(Object.entries(files).map(([name, path]) => [name, existsSync(path) ? readFileSync(path, 'utf8') : null])), problems = [];
  edits.forEach(({ document = 'requirements', before, after } = {}, at) => {
    const text = texts[document], name = `edits[${at}]`;
    if (typeof text !== 'string') return problems.push(`${name}: no document "${document}"; use ${Object.keys(files).join(' or ')}`);
    if (typeof before !== 'string' || !before.trim() || typeof after !== 'string') return problems.push(`${name}: needs \`before\` (present text) and \`after\` (new text, "" to remove it)`);
    const found = text.split(before).length - 1;
    if (found !== 1) return problems.push(`${name}: \`before\` stands ${found} times in ${document}${found ? '; add the line above or below it' : ''}: ${before.slice(0, 80)}`);
    texts[document] = text.replace(before, () => after);
  });
  if (!problems.length) for (const [name, path] of Object.entries(files)) if (texts[name] !== null) writeFileSync(path, texts[name]);
  return problems;
}

// Keeps the edits whose old and new line both stand in the user's request.
export function recordUserEdits({ root, executionId, edits }) {
  const request = userRequest(root, executionId), path = pathOf(root, executionId);
  const own = edits.filter(({ document = 'requirements', before, after }) => document === 'requirements' && [before, after].every((text) => !text.trim().includes('\n') && lineText(text) && request.includes(lineText(text))));
  if (!own.length) return 0;
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify([...(json(path) ?? []), ...own.map(({ before, after }) => ({ before: lineText(before), after: lineText(after) }))])}\n`);
  return own.length;
}

// The document as it was before the lines the user dictated, or null when there are none. Checked against the request again: the file alone
// proves nothing. The runner drops the request once the stage is done; then the record of the passed gate stands for it.
export function withoutUserEdits({ root, executionId, text }) {
  const kept = json(pathOf(root, executionId));
  if (!Array.isArray(kept) || !kept.length) return null;
  const request = userRequest(root, executionId), lines = text.split('\n'), passed = !request && existsSync(join(dirname(pathOf(root, executionId)), 'gap-review-accepted.json'));
  for (const { before, after } of [...kept].reverse()) {
    if (!before || !after || !passed && !(request.includes(before) && request.includes(after))) return null;
    const at = lines.flatMap((line, index) => (lineText(line) === after ? [index] : []));
    if (at.length !== 1) return null;
    lines[at[0]] = `${lines[at[0]].match(MARK)?.[0] ?? ''}${before}`;
  }
  return lines.join('\n');
}
