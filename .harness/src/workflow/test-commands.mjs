import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

// Test commands that ran in this worktree, as workers reported them in result.test_runs. Each worker used to guess how to run
// the tests: one found the way, and the next, minutes later, stopped with "no test environment".
// passed and failed both mean the command runs here; not_runnable means the environment did not let it start.
const LIMIT = 12;
const path = (root) => join(root, '.io/runtime/test-commands.json');
const plain = (command) => String(command ?? '').trim().replace(/\s+/g, ' ');
const runs = (raw) => (Array.isArray(raw?.result?.test_runs) ? raw.result.test_runs : []).filter((run) => plain(run?.command));

export function knownTestCommands(root) {
  try { const known = JSON.parse(readFileSync(path(root), 'utf8')); return Array.isArray(known) ? known.filter((entry) => plain(entry?.command)) : []; } catch { return []; }
}

// Newest first. A command reported as not runnable is dropped: the environment changed since it ran.
export function recordTestCommands({ root, executionId, raw }) {
  const reported = runs(raw);
  if (!reported.length) return;
  const names = new Set(reported.map((run) => plain(run.command)));
  const ran = reported.filter((run) => run.outcome !== 'not_runnable').map((run) => ({ command: plain(run.command), outcome: run.outcome, execution_id: executionId, at: new Date().toISOString() }));
  const next = [...new Map(ran.map((entry) => [entry.command, entry])).values(), ...knownTestCommands(root).filter((entry) => !names.has(plain(entry.command)))].slice(0, LIMIT);
  const target = path(root), temporary = `${target}.${process.pid}.tmp`;
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(temporary, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
  renameSync(temporary, target);
}

// The commands of the `unit-test-cli` row of technology.md: code spans that hold a command line, not a lone path or tool name.
export function documentedTestCommands(technology) {
  const row = String(technology ?? '').split(/\r?\n/).find((line) => /^\|\s*unit-test-cli\s*\|/.test(line)) || '';
  return [...new Set([...row.matchAll(/`([^`]+)`/g)].map((match) => plain(match[1])).filter((command) => command.includes(' ')))];
}

const covers = (ran, command) => plain(ran) === command || plain(ran).startsWith(`${command} `);
// Documented commands that nobody has yet shown to run in this worktree.
export function unknownTestCommands(root, commands) {
  const known = knownTestCommands(root);
  return commands.filter((command) => !known.some((entry) => covers(entry.command, command)));
}

const reject = (gate, message, instruction) => ({ gate, message, instruction });

// A tactical-code worker that says the environment is missing shows what it tried, the commands known to run here included.
export function environmentBlockRejection({ root, raw }) {
  if (raw?.status !== 'blocked' || raw.code !== 'ENVIRONMENT_UNAVAILABLE') return null;
  const tried = runs(raw);
  const names = new Set(tried.map((run) => plain(run.command)));
  const untried = knownTestCommands(root).filter((entry) => !names.has(plain(entry.command))).map((entry) => entry.command);
  if (untried.length) return reject('environment_evidence_check', `These test commands ran in this worktree before and were not tried: ${untried.map((command) => `\`${command}\``).join(', ')}`,
    'Run each of them now and report it in result.test_runs. When one runs, continue the ticket with it; the environment is not missing.');
  if (!tried.some((run) => run.outcome === 'not_runnable' && plain(run.notes))) return reject('environment_evidence_check', 'result.test_runs names no command that could not run, with the error in notes',
    'A missing global tool is not a missing environment. Read .harness/agents/EXEC.md, look for the project\'s own environment (a .venv, node_modules, a build wrapper, the lock and dependency files) and prepare what the project declares. Continue the ticket when a command runs. Return blocked/ENVIRONMENT_UNAVAILABLE only when none can, with each command you tried, outcome not_runnable and its error in notes.');
  return null;
}

// Tickets copy the test commands of technology.md, so the interface stage runs them once before it hands them on.
// A command that already ran in this worktree is not run again. Extra arguments may narrow the run. A project without runnable code yet says so in notes.
export function documentedCommandRejection({ technology, raw, root = null }) {
  if (raw?.status !== 'completed' || raw.code !== 'OK') return null;
  const tried = runs(raw);
  const documented = documentedTestCommands(technology);
  const open = (root ? unknownTestCommands(root, documented) : documented).filter((command) => !tried.some((run) => covers(run.command, command) && (run.outcome !== 'not_runnable' || plain(run.notes))));
  if (!open.length) return null;
  return reject('test_command_check', `The unit-test-cli row of technology.md holds commands not shown to run here: ${open.map((command) => `\`${command}\``).join(', ')}`,
    'Run each one in the workspace exactly as written; arguments that narrow it to one test may follow. When it cannot start, replace it in technology.md and .harness/agents/EXEC.md with a command that does. Report every command in result.test_runs with outcome passed, failed or not_runnable. Keep a not_runnable command only when the code or infrastructure it needs does not exist yet, and say which in notes.');
}
