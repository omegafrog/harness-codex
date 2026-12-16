import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, readlinkSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, normalize, relative, sep } from 'node:path';
import { spawnSync } from 'node:child_process';

// Deterministic completion check: every test file and identifier-like test name that the ticket's
// `소유 규칙과 검증` table names must exist. Anything unparseable or ambiguous is skipped, never rejected.

const IDENTIFIER = /^[A-Za-z_$][\w$]*(?:\(\))?$/;

export function namedTests(ticketText) {
  if (/^\s*frontend:\s*true\b/m.test(ticketText)) return [];
  const lines = String(ticketText).split(/\r?\n/);
  const start = lines.findIndex((line) => /^##\s+소유 규칙과 검증\s*$/.test(line));
  if (start < 0) return [];
  const rows = [];
  for (const line of lines.slice(start + 1)) {
    if (/^##\s/.test(line)) break;
    if (/^\s*\|/.test(line)) rows.push(line.trim().replace(/^\||\|$/g, '').split('|').map((cell) => cell.trim()));
  }
  const column = rows[0]?.findIndex((cell) => cell.includes('검증 테스트')) ?? -1;
  if (column < 0) return [];
  const named = [];
  for (const row of rows.slice(1)) {
    if (row.length !== rows[0].length || /^:?-+:?$/.test(row[0])) continue;
    const cell = row[column];
    const parts = [...cell.matchAll(/`([^`\s]+\.[A-Za-z0-9]+)`\s*(?:[—–]|--?)\s*((?:(?!`[^`\s]+\.[A-Za-z0-9]+`)[^;])*)/g)].map((m) => [m[0], m[1], m[2].replace(/<br\s*\/?>.*$/, '')]);
    for (const [, file, rest] of parts) {
      if (/[*?{}[\]<>]/.test(file) || isAbsolute(file) || normalize(file).startsWith('..')) continue;
      const names = [];
      const text = rest.trim().replace(/^[`'"“]|[`'"”]$/g, '');
      if (IDENTIFIER.test(text)) names.push(text.replace(/\(\)$/, ''));
      named.push({ file: normalize(file), names });
    }
  }
  return named;
}

function readAfterCommit(root, file) {
  const path = join(root, file);
  if (existsSync(path)) return readFileSync(path, 'utf8');
  const shown = spawnSync('git', ['show', `HEAD:${file}`], { cwd: root, encoding: 'utf8' });
  return shown.status === 0 ? shown.stdout : null;
}

export function missingTicketTests({ root, planSetId, planId }) {
  const ticketPath = join(root, 'docs/plans', planSetId, `${planId}.md`);
  if (!existsSync(ticketPath)) return [];
  const missing = [];
  for (const { file, names } of namedTests(readFileSync(ticketPath, 'utf8'))) {
    const content = readAfterCommit(root, file);
    if (content === null) { missing.push(`${file} (test file does not exist)`); continue; }
    for (const name of names) if (!content.includes(name)) missing.push(`${file} — ${name} (test not found in the file)`);
  }
  return missing;
}

