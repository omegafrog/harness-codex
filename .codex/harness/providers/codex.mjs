import { dirname, join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { lstat, mkdir, readFile, realpath, rename, writeFile } from 'node:fs/promises';

export const id = 'codex';

const snake = (event) => event.replace(/[A-Z]/g, (letter, index) => `${index ? '_' : ''}${letter.toLowerCase()}`);
const SUBAGENT_EVENTS = ['SubagentStart', 'SubagentStop'];
const SUBAGENT_STATUS = 'Recording Harness subagent';
const codexHome = (env) => resolve(env.CODEX_HOME || join(env.HOME || '', '.codex'));

// One user-level hook serves every project and worktree: it runs the active workspace's
// harness-agent-event.mjs only inside a Harness stage and does nothing elsewhere.
export function codexSubagentHook() {
  return {
    type: 'command',
    // Inside a stage HARNESS_WORKSPACE_ROOT names the workspace; in the main orchestrator session the cwd is the worktree.
    command: `sh -c 'f="\${HARNESS_WORKSPACE_ROOT:-.}/.codex/scripts/harness-agent-event.mjs"; [ -f "$f" ] && exec node "$f"; exit 0'`,
    statusMessage: SUBAGENT_STATUS,
    timeout: 30,
  };
}

// Refuses a forked start of a Harness agent before it runs. Codex hook matchers do not match spawn_agent, so
// the shell filter keeps node off every other tool call. Optional: without trust, the later fork checks still apply.
const FRESH_AGENT_STATUS = 'Checking Harness fresh agent';
export function codexFreshAgentHook() {
  return {
    type: 'command',
    command: `sh -c 'f="\${HARNESS_WORKSPACE_ROOT:-.}/.codex/scripts/harness-fresh-agent.mjs"; [ -f "$f" ] || exit 0; i=$(cat); case "$i" in *spawn_agent*|*wait_agent*|*send_message*) printf "%s" "$i" | exec node "$f";; esac; exit 0'`,
    statusMessage: FRESH_AGENT_STATUS,
    timeout: 10,
  };
}
// Denies the orchestrator main session's own writes to product code, tests and contracts (see harness-write-guard.mjs).
// Main may coordinate sibling worktrees without its own record; the script checks registered write targets.
// Stage runners set HARNESS_STAGE_EXECUTION_ID. Codex matchers are not relied on, the script checks the tool.
const WRITE_GUARD_STATUS = 'Guarding Harness orchestrator writes';
export function codexWriteGuardHook() {
  return {
    type: 'command',
    command: `sh -c '[ -n "$HARNESS_STAGE_EXECUTION_ID" ] && exit 0; r=$(git rev-parse --show-toplevel 2>/dev/null) || exit 0; f="$r/.codex/scripts/harness-write-guard.mjs"; [ -f "$f" ] || exit 0; i=$(cat); case "$i" in *apply_patch*|*Bash*|*exec_command*|*shell_command*) printf "%s" "$i" | exec node "$f";; esac; exit 0'`,
    statusMessage: WRITE_GUARD_STATUS,
    timeout: 10,
  };
}
const ORCHESTRATOR_STATUS = 'Running Harness orchestrator hook';
export function codexOrchestratorStopHook() {
  return { type: 'command', command: `sh -c 'r=$(git rev-parse --show-toplevel 2>/dev/null) || exit 0; f="$r/.harness/scripts/harness-orchestrator-stop.mjs"; [ -f "$f" ] && exec node "$f"; exit 0'`, statusMessage: 'Checking Harness continuation', timeout: 10 };
}
const RETIRED_EVENTS = ['UserPromptSubmit', 'PostToolUse', 'Stop'];
const retiredStartup = (item) => item?.type === 'command' && item.statusMessage === ORCHESTRATOR_STATUS
  && item.command === `sh -c 'r=$(git rev-parse --show-toplevel 2>/dev/null) || exit 0; f="$r/.codex/scripts/harness-orchestrator-hook.mjs"; [ -f "$f" ] || exit 0; grep -qs harness-orchestrator-hook.mjs "$r/.codex/hooks.json" && exit 0; exec node "$f"'`;
const retiredGroup = (group) => Array.isArray(group?.hooks) && group.hooks.some(retiredStartup);
const OWNED_HOOKS = [...SUBAGENT_EVENTS.map((event) => ({ event, status: SUBAGENT_STATUS, handler: codexSubagentHook })), { event: 'PreToolUse', status: FRESH_AGENT_STATUS, handler: codexFreshAgentHook }, { event: 'PreToolUse', status: WRITE_GUARD_STATUS, handler: codexWriteGuardHook }, { event: 'Stop', status: 'Checking Harness continuation', handler: codexOrchestratorStopHook }];

// Keep the exact command from the provider-neutral release. Codex invalidates
// stored trust if an installer rewrites even an equivalent command.
const compatibleHook = (handler, desired) => {
  const legacy = desired.command
    .replace('f="${HARNESS_WORKSPACE_ROOT:-.}/.codex/scripts/', 'r="${HARNESS_WORKSPACE_ROOT:-.}"; f="$r/.codex/scripts/')
    .replace('f="$r/.codex/scripts/', 'd="$r/.harness/scripts"; [ -d "$d" ] || d="$r/.codex/scripts"; f="$d/');
  // A subagent hook registered with the earlier 10 second limit stays as it is: rewriting it would switch the hook off until it is trusted again.
  const timeouts = desired.statusMessage === SUBAGENT_STATUS ? [desired.timeout, 10] : [desired.timeout];
  return [desired.command, legacy].some((command) => timeouts.some((timeout) =>
    codexHookTrustHash('', handler) === codexHookTrustHash('', { ...desired, command, timeout })));
};

export async function syncCodexSubagentHook(env = process.env, { retireStartupOnly = false } = {}) {
  const configuredPath = join(codexHome(env), 'hooks.json');
  // Account managers can share hooks.json by symlink. Write its target so all accounts keep the same file.
  const path = await realpath(configuredPath).catch(async (error) => {
    if (error.code !== 'ENOENT') throw error;
    const existing = await lstat(configuredPath).catch((failure) => failure.code === 'ENOENT' ? null : Promise.reject(failure));
    if (existing) throw error;
    return configuredPath;
  });
  const text = await readFile(path, 'utf8').catch((error) => error.code === 'ENOENT' ? null : Promise.reject(error));
  const config = text === null ? { hooks: {} } : JSON.parse(text);
  if (!config || typeof config !== 'object' || Array.isArray(config) || (config.hooks !== undefined && (typeof config.hooks !== 'object' || Array.isArray(config.hooks)))) throw new Error(`Invalid Codex hooks configuration: ${path}`);
  config.hooks ||= {};
  let changed = false;
  for (const event of RETIRED_EVENTS) {
    const groups = config.hooks[event];
    if (!Array.isArray(groups) || !groups.some(retiredGroup)) continue;
    const kept = groups.map((group) => {
      if (!retiredGroup(group)) return group;
      const hooks = group.hooks.filter((handler) => !retiredStartup(handler));
      return { ...group, hooks };
    });
    // Keep group slots for other hooks: Codex stores their trust by event, group index and handler index.
    if (kept.every((group) => Array.isArray(group?.hooks) && !group.hooks.length)) delete config.hooks[event];
    else config.hooks[event] = kept;
    changed = true;
  }
  if (!retireStartupOnly) for (const { event, status, handler } of OWNED_HOOKS) {
    const want = handler();
    const groups = Array.isArray(config.hooks[event]) ? config.hooks[event] : [];
    const owned = groups.flatMap((group) => group.hooks || []).filter((item) => item?.statusMessage === status);
    if (owned.length === 1 && compatibleHook(owned[0], want)) continue;
    const kept = groups.map((group) => ({ ...group, hooks: (group.hooks || []).filter((item) => item?.statusMessage !== status) })).filter((group) => group.hooks.length);
    config.hooks[event] = [...kept, { hooks: [want] }];
    changed = true;
  }
  if (!changed) return { path, changed: false };
  await mkdir(dirname(path), { recursive: true });
  if (text !== null) await writeFile(`${path}.harness-backup-${Date.now()}`, text, { flag: 'wx', mode: 0o600 });
  const temporary = `${path}.${process.pid}.tmp`;
  await writeFile(temporary, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  await rename(temporary, path);
  return { path, changed: true };
}

const sortedKeys = (value) => Array.isArray(value) ? value.map(sortedKeys) : value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, sortedKeys(value[key])])) : value;

