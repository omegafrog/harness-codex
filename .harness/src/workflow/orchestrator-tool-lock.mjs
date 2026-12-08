// ADR-016 D9: in a Harness workflow worktree the main orchestrator session only runs `harness.mjs next` and `reply`,
// spawns the worker the last `next` named, asks the user, and reads the artifacts the pending ask listed.
// Subagents (event.agent_id), stage runners (HARNESS_STAGE_EXECUTION_ID) and sessions outside a workflow worktree are untouched.
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { isHarnessWorktree } from './claude-stage-dispatch.mjs';

export const TOOL_LOCK_REASON = 'Run `node .harness/scripts/harness.mjs next`.';
const SHELL_TOOLS = ['Bash', 'exec_command', 'shell_command'];
const SPAWN_TOOLS = ['Agent', 'Task'];
const QUESTION_TOOLS = ['AskUserQuestion', 'request_user_input'];
const READ_TOOLS = ['Read'];
// The orchestrator skill's entry step (read-only `harness-context.mjs --entry`) stays allowed so a fresh session can orient.
const HARNESS_COMMAND = /^\s*node\s+(?:\.\/)?\.harness\/scripts\/(?:harness\.mjs\s+(?:next(?:\s*$|\s+--request\s)|reply(?:\s|$))|harness-context\.mjs\s+--entry\s*$)/;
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

function pendingArtifacts(root) {
  const pending = readJson(join(root, '.io/runtime/orchestrator/next-pending.json'));
  const list = Array.isArray(pending?.artifacts) ? pending.artifacts : [];
  return list.map((item) => (typeof item === 'string' ? item : item?.path)).filter((path) => typeof path === 'string')
    .map((path) => resolve(root, path));
}

// -> null (allowed or not governed) | reason
export function orchestratorToolLockDecision(event, env = process.env) {
  if (event?.hook_event_name !== 'PreToolUse' || event.agent_id || env.HARNESS_STAGE_EXECUTION_ID) return null;
  const root = typeof event.cwd === 'string' ? event.cwd : process.cwd();
  if (!isHarnessWorktree(root)) return null;
  const tool = event.tool_name;
  const input = event.tool_input || {};
  if (QUESTION_TOOLS.includes(tool)) return null;
  if (SHELL_TOOLS.includes(tool)) {
    const command = Array.isArray(input.command) ? input.command.join(' ') : input.command ?? input.cmd;
    return isNextOrReply(command) ? null : TOOL_LOCK_REASON;
  }
  if (SPAWN_TOOLS.includes(tool)) {
    const prompt = typeof input.prompt === 'string' ? input.prompt : '';
    if (/^\s*harness-stage:/.test(prompt)) return null; // legacy stage dispatch stays allowed
    const spawn = lastSpawn(root);
    return spawn && input.subagent_type === spawn.subagent_type && prompt.trim() === spawn.prompt ? null : TOOL_LOCK_REASON;
  }
  if (READ_TOOLS.includes(tool) && typeof input.file_path === 'string') {
    const path = isAbsolute(input.file_path) ? input.file_path : resolve(root, input.file_path);
    return pendingArtifacts(root).includes(path) ? null : TOOL_LOCK_REASON;
  }
  return TOOL_LOCK_REASON;
}
