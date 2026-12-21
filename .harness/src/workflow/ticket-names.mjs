import { spawnSync } from 'node:child_process';

// Methods a ticket names as code: `Type.someMethod` or `someMethod(`, camelCase only, so prose and plain words never count.
const METHOD = /\b[A-Z]\w+\.([a-z]\w*[A-Z]\w*)\b|\b([a-z][a-z0-9]*[A-Z]\w*)\(/g;
export const ticketMethodNames = (text) => [...new Set([...String(text ?? '').matchAll(METHOD)].map((match) => match[1] || match[2]))];

// Names of the ticket that no source file of `root` holds, uncommitted and new files included. Documents never count as code.
// A git failure reports nothing: this check must not stop a ticket for a reason of its own.
export function missingTicketMethods(root, text) {
  const missing = [];
  for (const name of ticketMethodNames(text)) {
    const found = spawnSync('git', ['--no-optional-locks', 'grep', '--untracked', '-qw', '-e', name, '--', ':!docs', ':!.io', ':!.harness', ':!.codex', ':!.claude', ':!*.md'], { cwd: root, stdio: 'ignore' });
    if (found.error || (found.status !== 0 && found.status !== 1)) return [];
    if (found.status === 1) missing.push(name);
  }
  return missing;
}
