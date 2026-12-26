// ADR-016 D9: in a Harness workflow worktree the main orchestrator session may read, probe the environment and talk to the user;
// it may not do stage work (write product files, build, test, launch stages directly). Shell commands are checked per segment
// (split on unquoted && || ; | newline): next/reply, read-only viewers and Git, harness-context, ghostex, docker probes and graphify queries.
// It also spawns the worker the last `next` named, asks the user, and reads the artifacts the pending ask listed.
// Standalone Harness update, Doctor and read-only Git checks for this worktree stay available during a workflow.
// The lock governs only sessions started through the orchestrator skill while their workflow is active; a plain session in the worktree is untouched.
// Subagents (event.agent_id), stage runners (HARNESS_STAGE_EXECUTION_ID) and sessions outside a workflow worktree are untouched.
import { closeSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { isHarnessWorktree } from './claude-stage-dispatch.mjs';

export const TOOL_LOCK_REASON = 'Run `node .harness/scripts/harness.mjs next`.';
export const PAUSE_LOCK_REASON = 'Run node .harness/scripts/harness.mjs next --pause to stop the current stage, or harness.mjs next to continue.';
const NATIVE_STOP = /harness-native-stage\.mjs\s+(?:cancel|fail)(?:\s|$)/;
const SHELL_TOOLS = ['Bash', 'exec_command', 'shell_command'];
const SPAWN_TOOLS = ['Agent', 'Task'];
const QUESTION_TOOLS = ['AskUserQuestion', 'request_user_input', 'request_user_input_async', 'functions.request_user_input_async'];
const READ_TOOLS = ['Read'];
const HARNESS_FILE_TOOLS = ['apply_patch', 'Edit', 'Write', 'MultiEdit', 'NotebookEdit'];
// Let a user-requested Harness maintenance task edit Harness-owned source while a workflow is active.
// Keep this exception inside the Harness tree; product files still belong to their workflow stages.
const HARNESS_OWNED_PATHS = ['.harness/', '.codex/', '.claude/', 'bin/', 'tests/', 'docs/architecture/'];
function harnessOwnedPath(root, raw) {
  if (typeof raw !== 'string' || !raw.trim()) return false;
  const path = resolve(root, raw);
  const rel = relative(resolve(root), path).split('\\').join('/');
  if (!rel || rel.startsWith('../') || isAbsolute(rel)) return false;
  return HARNESS_OWNED_PATHS.some((prefix) => rel.startsWith(prefix)) ||
    ['AGENTS.md', 'CONTEXT.md', 'CONTEXT-MAP.md', 'package.json', 'package-lock.json'].includes(rel);
}
function harnessPatchPaths(root, text) {
  if (typeof text !== 'string') return false;
  const paths = text.split(/\r?\n/).flatMap((line) => {
    const match = /^\*\*\* (?:Add File|Update File|Delete File|Move to):\s*(.+?)\s*$/.exec(line);
    return match ? [match[1]] : [];
  });
  return paths.length > 0 && paths.every((path) => harnessOwnedPath(root, path));
}
// The orchestrator skill's entry step (read-only `harness-context.mjs --entry`) stays allowed so a fresh session can orient.
const HARNESS_COMMAND = /^\s*node\s+(?:\.\/)?\.harness\/scripts\/(?:harness\.mjs\s+(?:--help\s*$|next(?:\s*$|\s+--(?:help|review|take-over|transfer-owner|cancel-current|pause)\s*$|\s+--bind-worker\s+\/root\/[A-Za-z0-9_-]+\s*$|\s+--cancel-execution\s+[a-z0-9-]+\s*$|\s+--timing\s+(?:on|off)(?:\s+--timing-only)?\s*$|\s+--request\s)|reply(?:\s|$))|harness-context\.mjs\s+--entry\s*$)/;
// A shell metacharacter outside quotes would chain another command after next/reply.
const CHAINED = /[;&|`\n]|\$\(|[<>]/;

const readJson = (path) => { try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return null; } };

function unquoted(command) {
  let out = '', quote = null;
  for (const ch of command) {
    if (quote) { if (ch === quote) quote = null; continue; }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    out += ch;
  }
  return quote ? null : out;
}

export function isNextOrReply(command) {
  if (typeof command !== 'string' || !HARNESS_COMMAND.test(command)) return false;
  const bare = unquoted(command);
  return bare !== null && !CHAINED.test(bare);
}

// Split on whitespace outside quotes; null for an unterminated quote.
function tokens(command) {
  const out = []; let cur = null, quote = null;
  for (const ch of command) {
    if (quote) { if (ch === quote) quote = null; else cur += ch; continue; }
    if (ch === '"' || ch === "'") { quote = ch; cur ??= ''; continue; }
    if (/\s/.test(ch)) { if (cur !== null) out.push(cur); cur = null; continue; }
    cur = (cur ?? '') + ch;
  }
  if (quote) return null;
  if (cur !== null) out.push(cur);
  return out;
}

// Admit only the exact interface revision the normal reply route already attempted and the runner refused.
// The native launcher still validates execution, review freshness, result ownership and all transition guards.
export function isRecordedInterfaceRevision(command, root, sessionId) {
  const bare = typeof command === 'string' ? unquoted(command) : null;
  const words = typeof command === 'string' ? tokens(command) : null;
  if (bare === null || CHAINED.test(bare) || !words || words.length !== 9) return false;
  if (words[0] !== 'node' || !['.harness/scripts/harness-native-stage.mjs', './.harness/scripts/harness-native-stage.mjs'].includes(words[1]) ||
      words[2] !== 'launch' || words[3] !== '--stage-id' || words[4] !== 'interface' ||
      words[5] !== '--user-revision' || words[6] !== 'true' || words[7] !== '--feedback' || !words[8].trim()) return false;
  const stored = readJson(join(root, '.io/runtime/orchestrator/state.json'));
  const state = stored?.state || stored;
  const record = readJson(join(root, '.io/runtime/orchestrator/last-reply.json'));
  const refused = /"code"\s*:\s*"FEEDBACK_REFUSED"/.test(record?.handled_as?.reason || '');
  return Boolean(sessionId && state?.orchestrator_session_id === sessionId && state.current_stage === 'to-ticket' &&
    state.stages?.['to-ticket']?.status === 'failed' && state.stages?.interface?.status === 'completed' &&
    state.stages.interface.code === 'OK' && record?.reply?.intent === 'revise' &&
    record.reply.revise_stage === 'interface' && record.reply.text === words[8] &&
    record.handled_as?.status === 'rejected' && refused);
}

const realOrNull = (path) => { try { return realpathSync(path); } catch { return null; } };

export function isWorktreeHarnessUpdate(command, root) {
  if (typeof command !== 'string') return false;
  const bare = unquoted(command);
  const words = tokens(command);
  if (bare === null || CHAINED.test(bare) || !words) return false;
  let args;
  if (words[0] === 'node' && words[2] === 'update') {
    const script = resolve(root, words[1]);
    if (!/(?:^|\/)bin\/harness-install\.mjs$/.test(script)) return false;
    try { if (!statSync(script).isFile()) return false; } catch { return false; }
    args = words.slice(3);
  } else if (words[0] === 'npx' && words[1] === '--yes' && words[2] === 'github:omegafrog/harness-codex' && words[3] === 'update') {
    args = words.slice(4);
  } else return false;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--no-backup') continue;
    if (args[i] === '--provider' && ['codex', 'claude-code', 'all'].includes(args[i + 1])) { i++; continue; }
    if (args[i] === '--project' && args[i + 1] !== undefined) {
      const project = realOrNull(resolve(root, args[++i]));
      if (project && project === realOrNull(root)) continue;
    }
    return false;
  }
  return true;
}

// Split on unquoted && || ; | & newline. null when the command substitutes, redirects (except 2>/dev/null, 2>&1) or leaves a quote open.
function shellSegments(command) {
  const segs = []; let cur = '', quote = null;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (quote) {
      if (quote === '"' && (ch === '`' || (ch === '$' && command[i + 1] === '('))) return null;
      if (ch === quote) quote = null;
      cur += ch; continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; cur += ch; continue; }
    const redirect = ['2>/dev/null', '2>&1'].find((r) => command.startsWith(r, i));
    if (redirect) { i += redirect.length - 1; continue; }
    if (ch === '`' || ch === '<' || ch === '>' || (ch === '$' && command[i + 1] === '(')) return null;
    if (';&|\n'.includes(ch)) { segs.push(cur); cur = ''; continue; }
    cur += ch;
  }
  if (quote) return null;
  segs.push(cur);
  return segs.filter((seg) => seg.trim());
}

