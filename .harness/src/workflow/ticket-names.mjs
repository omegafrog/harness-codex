import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

// Methods a ticket names as code: `Type.someMethod`, `Type.method(` or `someMethod(`. A one-word name counts only after its
// type and before a parenthesis (`Service.evaluate(`), so prose and plain words never count; a ticket's `evaluate` was never checked.
const METHOD = /\b([A-Z]\w+)\.([a-z]\w*[A-Z]\w*)\b|\b([A-Z]\w+)\.([a-z]\w*)\(|\b([a-z][a-z0-9]*[A-Z]\w*)\(/g;
const methodRefs = (text) => [...String(text ?? '').matchAll(METHOD)].map((match) => ({ type: match[1] || match[3] || null, name: match[2] || match[4] || match[5] }));
export const ticketMethodNames = (text) => [...new Set(methodRefs(text).map((ref) => ref.name))];

// Exit status of a whole-word search in source files: 0 found, 1 not found, null when git itself failed. Documents never count as code.
const NOT_SOURCE = [':!docs', ':!.io', ':!.harness', ':!.codex', ':!.claude', ':!*.md'];
function searchSource(root, name, { committed = false, files = [] } = {}) {
  const found = spawnSync('git', ['--no-optional-locks', 'grep', ...(committed ? [] : ['--untracked']), '-qwF', '-e', name, ...(committed ? ['HEAD'] : []), '--', ...files, ...NOT_SOURCE], { cwd: root, stdio: 'ignore' });
  return found.error || (found.status !== 0 && found.status !== 1) ? null : found.status;
}

// Names of the ticket that no source file of `root` holds, uncommitted and new files included.
// A git failure reports nothing: this check must not stop a ticket for a reason of its own.
// A name given with its type must be in a file that declares that type: `evaluate` elsewhere in the code is not
// `RuntimeEvaluationApplicationService.evaluate` (a ticket was integrated without it). A type no source file declares (a
// library type) keeps the whole-word search. Two git calls for all types and names: this runs inside a 10-second hook.
function grepLines(root, args) {
  const found = spawnSync('git', ['--no-optional-locks', 'grep', '--untracked', ...args], { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (found.error || (found.status !== 0 && found.status !== 1)) return null;
  return found.stdout.split('\n').filter(Boolean);
}

export function missingTicketMethods(root, text) {
  const missing = [];
  const typed = new Map();
  for (const ref of methodRefs(text)) if (ref.type) typed.set(ref.type, [...new Set([...(typed.get(ref.type) || []), ref.name])]);
  const all = ticketMethodNames(text);
  if (!all.length) return missing;
  const anywhere = grepLines(root, ['-ohwF', ...all.flatMap((name) => ['-e', name]), '--', ...NOT_SOURCE]);
  if (anywhere === null) return [];
  const seen = new Set(anywhere);
  missing.push(...all.filter((name) => !seen.has(name)));
  const types = [...typed.keys()].filter((type) => /^\w+$/.test(type));
  if (!types.length) return missing;
  const declared = grepLines(root, ['-oE', '-e', `(class|interface|record|enum|object|struct|trait|protocol)[[:space:]]+(${types.join('|')})\\b`, '--', ...NOT_SOURCE]);
  if (declared === null) return [];
  const filesOf = new Map();
  for (const line of declared) {
    const at = line.indexOf(':');
    const type = line.slice(at + 1).trim().split(/\s+/).pop();
    filesOf.set(type, [...new Set([...(filesOf.get(type) || []), line.slice(0, at)])]);
  }
  const files = [...new Set([...filesOf.values()].flat())];
  if (!files.length) return missing;
  const names = [...new Set([...typed.values()].flat())].filter((name) => !missing.includes(name));
  if (!names.length) return missing;
  const held = grepLines(root, ['-owF', ...names.flatMap((name) => ['-e', name]), '--', ...files]);
  if (held === null) return [];
  const has = new Set(held.map((line) => { const at = line.indexOf(':'); return `${line.slice(0, at)}\0${line.slice(at + 1)}`; }));
  for (const [type, list] of typed) {
    const where = filesOf.get(type);
    if (!where) continue;
    for (const name of list) if (!missing.includes(name) && !where.some((file) => has.has(`${file}\0${name}`))) missing.push(name);
  }
  return missing;
}

// Why a missing name may stay missing, judged by the repository and not by the worker's word: this change removed it from HEAD,
// one of `words` is an identifier the source (or the named files) holds, or another ticket of the set names the method too.
export function missingNameSettled({ root, planSetId, planId, name, words = [], files = [] }) {
  if (searchSource(root, name, { committed: true }) === 0) return true;
  return words.filter((word) => word !== name && word !== planId).some((word) => {
    if (/^[A-Za-z_$][\w$]*$/.test(word) && searchSource(root, word, { files }) === 0) return true;
    const other = /^[\w-]+$/.test(word) ? join(root, 'docs/plans', planSetId || '', `${word}.md`) : null;
    return Boolean(other && existsSync(other) && ticketMethodNames(readFileSync(other, 'utf8')).includes(name));
  });
}

// Identifiers and ticket IDs in a note: quoted code, or words no prose uses (inner capital, underscore, hyphen).
export const noteWords = (notes) => [...new Set([...String(notes ?? '').matchAll(/`([\w$-]+)(?:\(\))?`|([A-Za-z_$][\w$]*(?:-[\w$]+)*)/g)]
  .map((match) => match[1] || (/[a-z0-9][A-Z]|_|-/.test(match[2]) ? match[2] : null)).filter(Boolean))];