// Codex trusts a hook by this hash (reverse-engineered from recorded trust entries): sha256 over the key-sorted JSON of
// {event_name, hooks:[handler]} with the handler's default `async: false` filled in. Changing a hook's command changes it.
export function codexHookTrustHash(eventName, handler) {
  return createHash('sha256').update(JSON.stringify(sortedKeys({ event_name: eventName, hooks: [{ async: false, ...handler }] }))).digest('hex');
}

// Codex (0.171) deprecates `[features].multi_agent`: it only controls the V1 fallback and Codex prints a warning on every
// invocation. Multi-agent tools are on by default; `[agents].enabled = false` is the setting that turns them off. Harness
// never writes this key, so this only recognizes it in a user's or project's Codex config for Doctor to report.
export function deprecatedMultiAgentFeature(configText) {
  const text = String(configText || '');
  const table = text.split(/^[ \t]*\[/m).find((section) => /^features\][ \t]*(?:#.*)?(?:\r?\n|$)/.test(section));
  return /^[ \t]*multi_agent[ \t]*=/m.test(table || '') || /^[ \t]*features\.multi_agent[ \t]*=/m.test(text.split(/^[ \t]*\[/m)[0]);
}

// Codex runs a hook only after the user trusts it with `/hooks`; trust is recorded in
// `$CODEX_HOME/config.toml` as `[hooks.state."<hooks.json>:<event>:<group>:<handler>"]` with a trusted hash.
export async function inspectCodexHookTrust(env = process.env) {
  const home = codexHome(env), hooksPath = join(home, 'hooks.json');
  const configPath = join(home, 'config.toml');
  const text = await readFile(hooksPath, 'utf8').catch((error) => error.code === 'ENOENT' ? null : Promise.reject(error));
  const hooks = text ? JSON.parse(text).hooks || {} : {};
  const config = await readFile(configPath, 'utf8').catch((error) => error.code === 'ENOENT' ? '' : Promise.reject(error));
  const ponytailTable = config.split(/^[ \t]*\[/m).find((section) => /^plugins\."ponytail@ponytail"\]/.test(section));
  const ponytail_config_path = /^[ \t]*enabled[ \t]*=[ \t]*true\b/m.test(ponytailTable || '') ? configPath : null;
  const deprecated_multi_agent_config_path = deprecatedMultiAgentFeature(config) ? configPath : null;
  const trusted = new Map();
  let current = null;
  for (const line of config.split('\n')) {
    const header = /^\s*\[hooks\.state\."(.+)"\]\s*$/.exec(line);
    if (header) { current = header[1]; continue; }
    if (/^\s*\[/.test(line)) { current = null; continue; }
    const hash = /^\s*trusted_hash\s*=\s*"sha256:([0-9a-f]{64})"/.exec(line)?.[1];
    if (current && hash) trusted.set(current, hash);
  }
  const missing = [], untrusted = [];
  for (const event of SUBAGENT_EVENTS) {
    const groups = Array.isArray(hooks[event]) ? hooks[event] : [];
    const slots = groups.flatMap((group, groupIndex) => (group.hooks || []).map((handler, handlerIndex) => ({ handler, key: `${hooksPath}:${snake(event)}:${groupIndex}:${handlerIndex}` }))).filter(({ handler }) => handler?.statusMessage === SUBAGENT_STATUS);
    if (!slots.length) missing.push(event);
    else if (!slots.some(({ key, handler }) => trusted.get(key) === codexHookTrustHash(snake(event), handler))) untrusted.push(event);
  }
  const freshGroups = Array.isArray(hooks.PreToolUse) ? hooks.PreToolUse : [];
  const freshSlots = freshGroups.flatMap((group, groupIndex) => (group.hooks || []).map((handler, handlerIndex) => ({ handler, key: `${hooksPath}:pre_tool_use:${groupIndex}:${handlerIndex}` }))).filter(({ handler }) => handler?.statusMessage === FRESH_AGENT_STATUS);
  const freshAgentCheck = !freshSlots.length ? 'missing' : !freshSlots.some(({ handler }) => handler.command === codexFreshAgentHook().command) ? 'outdated' : freshSlots.some(({ key, handler }) => trusted.get(key) === codexHookTrustHash('pre_tool_use', handler)) ? 'trusted' : 'untrusted';
  const slotState = (event, status) => {
    const slots = (Array.isArray(hooks[event]) ? hooks[event] : []).flatMap((group, groupIndex) => (group.hooks || []).map((item, handlerIndex) => ({ item, key: `${hooksPath}:${snake(event)}:${groupIndex}:${handlerIndex}` }))).filter(({ item }) => item?.statusMessage === status);
    return !slots.length ? 'missing' : slots.some(({ key, item }) => trusted.get(key) === codexHookTrustHash(snake(event), item)) ? 'trusted' : 'untrusted';
  };
  const retired_startup = RETIRED_EVENTS.some((event) => Array.isArray(hooks[event]) && hooks[event].some(retiredGroup));
  const writeGuard = slotState('PreToolUse', WRITE_GUARD_STATUS);
  return { trusted: !missing.length && !untrusted.length, missing, untrusted, fresh_agent_check: freshAgentCheck, write_guard: writeGuard, continuation_guard: slotState('Stop', 'Checking Harness continuation'), retired_startup, hooks_path: hooksPath, ponytail_config_path, deprecated_multi_agent_config_path };
}

export { findRollout } from '../../../.harness/src/providers/codex-rollouts.mjs';