const VIEWERS = ['cat', 'head', 'tail', 'sed', 'ls', 'wc', 'nl', 'rg', 'grep', 'find', 'jq', 'stat', 'file', 'pwd', 'echo'];
const FIND_WRITES = /^-(?:exec|execdir|ok|okdir|delete|fprint\w*|fls)$/;
const GIT_READS = ['status', 'log', 'diff', 'show', 'rev-parse', 'ls-files'];
function insideRoot(root, raw, sessionId) {
  if (raw.startsWith('~')) return false;
  const path = resolve(root, raw), rel = relative(resolve(root), path);
  return !(rel === '..' || rel.startsWith('../') || isAbsolute(rel)) || ownToolResult(path, sessionId);
}
function isReadOnlyViewer(words, root, sessionId) {
  const [cmd, ...args] = words;
  if (!VIEWERS.includes(cmd)) return false;
  if (cmd === 'find' && args.some((arg) => FIND_WRITES.test(arg))) return false;
  if (cmd === 'rg' && args.some((arg) => arg === '--pre' || arg.startsWith('--pre='))) return false;
  if (cmd === 'sed') {
    const opts = args.filter((arg) => arg.startsWith('-'));
    const script = args.find((arg) => !arg.startsWith('-'));
    if (!opts.length || opts.some((arg) => arg !== '-n') || script === undefined || !/^[\d,$;p\s]+$/.test(script)) return false;
  }
  return args.every((arg) => arg.startsWith('-') || !(arg.includes('/') || arg.startsWith('~') || arg.includes('..')) || insideRoot(root, arg, sessionId));
}
function isReadOnlyGit(words) {
  const [cmd, sub, ...args] = words;
  if (cmd !== 'git') return false;
  if (sub === 'branch') return args.length === 1 && args[0] === '--show-current';
  if (sub === 'worktree') return args.length === 1 && args[0] === 'list';
  return GIT_READS.includes(sub) && !args.some((arg) => arg === '-o' || arg === '--output' || arg.startsWith('--output='));
}
function isEnvironmentProbe(words) {
  if (words[0] === 'ghostex') return true;
  if (words[0] === 'graphify') return ['query', 'explain', 'path'].includes(words[1]);
  if (words[0] === 'node' && ['.harness/scripts/harness-context.mjs', './.harness/scripts/harness-context.mjs'].includes(words[1])) return true;
  const rest = words[0] === 'timeout' && words.length > 2 && /^\d+(?:\.\d+)?[smhd]?$/.test(words[1]) ? words.slice(2) : words;
  if (rest[0] !== 'docker') return false;
  return (['info', 'version'].includes(rest[1]) && rest.length === 2) || rest[1] === 'ps' ||
    JSON.stringify(rest.slice(1)) === JSON.stringify(['run', '--rm', 'hello-world']);
}
function isAllowedShell(command, root, sessionId) {
  if (typeof command !== 'string') return false;
  const segments = shellSegments(command);
  if (!segments?.length) return false;
  return segments.every((raw) => {
    const segment = raw.trim(), words = tokens(segment);
    if (!words?.length) return false;
    return isNextOrReply(segment) || isRecordedInterfaceRevision(segment, root, sessionId) || isWorktreeHarnessUpdate(segment, root) ||
      isMaintenanceCheck(segment, root) || isReadOnlyViewer(words, root, sessionId) || isReadOnlyGit(words) || isEnvironmentProbe(words);
  });
}

