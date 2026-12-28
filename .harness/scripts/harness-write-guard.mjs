#!/usr/bin/env node
// PreToolUse hook for Codex and Claude Code: the orchestrator's main session does not write product code, tests or
// contracts itself. Those files belong to the stage that owns them (implement-wrapper, tactical-code, sync-contracts, ...), and
// an orchestrator edit bypasses that stage's review and completion gates.
//
// The rule applies only to the main session of an active workflow worktree (`.io/worktree.json` with state "active"):
//   - stage runners set HARNESS_STAGE_EXECUTION_ID in the environment their hooks inherit, which exempts them from the
//     orchestrator write restriction;
//   - a payload that carries `agent_id` came from a sub-agent. Claude Code documents the field for PreToolUse. Codex does not
//     document it there, but codex-cli 0.167.1 sends `agent_id` and `agent_type` with a sub-agent's PreToolUse (observed), so a
//     Codex build that stops sending it would guard the orchestrator's own sub-agents like the main session;
// While a plan review runs (its attempt is active and its claimed reviewer is live), every session, including stages and
// sub-agents, is denied writes to the files admitted to that review: the snapshot was taken when the reviewer started, and
// an edit now would only make the review stale. The lock releases itself when the reviewer is gone: its SubagentStop was
// recorded, the stage execution that owns the review ended, or it showed no activity for a bounded time (the signals and the
// window are in src/workflow/review-liveness.mjs). A release caused by a vanished reviewer also marks the attempt interrupted
// in the review history, so a later `record` fails and the next `begin` settles it instead of passing it silently.
// The document writer has its own exact-path rule, including under `.io/`. The orchestrator restriction otherwise covers
// only worktree paths and permits session files and the few project documents it records on the user's behalf.
//
// What it can see (payloads observed on codex-cli 0.167.1 and Claude Code): Codex `apply_patch` with the patch text in
// tool_input.command (also when the model reaches it through code mode, where the nested call is hooked as apply_patch/Bash),
// Claude Code Write/Edit with tool_input.file_path (MultiEdit and NotebookEdit's notebook_path are read the same way but were not
// exercised) and, for the Bash tool (tool_input.command), redirections, tee, sed -i, perl -i, cp/mv/install/ln, truncate, dd of=,
// touch and `sh -c` scripts whose target is a literal path. It cannot see what a script, interpreter or tool writes
// (`node x.js`, `python -c`, formatters, `git apply`, `patch`, MCP file tools) or a target built from variables.
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, writeFileSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { startContextPath } from '../src/workflow/start-context.mjs';
import { largeReadDenial } from '../src/workflow/document-index.mjs';
import { orchestratorToolLockDecision } from '../src/workflow/orchestrator-tool-lock.mjs';

// Without the liveness module (a partial install) every claimed reviewer counts as live, which keeps the lock as it was.
const liveness = await import('../src/workflow/review-liveness.mjs').catch(() => null);
const documents = await import('../src/workflow/stage-documents.mjs').catch(() => null);
const structure = await import('../src/workflow/write-structure.mjs').catch(() => null);
const requirementsJson = await import('../src/workflow/requirements-json.mjs').catch(() => null);
// Without the fresh-agent list (a partial install) the no-op check does not apply.
const FRESH_AGENT_TYPES = (await import('./harness-fresh-agent.mjs').catch(() => null))?.FRESH_AGENT_TYPES ?? [];

