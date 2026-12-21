import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

// Methods a ticket names as code: `Type.someMethod` or `someMethod(`, camelCase only, so prose and plain words never count.
const METHOD = /\b[A-Z]\w+\.([a-z]\w*[A-Z]\w*)\b|\b([a-z][a-z0-9]*[A-Z]\w*)\(/g;
export const ticketMethodNames = (text) => [...new Set([...String(text ?? '').matchAll(METHOD)].map((match) => match[1] || match[2]))];

// Exit status of a whole-word search in source files: 0 found, 1 not found, null when git itself failed. Documents never count as code.
const NOT_SOURCE = [':!docs', ':!.io', ':!.harness', ':!.codex', ':!.claude', ':!*.md'];
function searchSource(root, name, { committed = false, files = [] } = {}) {
  const found = spawnSync('git', ['--no-optional-locks', 'grep', ...(committed ? [] : ['--untracked']), '-qwF', '-e', name, ...(committed ? ['HEAD'] : []), '--', ...files, ...NOT_SOURCE], { cwd: root, stdio: 'ignore' });
  return found.error || (found.status !== 0 && found.status !== 1) ? null : found.status;
}

// Names of the ticket that no source file of `root` holds, uncommitted and new files included.
// A git failure reports nothing: this check must not stop a ticket for a reason of its own.
export function missingTicketMethods(root, text) {
  const missing = [];
  for (const name of ticketMethodNames(text)) {
    const status = searchSource(root, name);
    if (status === null) return [];
    if (status === 1) missing.push(name);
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