// Maintenance needs these standalone, read-only checks before and after the update. No shell chaining or arbitrary flags.
export function isMaintenanceCheck(command, root) {
  if (typeof command !== 'string') return false;
  const bare = unquoted(command), words = tokens(command);
  if (bare === null || CHAINED.test(bare) || !words) return false;
  const maintenanceFiles = ['.harness/internal-skills/harness-maintenance/GUIDE.md', '.codex/skills/harness-update/SKILL.md', '.claude/skills/harness-update/SKILL.md'];
  const lockFiles = ['.harness/harness-lock.json', '.codex/harness-lock.json'];
  const matches = (raw, paths) => paths.some((path) => resolve(root, raw) === resolve(root, path));
  if (words[0] === 'cat' && words.length === 2) return matches(words[1], maintenanceFiles);
  if (words[0] === 'test' && words[1] === '-f' && words.length === 3) return matches(words[2], lockFiles);
  if (words[0] === 'git') {
    const args = words.slice(1);
    if (JSON.stringify(args) === JSON.stringify(['rev-parse', '--show-toplevel'])) return true;
    if (args[0] === 'status' && args.slice(1).every((arg) => ['--short', '-s', '--branch', '-b', '--untracked-files=all'].includes(arg))) return true;
    if (args[0] === 'check-ignore' && args[1] === '-v' && args.length > 2) {
      // Path arguments only: reject shell expansions, options and paths outside this worktree.
      if (/[$`\\*?\[\]{}~]/.test(command)) return false;
      const paths = args.slice(2);
      if (paths[0] === '--') paths.shift();
      return paths.length > 0 && paths.every((path) => path && !path.startsWith('-') && (() => {
        const rel = relative(resolve(root), resolve(root, path));
        return rel && rel !== '..' && !rel.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`) && !isAbsolute(rel);
      })());
    }
    return false;
  }
  if (words[0] !== 'node' || !['.harness/scripts/harness-doctor.mjs', './.harness/scripts/harness-doctor.mjs'].includes(words[1])) return false;
  const args = words.slice(2);
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--json') continue;
    if (args[i] === '--project' && args[i + 1] && realOrNull(resolve(root, args[++i])) === realOrNull(root)) continue;
    return false;
  }
  return true;
}