export const FILE_TOOLS = ['apply_patch', 'Edit', 'Write', 'MultiEdit', 'NotebookEdit'];
const SHELL_TOOLS = ['Bash', 'exec_command', 'shell_command'];
// A Claude stage worker that runs a command doing nothing (`true`, `:`, plain `echo`, a heredoc to /dev/null) spends a whole model
// call between its last document write and its final JSON. Plain words only: no expansion, redirection, pipe or `;`/`&&`.
const PLAIN_WORD = String.raw`(?:[^\s;&|<>$\`()\\'"]+|'[^'$\`]*'|"[^"$\`\\]*")`;
const NOOP_ECHO = new RegExp(String.raw`echo(?:[ \t]+${PLAIN_WORD})*`);
const NOOP_PLAIN = new RegExp(String.raw`^(?:true|:|${NOOP_ECHO.source})$`);
const NOOP_HEREDOC = /^cat[ \t]*(?:<<-?[ \t]*(['"]?)(\w+)\1[ \t]*>[ \t]*\/dev\/null|>[ \t]*\/dev\/null[ \t]*<<-?[ \t]*(['"]?)(\w+)\3)[ \t]*\n/;
export function isNoOpCommand(command) {
  if (typeof command !== 'string') return false;
  const text = command.trim();
  if (NOOP_PLAIN.test(text)) return true;
  const head = NOOP_HEREDOC.exec(text);
  if (!head) return false;
  const delimiter = head[2] ?? head[4];
  const lines = text.slice(head[0].length).split('\n');
  const end = lines.findIndex((line) => line.trim() === delimiter);
  const rest = end < 0 ? null : lines.slice(end + 1).join('\n').trim();
  return rest === '' || (rest !== null && NOOP_PLAIN.test(rest) && rest.startsWith('echo'));
}
const NOOP_REASON = 'Harness: nothing was run; this command does nothing. If your work is done, end your turn now with what your instructions ask for: a stage worker replies with the final JSON now, a ticket implementer with its report.';
const workflowWorktreeOf = (cwd) => {
  for (let root = canonical(cwd); ; root = dirname(root)) {
    if (existsSync(join(root, '.io/worktree.json'))) return root;
    if (dirname(root) === root) return null;
  }
};
// Project documents the orchestrator records itself: user guidance, the execution contract and E2E lessons.
export const ORCHESTRATOR_DOCUMENTS = ['.harness/agents/implementation-guidance.md', '.harness/agents/testing-guidance.md', '.harness/agents/EXEC.md', '.harness/agents/execution.json', 'docs/verification/e2e-lessons.md'];

const WRAPPERS = new Set(['sudo', 'command', 'exec', 'builtin', 'time', 'nohup', 'nice', 'env', 'stdbuf']);
const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh']);
const CONTROL = new Set([';', '&&', '||', '|', '|&', '&', '(', ')', '\n']);
const REDIRECT_OUT = new Set(['>', '>>', '>|', '&>', '&>>', '<>']);
const REDIRECT_IN = new Set(['<', '<<', '<<<', '<<-', '<&']);

// ---- shell command text -------------------------------------------------------------------------------------------

// Splits a shell script into word and operator tokens. A word is literal unless it contains an expansion ($, backtick).
function tokenize(script) {
  const tokens = [], heredocs = [];
  let word = null, i = 0;
  const flush = () => { if (word) { tokens.push({ type: 'word', ...word }); word = null; } };
  const append = (text, literal = true) => { word ??= { text: '', literal: true, digits: true }; word.text += text; word.literal &&= literal; };
  const skipBalanced = (open, close) => {
    let depth = 0;
    for (; i < script.length; i++) {
      if (script[i] === open) depth++;
      else if (script[i] === close && --depth === 0) { i++; return; }
    }
  };
  while (i < script.length) {
    const c = script[i];
    if (c === '\\') { if (script[i + 1] === '\n') { i += 2; continue; } append(script[i + 1] ?? ''); i += 2; continue; }
    if (c === "'") { const end = script.indexOf("'", i + 1); append(end < 0 ? script.slice(i + 1) : script.slice(i + 1, end)); word.digits = false; i = end < 0 ? script.length : end + 1; continue; }
    if (c === '"') {
      i++; append('');
      while (i < script.length && script[i] !== '"') {
        if (script[i] === '\\' && i + 1 < script.length) { append(script[i + 1]); i += 2; }
        else if (script[i] === '$' || script[i] === '`') { word.literal = false; if (script[i] === '`') { const end = script.indexOf('`', i + 1); i = end < 0 ? script.length : end + 1; } else { append('$', false); i++; if (script[i] === '(') skipBalanced('(', ')'); else if (script[i] === '{') skipBalanced('{', '}'); } }
        else { append(script[i]); i++; }
      }
      word.digits = false; i++; continue;
    }
    if (c === '$') {
      append('$', false); word.digits = false; i++;
      if (script[i] === '(') skipBalanced('(', ')'); else if (script[i] === '{') skipBalanced('{', '}');
      continue;
    }
    if (c === '`') { append('`', false); word.digits = false; const end = script.indexOf('`', i + 1); i = end < 0 ? script.length : end + 1; continue; }
    if (c === '\n') {
      flush(); tokens.push({ type: 'op', text: '\n' }); i++;
      // The body of a here-document is data, not commands.
      for (const heredoc of heredocs.splice(0)) {
        while (i < script.length) {
          const end = script.indexOf('\n', i), line = script.slice(i, end < 0 ? script.length : end);
          i = end < 0 ? script.length : end + 1;
          if ((heredoc.strip ? line.replace(/^\t+/, '') : line) === heredoc.delimiter) break;
        }
      }
      continue;
    }
    if (c === ' ' || c === '\t' || c === '\r') { flush(); i++; continue; }
    if (c === '#' && !word) { while (i < script.length && script[i] !== '\n') i++; continue; }
    const redirect = /^(&>>|&>|>>|>\||>&|<>|<<<|<<-|<<|<&|>|<)/.exec(script.slice(i));
    if (redirect) {
      // `2>file`: digits right before the operator name a file descriptor, not an argument.
      if (word?.digits && word.text) word = null; else flush();
      tokens.push({ type: 'op', text: redirect[1] });
      i += redirect[1].length;
      if (redirect[1] === '<<' || redirect[1] === '<<-') {
        const next = /^[ \t]*(['"]?)([^\s'"]+)\1/.exec(script.slice(i));
        if (next) heredocs.push({ delimiter: next[2], strip: redirect[1] === '<<-' });
      }
      continue;
    }
    const control = /^(&&|\|\||\|&|[;|&()])/.exec(script.slice(i));
    if (control) { flush(); tokens.push({ type: 'op', text: control[1] }); i += control[1].length; continue; }
    append(c, true); if (!/[0-9]/.test(c)) word.digits = false; i++;
  }
  flush();
  return tokens;
}

function commandsOf(tokens) {
  const commands = [];
  let current = { words: [], redirects: [] };
  const end = () => { if (current.words.length || current.redirects.length) commands.push(current); current = { words: [], redirects: [] }; };
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index];
    if (token.type === 'op' && CONTROL.has(token.text)) { end(); continue; }
    if (token.type === 'op') {
      const target = tokens[index + 1]?.type === 'word' ? tokens[++index] : null;
      if (!target) continue;
      if (REDIRECT_OUT.has(token.text)) current.redirects.push(target);
      // `>&2`, `>&-`: file descriptor duplication, not a file. `>&file` is the bash spelling of `&>file`.
      else if (token.text === '>&' && !/^(\d+|-)$/.test(target.text)) current.redirects.push(target);
      else if (!REDIRECT_IN.has(token.text) && token.text !== '>&') continue;
      continue;
    }
    current.words.push(token);
  }
  end();
  return commands;
}

const isOption = (word) => /^-./.test(word.text);

// The words of one simple command that name files it writes, after stripping env assignments and wrappers.
function writtenOperands(words) {
  let rest = words.slice();
  while (rest.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(rest[0].text)) rest.shift();
  while (rest.length && WRAPPERS.has(rest[0].text.split('/').pop())) {
    rest.shift();
    while (rest.length && (isOption(rest[0]) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(rest[0].text))) rest.shift();
  }
  if (!rest.length) return { name: null, files: [] };
  const name = rest[0].text.split('/').pop(), args = rest.slice(1);
  const operands = args.filter((word) => !isOption(word));
  switch (name) {
    case 'tee': return { name, files: operands };
    case 'touch': return { name, files: operands };
    case 'mv': return { name, files: operands };
    case 'cp': case 'install': case 'ln': {
      const directory = args.findIndex((word) => word.text === '-t' || word.text === '--target-directory');
      return { name, files: directory >= 0 && args[directory + 1] ? [args[directory + 1]] : operands.slice(-1) };
    }
    case 'sed': {
      const inPlace = args.some((word) => word.text === '--in-place' || word.text.startsWith('--in-place=') || /^-[A-Za-z]*i/.test(word.text) && !word.text.startsWith('--'));
      if (!inPlace) return { name, files: [] };
      const scripted = args.some((word) => word.text === '-e' || word.text === '-f' || /^-[A-Za-z]*[ef]$/.test(word.text));
      const skipped = new Set(args.flatMap((word, index) => (word.text === '-e' || word.text === '-f') && args[index + 1] ? [args[index + 1]] : []));
      const files = operands.filter((word) => !skipped.has(word));
      return { name, files: scripted ? files : files.slice(1) };
    }
    case 'perl': {
      const inPlace = args.some((word) => /^-[A-Za-z]*i/.test(word.text));
      if (!inPlace) return { name, files: [] };
      const skipped = new Set(args.flatMap((word, index) => /^-[A-Za-z]*[eE]$/.test(word.text) && args[index + 1] ? [args[index + 1]] : []));
      return { name, files: operands.filter((word) => !skipped.has(word)) };
    }
    case 'truncate': {
      const skipped = new Set(args.flatMap((word, index) => (word.text === '-s' || word.text === '-r') && args[index + 1] ? [args[index + 1]] : []));
      return { name, files: operands.filter((word) => !skipped.has(word)) };
    }
    case 'dd': return { name, files: args.filter((word) => word.text.startsWith('of=')).map((word) => ({ ...word, text: word.text.slice(3) })) };
    default: return { name, files: [], script: SHELLS.has(name) ? shellScript(args) : null, args };
  }
}

// `sh -c 'script'`, `bash -lc "script"`: the script is parsed as commands in turn.
function shellScript(args) {
  for (let index = 0; index < args.length; index++) {
    if (/^-[A-Za-z]*c[A-Za-z]*$/.test(args[index].text) && args[index + 1]) return args[index + 1].literal ? args[index + 1].text : null;
  }
  return null;
}

// Every file a shell command writes that can be read from its text, as { raw, cwd } with the directory it was written
// from (`cd dir && ...` is followed when dir is a literal).
export function shellWrites(command, { cwd, depth = 0 } = {}) {
  const writes = [];
  let here = cwd;
  for (const { words, redirects } of commandsOf(tokenize(String(command)))) {
    for (const target of redirects) if (target.literal) writes.push({ raw: target.text, cwd: here, how: 'redirection' });
    const { name, files, script } = writtenOperands(words);
    if (name === 'cd' || name === 'pushd') {
      const target = words.find((word, index) => index > 0 && !isOption(word));
      here = !target ? homedir() : target.literal && target.text !== '-' && here ? resolveHome(target.text, here) : null;
      continue;
    }
    for (const file of files) if (file.literal) writes.push({ raw: file.text, cwd: here, how: name });
    if (script && depth < 3) writes.push(...shellWrites(script, { cwd: here, depth: depth + 1 }));
  }
  return writes;
}

const resolveHome = (path, cwd) => resolve(cwd, path === '~' || path.startsWith('~/') ? join(homedir(), path.slice(1)) : path);

// ---- patches -------------------------------------------------------------------------------------------------------

// The files named by an apply_patch document (also when it travels inside a shell here-document).
export function patchFiles(text) {
  return String(text).split(/\r?\n/).flatMap((line) => {
    const match = /^\*\*\* (?:Add File|Update File|Delete File|Move to):\s*(.+?)\s*$/.exec(line);
    return match ? [match[1]] : [];
  });
}

// ---- decision ------------------------------------------------------------------------------------------------------

// Real path of the nearest existing ancestor plus the rest, so a symlink cannot hide a path inside the worktree.
function canonical(path) {
  const rest = [];
  let current = resolve(path);
  for (;;) {
    try { return join(realpathSync(current), ...rest.reverse()); }
    catch { const parent = dirname(current); if (parent === current) return resolve(path); rest.push(current.slice(parent.length + 1)); current = parent; }
  }
}

function activeWorkflows(cwd, sessionId) {
  let root;
  try { root = execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { return []; }
  let roots = [root];
  try { roots = execFileSync('git', ['worktree', 'list', '--porcelain', '-z'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).split('\0').filter((line) => line.startsWith('worktree ')).map((line) => line.slice(9)); } catch { /* keep local guard */ }
  const workflows = [];
  let ownsWorkflow = false;
  for (const workspace of roots) {
    try {
      const record = JSON.parse(readFileSync(join(workspace, '.io/worktree.json'), 'utf8'));
      if (record.state !== 'active') continue;
      const real = realpathSync(workspace);
      workflows.push({ root: real, session: join(real, '.io') });
      if (sessionId && record.agent_sessions?.orchestrator?.session_id === sessionId) ownsWorkflow = true;
    } catch { /* no managed workflow in this checkout */ }
  }
  if (ownsWorkflow && !workflows.some((item) => item.root === realpathSync(root))) workflows.push({ root: realpathSync(root), session: join(realpathSync(root), '.io') });
  return workflows;
}

const inside = (directory, path) => { const rel = relative(directory, path); return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel)); };

// The workspace whose review history covers a path: the nearest ancestor with `.io/runtime/reviews`.
function reviewRootOf(path) {
  for (let directory = dirname(path); ; directory = dirname(directory)) {
    if (existsSync(join(directory, '.io/runtime/reviews'))) return directory;
    if (dirname(directory) === directory) return null;
  }
}

// Active plan reviews with a claimed reviewer, with the absolute paths of their admitted files. Whether that reviewer is
// still alive is decided per matched review, not here.
function claimedPlanReviews(root) {
  const directory = join(root, '.io/runtime/reviews');
  let names = [];
  try { names = readdirSync(directory).filter((name) => /^plan-[A-Za-z0-9][A-Za-z0-9._-]*\.json$/.test(name)); } catch { return []; }
  const reviews = [];
  for (const name of names) {
    try {
      const last = JSON.parse(readFileSync(join(directory, name), 'utf8')).attempts?.at(-1);
      if (last?.status !== 'active' || !last.native_review || !last.inputs || typeof last.inputs !== 'object') continue;
      let historyMtimeMs = null;
      try { historyMtimeMs = statSync(join(directory, name)).mtimeMs; } catch { /* the history was just read */ }
      const paths = new Set();
      const draft = last.admission_execution_id ? documents?.documentDraftRoot(root, last.admission_execution_id) : null;
      for (const key of Object.keys(last.inputs)) {
        const logical = key.replace(/#canonical$/, '');
        paths.add(canonical(join(root, logical)));
        if (draft) for (const view of [draft, join(draft, '../deleted'), join(draft, '../composition/workspace')]) paths.add(canonical(join(view, logical)));
      }
      reviews.push({ planSetId: name.slice('plan-'.length, -'.json'.length), attemptId: last.id, attempt: last, historyMtimeMs, paths });
    } catch { /* an unreadable history is not a running review */ }
  }
  return reviews;
}

function reviewMessage(path, root, how, review) {
  return `Harness: ${relative(root, path) || path} is under a running plan review (plan set ${review.planSetId}, attempt ${review.attemptId}) and cannot be written now (${how}). The review snapshot was captured when the reviewer started; an edit would make that review stale. Wait for the reviewer to finish and record it with node .harness/scripts/harness-plan-review.mjs record --plan-set ${review.planSetId} --attempt ${review.attemptId} (or abort it with --reason), then revise the files and begin a new review. The lock releases by itself if the reviewer stops, its stage execution ends, or it shows no activity for ${(liveness?.REVIEWER_STALE_AFTER_MS ?? 30 * 60 * 1000) / 60000} minutes.`;
}

// The lock holds only while the claimed reviewer is live. A reviewer that vanished (stage ended, no activity) releases it and
// is reported in `interrupted` for the hook to mark; a reviewer that stopped normally releases it without a mark.
function reviewLockDecision(targets, { now = Date.now(), interrupted = [] } = {}) {
  const cache = new Map();
  for (const { path, how } of targets) {
    const root = reviewRootOf(path);
    if (!root) continue;
    if (!cache.has(root)) cache.set(root, claimedPlanReviews(root));
    const review = cache.get(root).find((item) => item.paths.has(path));
    if (!review) continue;
    review.liveness ??= liveness ? liveness.reviewerLiveness({ root, attempt: review.attempt, now, historyMtimeMs: review.historyMtimeMs }) : { live: true, state: 'live' };
    if (review.liveness.live) return reviewMessage(path, root, how, review);
    if (liveness.isInterruption(review.liveness) && !interrupted.some((item) => item.root === root && item.attemptId === review.attemptId)) interrupted.push({ root, planSetId: review.planSetId, attemptId: review.attemptId, state: review.liveness.state, detail: review.liveness.detail });
  }
  return null;
}

function message(path, root, how) {
  return `Harness: the orchestrator main session does not write ${relative(root, path) || path} (${how}). Product code, tests, plans, Specs and docs/contracts are written by the stage that owns them. Dispatch that stage with harness-native-stage.mjs launch --stage-id <stage>, then invoke a native subagent instead: implement-wrapper (add --feedback for a fix, including E2E test files), tactical-code for new-feature code, sync-contracts for docs/contracts, requirements-fix or the tactical design stage that owns the document for Specs, to-ticket for plans. Only files under .io/ and the project guidance documents (.harness/agents/implementation-guidance.md, .harness/agents/testing-guidance.md, .harness/agents/EXEC.md, .harness/agents/execution.json, docs/verification/e2e-lessons.md) are written from this session.`;
}

// ADR-016 D2: a running stage worker writes its owned documents directly. A document another stage owns is refused; an
// owned .json or .md is checked for structure first (D6). The finish diff repeats the ownership check for writes the
// guard cannot see.
function stageDocumentDecision(root, targets, executionId, contentFor) {
  if (!root || !documents) return null;
  let record, state;
  try {
    record = JSON.parse(readFileSync(join(root, '.io/worktree.json'), 'utf8'));
    if (record.state !== 'active') return null;
    const manifest = join(root, '.io/runtime/orchestrator/workflow.json');
    const document = JSON.parse(readFileSync(existsSync(manifest) ? manifest : join(root, '.io/runtime/orchestrator/state.json'), 'utf8'));
    state = document.state || document;
  } catch { return null; }
  const running = Object.entries(state.stages || {})
    .filter(([, stage]) => stage.status === 'running' && stage.native_managed && stage.execution_id && (!executionId || stage.execution_id === executionId))
    .map(([stageId, stage]) => stage.skill || stageId);
  if (!running.length) return null;
  const planSetId = record.plan_set_id;
  for (const target of targets) {
    const { path } = target;
    if (!inside(root, path) || inside(join(root, '.io'), path)) continue;
    const logical = relative(root, path);
    // The ticket is unknown here; the finish check lets only the `e2e` ticket keep a tactical-code change to EXEC.md.
    if (running.some((skill) => documents.isStageDocumentTarget(skill, planSetId, logical)) || (running.includes('tactical-code') && ['.harness/agents/EXEC.md', '.harness/agents/execution.json'].includes(logical))) {
      const error = structure?.writeStructureError(logical, contentFor(target));
      if (error) return structure.writeStructureReason(error);
      if (requirementsJson?.isRequirementsJsonPath(logical)) {
        const skills = running.filter((skill) => documents.isStageDocumentTarget(skill, planSetId, logical));
        let before;
        try { before = existsSync(path) ? readFileSync(path, 'utf8') : undefined; } catch { before = undefined; }
        const passes = requirementsJson.passesWriteError({ skills, before, after: contentFor(target), path: logical });
        if (passes) return `Harness: ${JSON.stringify({ code: passes.code, why: passes.why, fix: passes.fix })}`;
      }
      continue;
    }
    const owners = (documents.DOCUMENT_STAGES || []).filter((stage) => documents.isStageDocumentTarget(stage, planSetId, logical));
    if (!owners.length) continue;
    return `Harness: ${JSON.stringify({ code: 'UNOWNED_STAGE_DOCUMENT', why: `${logical} is owned by stage ${owners.join(', ')}, not by stage ${running.join(', ')}`, fix: `Keep the change inside the documents your stage owns, or return blocked / DEPENDENCY_INCOMPLETE naming owner stage ${owners[0]}` })}`;
  }
  return null;
}


// The file text a Write or Edit leaves behind, or undefined when the guard cannot know it (shell, patch): those are checked at finish.
function writtenContent(tool, input, { path }) {
  if (tool === 'Write') return typeof input.content === 'string' ? input.content : undefined;
  if (tool !== 'Edit' || typeof input.old_string !== 'string' || typeof input.new_string !== 'string') return undefined;
  let current;
  try { current = readFileSync(path, 'utf8'); } catch { return undefined; }
  return input.replace_all ? current.split(input.old_string).join(input.new_string) : current.replace(input.old_string, () => input.new_string);
}

function toolContext(event) {
  const input = event.tool_input && typeof event.tool_input === 'object' ? event.tool_input : {};
  const cwd = typeof event.cwd === 'string' && isAbsolute(event.cwd) ? event.cwd : process.cwd();
  const command = input.command ?? input.cmd;
  const workdir = input.workdir ?? input.cwd;
  const executionCwd = typeof workdir === 'string' ? resolve(cwd, workdir) : cwd;
  return { cwd, executionCwd, command, input };
}

function directWritePaths(tool, input) {
  if (tool === 'apply_patch') return patchFiles(input.command);
  return [input.file_path, input.notebook_path].filter((path) => typeof path === 'string' && path);
}

// The ticket worktrees of the running executions, which exist until their ticket is integrated.
function openTicketWorktrees(root) {
  let state;
  try { state = JSON.parse(readFileSync(join(root, '.io/runtime/orchestrator/state.json'), 'utf8')); } catch { return []; }
  return Object.values(state?.stages || {}).filter((entry) => entry?.status === 'running' && entry.execution_id).flatMap((entry) => {
    const directory = join(root, '.io/ticket-worktrees', String(entry.execution_id));
    try { return readdirSync(directory).map((name) => join(directory, name)).filter((path) => existsSync(join(path, '.git'))); } catch { return []; }
  });
}

// A ticket_implementer writes only in its ticket worktree, but its shell starts in the shared workspace. A script with a relative
// path then changes the shared files, where the guard cannot see the target, and the integration conflicts with its own stray
// copy. So every shell command says where it runs: in a ticket worktree, or with the path of one (or of the handoff) in it.
function ticketWorktreeDecision(event, { isFileTool, cwd, executionCwd, command, targets }) {
  if (!event.agent_id || event.agent_type !== 'ticket_implementer') return null;
  const root = workflowWorktreeOf(cwd);
  const worktrees = root ? openTicketWorktrees(root).map(canonical) : [];
  if (!worktrees.length) return null;
  const where = `your ticket worktree (${worktrees.join(' or ')}; the handoff names yours; if yours is not listed, it was integrated and removed: end your turn and report that, and never work in another ticket's)`;
  const stray = targets.find(({ path }) => inside(root, path) && !inside(join(root, '.io'), path));
  if (stray) return `Harness: ${stray.path} is in the shared workspace, not in ${where}. Nothing was written. Make the same change under that worktree, with an absolute path.`;
  if (isFileTool || typeof command !== 'string') return null;
  if (worktrees.some((path) => inside(path, canonical(executionCwd)) || command.includes(path)) || command.includes('/ticket-handoffs/')) return null;
  if (!existsSync(executionCwd)) return `Harness: the directory ${executionCwd} does not exist, so check that path for a mistake. Nothing was run. Use ${where}, spelled exactly like that.`;
  return `Harness: this command would run in the shared workspace, where a relative path changes files outside your ticket. Nothing was run. Start it with: cd <worktree> && ... in ${where}.`;
}

// Returns the deny reason, or null when the call is allowed. `options.now` fixes the clock for the reviewer liveness check and
// `options.interrupted` receives the plan reviews whose lock was released because their reviewer vanished.
export const ORCHESTRATOR_ONLY_REASON = 'Harness: only the main orchestrator runs harness-native-stage.mjs launch and answer; nothing was run. A subagent must not start stages: finish your own work and return your result as your final message.';

// A Harness stage worker or helper (stage execution env or a sub-agent inside a workflow worktree) must not read a huge file whole.
export function largeReadDecision(event, env = process.env) {
  const file = event.tool_input?.file_path;
  if (typeof file !== 'string' || !isAbsolute(file)) return null;
  const cwd = typeof event.cwd === 'string' && isAbsolute(event.cwd) ? event.cwd : process.cwd();
  if (!env.HARNESS_STAGE_EXECUTION_ID && !(event.agent_id && workflowWorktreeOf(cwd))) return null;
  return largeReadDenial(file, event.tool_input);
}

// A Read, Grep or Glob on a path that does not exist: answer with the nearest folder that does and what it holds, so the agent
// picks the real name instead of guessing again.
const PATH_INPUT = { Read: 'file_path', Grep: 'path', Glob: 'path' };
export function missingPathDecision(event, env = process.env) {
  const key = PATH_INPUT[event?.tool_name], raw = key ? event.tool_input?.[key] : null;
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const cwd = typeof event.cwd === 'string' && isAbsolute(event.cwd) ? event.cwd : process.cwd();
  if (!env.HARNESS_STAGE_EXECUTION_ID && !(event.agent_id && workflowWorktreeOf(cwd))) return null;
  const target = resolve(cwd, raw);
  if (existsSync(target)) return null;
  let dir = dirname(target);
  while (!existsSync(dir) && dirname(dir) !== dir) dir = dirname(dir);
  let names = [];
  try { names = readdirSync(dir, { withFileTypes: true }).filter((entry) => !entry.name.startsWith('.')).map((entry) => entry.isDirectory() ? `${entry.name}/` : entry.name).sort(); } catch {}
  const shown = names.slice(0, 40).join(', ') + (names.length > 40 ? `, and ${names.length - 40} more` : '');
  return `Harness: ${raw} does not exist. The nearest existing folder, ${dir}, holds: ${shown || 'nothing visible'}. Take the real name from this list or find it with Glob; do not guess another path.`;
}

// Structured-result helpers are read-only reviewers that may write exactly one file: their Harness-assigned result under
// runtime/executions/<id>/helper-results/. Any other file write is refused.
export const RESULT_FILE_HELPERS = ['tactical_contract_reviewer', 'design_consistency_reviewer', 'invariant_boundary_decider', 'code_researcher', 'requirements_gap_reviewer', 'plan_ticket_reviewer'];
const HELPER_RESULT_PATH = /[\\/]runtime[\\/]executions[\\/][A-Za-z0-9][A-Za-z0-9_-]*[\\/]helper-results[\\/][^\\/]+\.(json|txt)$/;
const HELPER_RECENT_MS = 48 * 3600 * 1000;
function workspaceRootOf(env, cwd) {
  let root = canonical(env.HARNESS_WORKSPACE_ROOT || cwd);
  while (!existsSync(join(root, '.io/worktree.json'))) {
    const parent = dirname(root);
    if (parent === root) return null;
    root = parent;
  }
  return root;
}

// Identify a structured-result helper: Claude names it by agent_type; Codex sends no agent_type, so its thread id (agent_id, else
// session_id) is looked up among the SubagentStart records, through runtime/helper-threads.json or a scan of recent executions.
function helperIdentity(event, env, cwd) {
  const ids = [event.agent_id, event.session_id].filter((id) => typeof id === 'string' && id);
  const byType = event.agent_id && RESULT_FILE_HELPERS.includes(event.agent_type);
  if (!ids.length) return null;
  let found = null;
  try {
    const root = workspaceRootOf(env, cwd);
    if (root) {
      const session = join(root, '.io');
      const toResult = (entry) => ({ agent_type: entry.agent_type, result_path: typeof entry.result_path === 'string' && entry.result_path ? (isAbsolute(entry.result_path) ? entry.result_path : join(session, entry.result_path)) : null });
      let index = {};
      try { index = JSON.parse(readFileSync(join(session, 'runtime/helper-threads.json'), 'utf8')) || {}; } catch { /* missing index: scan */ }
      for (const id of ids) if (Object.hasOwn(index, id) && index[id]?.agent_type) { found = toResult(index[id]); break; }
      if (!found) {
        const base = join(session, 'runtime/executions');
        const logs = [];
        for (const name of readdirSync(base)) {
          try { const file = join(base, name, 'subagents.jsonl'); const mtime = statSync(file).mtimeMs; if (Date.now() - mtime < HELPER_RECENT_MS) logs.push({ file, mtime }); } catch { /* no log */ }
        }
        logs.sort((x, y) => y.mtime - x.mtime);
        scan: for (const { file } of logs) {
          const records = readFileSync(file, 'utf8').split('\n').flatMap((line) => { try { return [JSON.parse(line)]; } catch { return []; } });
          for (const id of ids) {
            const start = records.findLast((r) => r?.event === 'SubagentStart' && r.agent_id === id && r.agent_type);
            if (start) { found = toResult(start); break scan; }
          }
        }
      }
    }
  } catch { /* unreadable records: no helper identified */ }
  if (found && !RESULT_FILE_HELPERS.includes(found.agent_type)) found = null;
  if (byType) return { agent_type: event.agent_type, result_path: found?.agent_type === event.agent_type ? found.result_path : null };
  return found;
}

export function helperWriteDecision(event, env = process.env) {
  const tool = event?.tool_name;
  const isFileTool = FILE_TOOLS.includes(tool);
  if (!isFileTool && !SHELL_TOOLS.includes(tool)) return null;
  const { cwd, executionCwd, command, input } = toolContext(event);
  const helper = helperIdentity(event, env, cwd);
  if (!helper) return null;
  const expected = helper.result_path ? canonical(helper.result_path) : null;
  const deny = `Harness: ${helper.agent_type} is read-only. Write only the complete result to ${helper.result_path || 'the result file path Harness gave you at start (runtime/executions/<id>/helper-results/...)'}; do not create or edit any other file.`;
  const writes = [];
  if (isFileTool) {
    if (!['Write', 'apply_patch'].includes(tool)) return deny;
    for (const raw of directWritePaths(tool, input)) {
      if (tool === 'Write' && !isAbsolute(raw)) return deny;
      writes.push({ raw, cwd });
    }
  } else if (typeof command === 'string') {
    writes.push(...shellWrites(command, { cwd: executionCwd }));
    for (const raw of patchFiles(command)) writes.push({ raw, cwd: executionCwd });
  }
  for (const { raw, cwd: base } of writes) {
    if (!base && !isAbsolute(raw)) continue;
    const path = canonical(resolveHome(raw, base || cwd));
    if (expected ? path !== expected : !HELPER_RESULT_PATH.test(path)) return deny;
  }
  return null;
}

// Review helpers get a read budget: the real size of every tool output, recorded per helper under runtime/helper-read-budget/ by
// the PostToolUse hook. Once the recorded total reaches the budget, PreToolUse denies every further reading tool.
export const READ_BUDGET_BYTES = 300 * 1024;
const BUDGET_REVIEWERS = ['tactical_contract_reviewer', 'design_consistency_reviewer', 'requirements_gap_reviewer', 'plan_ticket_reviewer'];
const BUDGET_DENIED_TOOLS = ['Read', 'Grep', 'Glob', 'Bash', 'WebFetch', 'WebSearch'];
function budgetTarget(event, env) {
  const cwd = typeof event.cwd === 'string' && isAbsolute(event.cwd) ? event.cwd : process.cwd();
  const helper = helperIdentity(event, env, cwd);
  if (!helper || !BUDGET_REVIEWERS.includes(helper.agent_type)) return null;
  const root = workspaceRootOf(env, cwd);
  const id = event.agent_id || event.session_id;
  if (!root || typeof id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(id)) return null;
  return join(root, '.io/runtime/helper-read-budget', `${id}.json`);
}
function usedBytes(file) {
  try { return Number(JSON.parse(readFileSync(file, 'utf8')).bytes) || 0; } catch { return 0; }
}
// The rest of the agent's own start context (start-context.mjs): part of its assignment, not reading.
const ownStartContextRead = (event) => event?.tool_name === 'Read' && typeof event.agent_id === 'string' && typeof event.tool_input?.file_path === 'string'
  && basename(dirname(event.tool_input.file_path)) === 'start-context' && startContextPath(dirname(event.tool_input.file_path), event.agent_id) === event.tool_input.file_path;
export function helperReadBudgetDecision(event, env = process.env) {
  try {
    if (!BUDGET_DENIED_TOOLS.includes(event?.tool_name) || ownStartContextRead(event)) return null;
    const file = budgetTarget(event, env);
    if (file && usedBytes(file) >= READ_BUDGET_BYTES) return `Harness: read budget reached (about ${Math.round(READ_BUDGET_BYTES / 1024)} KB read). Stop reading, write the result now from what you verified, and mark every id not yet verified as unverified (Harness reassigns those). Writing your result file is still allowed.`;
  } catch { /* unmeasurable: allow */ }
  return null;
}
// PostToolUse: add the byte length of the tool's real output to the helper's running total.
export function recordHelperToolOutput(event, env = process.env) {
  try {
    if (event?.hook_event_name !== 'PostToolUse' || event.tool_response === undefined || ownStartContextRead(event)) return;
    const file = budgetTarget(event, env);
    if (!file) return;
    const response = typeof event.tool_response === 'string' ? event.tool_response : JSON.stringify(event.tool_response);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ bytes: usedBytes(file) + Buffer.byteLength(response ?? '') }));
  } catch { /* unmeasurable: ignore */ }
}

export function writeGuardDecision(event, env = process.env, options = {}) {
  if (event?.hook_event_name !== 'PreToolUse') return null;
  const toolLock = orchestratorToolLockDecision(event, env);
  if (toolLock) return toolLock;
  const overBudget = helperReadBudgetDecision(event, env);
  if (overBudget) return overBudget;
  const missing = missingPathDecision(event, env);
  if (missing) return missing;
  if (event.tool_name === 'Read') return largeReadDecision(event, env);
  const helperWrite = helperWriteDecision(event, env);
  if (helperWrite) return helperWrite;
  const tool = event.tool_name;
  const isFileTool = FILE_TOOLS.includes(tool);
  if (!isFileTool && !SHELL_TOOLS.includes(tool)) return null;
  const { cwd, executionCwd, command, input } = toolContext(event);
  if (tool === 'Bash' && event.agent_id && FRESH_AGENT_TYPES.includes(event.agent_type) && isNoOpCommand(command) && workflowWorktreeOf(cwd)) return NOOP_REASON;
  // launch and answer start stage workers, which only the main orchestrator can do; a subagent returns its result instead.
  if (event.agent_id && SHELL_TOOLS.includes(tool) && typeof command === 'string' && /harness-native-stage\.mjs['"]?\s+(?:launch|answer)\b/.test(command)) return ORCHESTRATOR_ONLY_REASON;
  const writes = [];
  if (isFileTool) {
    for (const raw of directWritePaths(tool, input)) writes.push({ raw, cwd, how: tool });
  } else if (typeof command === 'string') {
    writes.push(...shellWrites(command, { cwd: executionCwd }));
    // `apply_patch <<'EOF' ... EOF` run through the shell tool names its files the same way.
    for (const raw of patchFiles(command)) writes.push({ raw, cwd: executionCwd, how: 'apply_patch' });
  }
  const targets = writes.filter(({ raw, cwd: base }) => base || isAbsolute(raw)).map(({ raw, cwd: base, how }) => {
    const resolved = resolveHome(raw, base || cwd);
    return { path: canonical(resolved), resolved, how };
  });
  const outside = ticketWorktreeDecision(event, { tool, isFileTool, cwd, executionCwd, command, targets });
  if (outside) return outside;
  if (!targets.length) return null;
  const locked = reviewLockDecision(targets, options);
  if (locked) return locked;
  if (env.HARNESS_STAGE_EXECUTION_ID || event.agent_id) {
    let root = canonical(env.HARNESS_WORKSPACE_ROOT || cwd);
    while (!existsSync(join(root, '.io/worktree.json'))) {
      const parent = dirname(root);
      if (parent === root) return null;
      root = parent;
    }
    return stageDocumentDecision(root, targets, env.HARNESS_STAGE_EXECUTION_ID, (target) => writtenContent(tool, input, target));
  }
  const workflows = activeWorkflows(cwd, event.session_id);
  if (!workflows.length) return null;
  for (const { path, how } of targets) {
    const workflow = workflows.find((item) => inside(item.root, path));
    if (!workflow || inside(workflow.session, path)) continue;
    if (ORCHESTRATOR_DOCUMENTS.some((document) => path === join(workflow.root, document))) continue;
    return message(path, workflow.root, how);
  }
  return null;
}

// Best effort: the history judges the reviewer again under its own lock, and a busy or unwritable history is retried by the next
// write that reaches the same lock, so a failure here never blocks or changes the tool call.
export async function markInterruptedReviews(interrupted) {
  if (!interrupted.length) return;
  const { updateReviewAttempt } = await import('../src/workflow/review-attempts.mjs');
  for (const { root, planSetId, attemptId } of interrupted) {
    try { await updateReviewAttempt({ root, scope: `plan-${planSetId}`, action: 'mark-interrupted', attemptId, interruptedBy: 'write-guard' }); } catch { /* retried by the next guarded write */ }
  }
}

// ripgrep refuses a pattern with an escaped newline unless multiline is on ("the literal \\n is not allowed"), and the agent
// then spends a turn retrying. Turn it on for a read-only Grep whose pattern asks for a newline.
export function grepInputFix(event) {
  const input = event?.tool_input;
  if (event?.hook_event_name !== 'PreToolUse' || event.tool_name !== 'Grep' || typeof input?.pattern !== 'string' || input.multiline) return null;
  return /(?:^|[^\\])(?:\\\\)*\\n/.test(input.pattern) ? { ...input, multiline: true } : null;
}

export async function runWriteGuardHook() {
  try {
    let text = '';
    for await (const chunk of process.stdin) text += chunk;
    const interrupted = [];
    const event = JSON.parse(text);
    if (event?.hook_event_name === 'PostToolUse') { recordHelperToolOutput(event); return; }
    const reason = writeGuardDecision(event, process.env, { interrupted });
    const updatedInput = reason ? null : grepInputFix(event);
    if (reason || updatedInput) process.stdout.write(`${JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', ...(reason ? { permissionDecision: 'deny', permissionDecisionReason: reason } : { permissionDecision: 'allow', updatedInput }) } })}\n`);
    if (!reason && !updatedInput && event?.agent_id) {
      const notice = await import('../../.harness/src/workflow/compaction-boundary.mjs').then((module) => module.pendingCompactionNotice(event), () => null);
      if (notice) process.stdout.write(`${JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: notice } })}\n`);
    }
    await markInterruptedReviews(interrupted);
  } catch (error) { process.stderr.write(`${error.message}\n`); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) { await import('../src/observability/hook-timing.mjs').then((module) => module.startHookTiming('write-guard'), () => null); await runWriteGuardHook(); }