// The plan declares a narrow public edge, not an executable command. Only explicit
// downstream dependencies get these checks; the static namedTests gate is unchanged.
const PUBLIC_SYMBOL = /^[A-Za-z_$][\w$]*(?:[.#:][A-Za-z_$][\w$]*)+$/;
const SAFE_PATH = /^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*$/;
const ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const ownKeys = (value, expected) => value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).sort().join(',') === expected;
const testPath = (path) => typeof path === 'string' && path.length <= 240 && SAFE_PATH.test(path) && path.split('/').every((part) => part !== '.' && part !== '..') && !/^(?:docs|\.io|\.harness|\.codex|\.claude)(?:\/|$)/.test(path);
const gradleInfo = ({ file, name }) => {
  const split = /^(?:(.+)\/)?src\/test\/(?:java|kotlin)\/(.+)\.(java|kt)$/.exec(file);
  if (!split) return null;
  const [, module = '', source] = split;
  const parts = name.split('.');
  const classAt = parts.lastIndexOf(basename(source));
  if (!/^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*$/.test(name) || classAt < 0 || parts.length - classAt > 2) return null;
  const className = parts.slice(0, classAt + 1).join('.');
  return { className, method: parts[classAt + 1], module };
};
export function validPublicPrerequisite(edge) {
  if (!ownKeys(edge, 'producer,symbol,test') || typeof edge.producer !== 'string' || !ID.test(edge.producer) || typeof edge.symbol !== 'string' || edge.symbol.length > 160 || !PUBLIC_SYMBOL.test(edge.symbol)) return false;
  const test = edge.test;
  if (!ownKeys(test, 'file,name,runner') || !testPath(test.file) || typeof test.name !== 'string' || !test.name.trim() || test.name.length > 200 || /[\u0000-\u001f\u007f]/.test(test.name)) return false;
  return test.runner === 'node-test' && /\.(?:[cm]?js)$/.test(test.file) || test.runner === 'gradle-test' && Boolean(gradleInfo(test));
}

const PATH_OUTSIDE = (path) => path === '..' || path.startsWith('..' + sep) || isAbsolute(path);
function workspaceFile(root, path) {
  try {
    const full = realpathSync(join(root, path));
    return !PATH_OUTSIDE(relative(realpathSync(root), full)) && statSync(full).isFile() ? full : null;
  } catch { return null; }
}
const escapeRegex = (value) => value.replace(/[|\\{}()[\]^$+*?.]/g, '\\$&');
function runPublicTest(root, test) {
  if (!workspaceFile(root, test.file)) return { ok: false, reason: 'test file missing or outside the workspace' };
  let argv, command, matches;
  const options = { cwd: root, encoding: 'utf8', maxBuffer: 2 * 1024 * 1024, timeout: 90000, windowsHide: true };
  if (test.runner === 'node-test') {
    const { NODE_TEST_CONTEXT: _nestedRunner, ...env } = process.env;
    options.env = env;
    command = process.execPath;
    argv = ['--test', '--test-reporter=tap', '--test-name-pattern', '^' + escapeRegex(test.name) + '$', '--', test.file];
    matches = (stdout) => stdout.split(/\r?\n/).some((line) => line.trim().match(/^ok \d+ - (.+)$/)?.[1] === test.name);
  } else {
    const info = gradleInfo(test);
    if (process.platform === 'win32') return { ok: false, reason: 'Gradle executable proof needs a POSIX workspace; use WSL or an equivalent Node proof' };
    const ancestry = info.module ? info.module.split('/') : [];
    let buildRoot;
    while (true) {
      const candidate = ancestry.join('/');
      const wrapper = join(candidate, 'gradlew');
      // Only a committed wrapper with an unchanged worktree copy may run.
      const committed = spawnSync('git', ['show', 'HEAD:' + wrapper], { cwd: root });
      const full = workspaceFile(root, wrapper);
      if (full && committed.status === 0 && committed.stdout.equals(readFileSync(full))) {
        command = full;
        buildRoot = candidate;
        break;
      }
      if (!ancestry.length) return { ok: false, reason: 'an unchanged committed Gradle wrapper was not found' };
      ancestry.pop();
    }
    const module = info.module.slice(buildRoot.length).replace(/^\//, '');
    const task = module ? ':' + module.split('/').join(':') + ':test' : 'test';
    options.cwd = dirname(command);
    argv = ['--offline', '--no-daemon', '--console=plain', task, '--rerun', '--tests', test.name];
    const report = join(info.module ?? '', 'build/test-results/test', 'TEST-' + info.className + '.xml');
    const previous = (() => { try { return statSync(join(root, report), { bigint: true }).mtimeNs; } catch { return null; } })();
    matches = () => {
      const file = workspaceFile(root, report);
      if (!file || statSync(file, { bigint: true }).mtimeNs === previous) return false;
      return [...readFileSync(file, 'utf8').matchAll(/<testcase\b([^>]*?)(?:\/\s*>|>([\s\S]*?)<\/testcase>)/g)].some((match) => {
        const [, attrs, details = ''] = match;
        const name = /\bname="([^"]+)"/.exec(attrs)?.[1];
        return /\bclassname="([^"]+)"/.exec(attrs)?.[1] === info.className && !!name && (!info.method || name === info.method || name === info.method + '()') && !/<(?:skipped|failure|error)(?:[\s/>])/.test(details);
      });
    };
  }
  const result = spawnSync(command, argv, options);
  if (result.error || result.status !== 0) return { ok: false, reason: result.error?.code === 'ETIMEDOUT' ? 'the targeted test timed out' : 'the targeted test command did not exit successfully', exit_code: result.status };
  try {
    return matches(result.stdout) ? { ok: true, exit_code: 0 } : { ok: false, reason: 'the named test did not record a passing, non-skipped execution', exit_code: result.status };
  } catch { return { ok: false, reason: 'the targeted test report could not be read', exit_code: result.status }; }
}