// The last spawn `next` issued: the newest record under .io/runtime/next-launch.
export function lastSpawn(root) {
  const dir = join(root, '.io/runtime/next-launch');
  let newest = null;
  try {
    for (const name of readdirSync(dir)) {
      if (!name.endsWith('.json')) continue;
      const mtime = statSync(join(dir, name)).mtimeMs;
      if (!newest || mtime >= newest.mtime) newest = { name, mtime };
    }
  } catch { return null; }
  const launched = newest && readJson(join(dir, newest.name));
  return launched?.execution_id ? { subagent_type: launched.agent_profile, prompt: `harness-execution: ${launched.execution_id}` } : null;
}

// The worker the last `next` told the orchestrator to continue (kind 'resume'), or null.
export function lastResume(root) {
  const resume = readJson(join(root, '.io/runtime/orchestrator/next-resume.json'));
  return resume?.agent_id ? resume : null;
}

function pendingArtifacts(root) {
  const pending = readJson(join(root, '.io/runtime/orchestrator/next-pending.json'));
  const list = Array.isArray(pending?.artifacts) ? pending.artifacts : [];
  return list.map((item) => (typeof item === 'string' ? item : item?.path)).filter((path) => typeof path === 'string')
    .map((path) => resolve(root, path));
}

// The Harness source checkout is also a project under development. Its active
// workflow must not prevent the user from asking the main session to repair it.
// Installed consumers do not contain the source package and installer together.
function isHarnessSource(root) {
  const pkg = readJson(join(root, 'package.json'));
  if (pkg?.name !== '@omegafrog/harness-codex') return false;
  try { return statSync(join(root, 'bin/harness-install.mjs')).isFile(); } catch { return false; }
}