export const PUBLIC_PROOF_KIND = 'public_prerequisite_test_receipt';
export const publicProofRef = (executionId) => 'runtime/executions/' + executionId + '/public-prerequisite-tests.json';
export function publicPrerequisiteEdges(tickets) {
  const edges = [];
  for (const consumer of tickets?.tickets ?? []) for (const edge of consumer.public_prerequisites ?? []) {
    if (!validPublicPrerequisite(edge) || !Array.isArray(consumer.depends_on) || !consumer.depends_on.includes(edge.producer)) throw new Error('Invalid public prerequisite declaration for ' + consumer.id + '; return the design/ticket mismatch to to-ticket');
    edges.push({ producer: edge.producer, consumer: consumer.id, symbol: edge.symbol, ...edge.test });
  }
  return edges;
}
export function coversPublicPrerequisiteEdges(proof, edges) {
  return Array.isArray(proof) && edges.every((edge) => proof.some((entry) => entry?.exit_code === 0 && Object.entries(edge).every(([key, value]) => entry[key] === value)));
}

function proofCandidate(root, allowedPaths) {
  const git = (...args) => {
    const run = spawnSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 });
    if (run.error || run.status !== 0) throw new Error('The ticket commit candidate could not be inspected');
    return run.stdout;
  };
  const head = git('rev-parse', 'HEAD').trim();
  const statuses = git('status', '--porcelain=v1', '-z', '--no-renames', '--untracked-files=all').split('\0').filter(Boolean).sort();
  const include = allowedPaths.map((path) => path.replace(/\\/g, '/').replace(/^\.\//, ''));
  const hash = createHash('sha256');
  hash.update(head);
  for (const entry of statuses) {
    const path = entry.slice(3);
    if (!include.some((allowed) => path === allowed || path.startsWith(allowed.replace(/\/$/, '') + '/'))) throw new Error('Changes outside commit_request.paths prevent a producer proof: ' + path);
    hash.update(entry + '\0');
    try {
      const full = join(root, path);
      const item = lstatSync(full);
      if (!item.isFile() && !item.isSymbolicLink()) throw new Error('Non-file change cannot be bound to the producer proof: ' + path);
      hash.update(item.isSymbolicLink() ? readlinkSync(full) : readFileSync(full));
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
    hash.update('\0');
  }
  return hash.digest('hex');
}

export function verifyPublicPrerequisites({ root, planSetId, producerIds, commitPaths = [] }) {
  // Use the last committed plan, not a ticket's uncommitted edits to its own proof contract.
  if (!ID.test(planSetId) || !producerIds.length) return { errors: [], evidence: [] };
  const plan = 'docs/plans/' + planSetId + '/tickets.json';
  const read = spawnSync('git', ['show', 'HEAD:' + plan], { cwd: root, encoding: 'utf8', maxBuffer: 2 * 1024 * 1024 });
  if (read.error) throw read.error;
  if (read.status !== 0) {
    if (existsSync(join(root, plan)) && publicPrerequisiteEdges(JSON.parse(readFileSync(join(root, plan), 'utf8'))).some((edge) => producerIds.includes(edge.producer))) throw new Error('Commit the approved tickets.json before verifying public prerequisites');
    return { errors: [], evidence: [] };
  }
  const edges = publicPrerequisiteEdges(JSON.parse(read.stdout)).filter((edge) => producerIds.includes(edge.producer));
  if (!edges.length) return { errors: [], evidence: [] };
  const executed = new Map(), errors = [], evidence = [];
  let candidate;
  try { candidate = proofCandidate(root, commitPaths); }
  catch (error) { return { errors: [{ code: 'PUBLIC_PREREQUISITE_CANDIDATE_UNVERIFIABLE', message: error.message }], evidence: [] }; }
  for (const edge of edges) {
    const key = JSON.stringify([edge.runner, edge.file, edge.name]);
    if (!executed.has(key)) executed.set(key, runPublicTest(root, edge));
    const result = executed.get(key);
    const entry = { ...edge, exit_code: result.exit_code ?? null };
    if (result.ok) evidence.push(entry);
    else {
      errors.push({ code: 'PUBLIC_PREREQUISITE_TEST_FAILED', ...entry, message: edge.producer + ' -> ' + edge.consumer + ' (' + edge.symbol + '): ' + result.reason });
      break; // Surface the first failed proof instead of starting more expensive tests.
    }
  }
  try { if (proofCandidate(root, commitPaths) !== candidate) throw new Error('The source changed while the targeted test ran'); }
  catch (error) { return { errors: [{ code: 'PUBLIC_PREREQUISITE_CANDIDATE_CHANGED', message: error.message }], evidence: [] }; }
  return { errors, evidence };
}