const CLAUDE_SKILL_INVOCATION = /<command-name>\/?orchestrator<\/command-name>/;
const SKILL_TOKEN = /(?:^|[\s\[("'])[$/]orchestrator(?![\w-])|<name>orchestrator<\/name>|<command-name>\/?orchestrator<\/command-name>/;
function contentText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((b) => typeof b === 'string' ? b : typeof b?.text === 'string' ? b.text : '').join('\n');
  return '';
}
function lineInvokesOrchestrator(entry) {
  if (!entry || typeof entry !== 'object') return false;
  const blocks = [entry.message?.content, entry.content, entry.payload?.content].filter(Array.isArray).flat();
  if (blocks.some((b) => b?.type === 'tool_use' && b.name === 'Skill' && typeof b.input?.skill === 'string' &&
      (b.input.skill === 'orchestrator' || b.input.skill.endsWith(':orchestrator')))) return true;
  const user = entry.type === 'user' || entry.message?.role === 'user' || entry.payload?.role === 'user';
  if (!user) return false;
  const text = contentText(entry.message?.content ?? entry.payload?.content ?? entry.content ?? entry.message);
  // Claude Code invokes a skill as a slash command or the Skill tool; `$orchestrator` in its prompt text is only a mention
  // (often written by another agent), not an invocation. Codex invokes skills with `$name` in the user's text.
  if (entry.message && !entry.payload) return CLAUDE_SKILL_INVOCATION.test(text);
  return SKILL_TOKEN.test(text);
}

// A session is governed only when it was started by invoking the orchestrator skill and its workflow is still active.
export function isOrchestratorSession(event, root) {
  const id = event?.session_id;
  if (typeof id !== 'string' || !id) return false;
  // Only a workflow Harness is actively driving is governed. While it waits for the user's answer (a pending ask, or status
  // waiting/blocked/stopped) or after it completes, fails or is cancelled, the session is free again.
  const state = readJson(join(root, '.io/runtime/orchestrator/state.json'));
  if (!['created', 'running'].includes(state?.status)) return false;
  if (readJson(join(root, '.io/runtime/orchestrator/next-pending.json'))) return false;
  // Owning the workflow (having run next) is not enough: only a session that invoked the orchestrator skill is governed.
  const safe = /^[A-Za-z0-9_.-]+$/.test(id) && id !== '.' && id !== '..';
  const marker = safe ? join(root, '.io/runtime/orchestrator/hook-sessions', id) : null;
  if (marker) { try { statSync(marker); return true; } catch { /* not marked */ } }
  if (typeof event.transcript_path !== 'string' || !event.transcript_path) return false;
  let text = '';
  try {
    const fd = openSync(event.transcript_path, 'r');
    try {
      const buf = Buffer.alloc(512 * 1024);
      text = buf.toString('utf8', 0, readSync(fd, buf, 0, buf.length, 0));
    } finally { closeSync(fd); }
  } catch { return false; }
  for (const line of text.split('\n')) {
    let entry; try { entry = JSON.parse(line); } catch { continue; }
    if (!lineInvokesOrchestrator(entry)) continue;
    if (marker) { try { mkdirSync(join(root, '.io/runtime/orchestrator/hook-sessions'), { recursive: true }); writeFileSync(marker, ''); } catch { /* best effort */ } }
    return true;
  }
  return false;
}

// The session's own persisted tool output (a long `next` result the client saved to a file) may be read back,
// so the orchestrator can show the user what the ask contained.
function ownToolResult(path, sessionId) {
  if (typeof sessionId !== 'string' || !/^[A-Za-z0-9_.-]+$/.test(sessionId) || sessionId === '.' || sessionId === '..') return false;
  const base = join(homedir(), '.claude/projects');
  const rel = relative(base, resolve(path)).split('\\').join('/');
  const parts = rel.split('/');
  return !rel.startsWith('..') && !isAbsolute(rel) && parts.length === 4 && parts[1] === sessionId && parts[2] === 'tool-results';
}

// -> null (allowed or not governed) | reason
export function orchestratorToolLockDecision(event, env = process.env) {
  if (event?.hook_event_name !== 'PreToolUse' || event.agent_id || env.HARNESS_STAGE_EXECUTION_ID) return null;
  const root = typeof event.cwd === 'string' ? event.cwd : process.cwd();
  if (!isHarnessWorktree(root)) return null;
  if (isHarnessSource(root)) return null;
  if (!isOrchestratorSession(event, root)) return null;
  const tool = event.tool_name;
  const input = event.tool_input || {};
  if (QUESTION_TOOLS.includes(tool)) return null;
  if (HARNESS_FILE_TOOLS.includes(tool)) {
    if (tool === 'apply_patch') return harnessPatchPaths(root, input.command) ? null : TOOL_LOCK_REASON;
    const paths = [input.file_path, input.notebook_path].filter((path) => typeof path === 'string');
    return paths.length && paths.every((path) => harnessOwnedPath(root, path)) ? null : TOOL_LOCK_REASON;
  }
  if (SHELL_TOOLS.includes(tool)) {
    const command = Array.isArray(input.command) ? input.command.join(' ') : input.command ?? input.cmd;
    if (isAllowedShell(command, root, event.session_id)) return null;
    return typeof command === 'string' && NATIVE_STOP.test(command) ? PAUSE_LOCK_REASON : TOOL_LOCK_REASON;
  }
  if (SPAWN_TOOLS.includes(tool)) {
    const prompt = typeof input.prompt === 'string' ? input.prompt : '';
    if (/^\s*harness-stage:/.test(prompt)) return null; // legacy stage dispatch stays allowed
    const spawn = lastSpawn(root);
    return spawn && input.subagent_type === spawn.subagent_type && prompt.trim() === spawn.prompt ? null : TOOL_LOCK_REASON;
  }
  if (tool === 'ToolSearch' || tool === 'SendMessage') {
    const resume = lastResume(root);
    if (resume && tool === 'ToolSearch' && /^\s*select:SendMessage\s*$/.test(String(input.query ?? ''))) return null;
    if (resume && tool === 'SendMessage' && [input.to, input.recipient, input.agent_id].includes(resume.agent_id)) return null;
    return TOOL_LOCK_REASON;
  }
  if (READ_TOOLS.includes(tool) && typeof input.file_path === 'string') {
    const path = isAbsolute(input.file_path) ? input.file_path : resolve(root, input.file_path);
    return pendingArtifacts(root).includes(path) || harnessOwnedPath(root, input.file_path) || ownToolResult(path, event.session_id) ? null : TOOL_LOCK_REASON;
  }
  return TOOL_LOCK_REASON;
}
