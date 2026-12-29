#!/usr/bin/env node
// Codex PreToolUse hook: refuse to start an agent that Harness requires to be fresh with a forked conversation.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { codexTaskName } from '../src/workflow/harness-ids.mjs';
import { unconfirmedIntentDecision } from '../src/stakeholders/start-guard.mjs';

export const FRESH_AGENT_TYPES = [
  'code_researcher', 'contract_reviewer', 'diagram_creator', 'e2e_test_runner', 'execution_runner',
  'frontend_designer', 'frontend_implementation_agent', 'frontend_visual_reviewer', 'human_approver',
  'implementation_agent', 'invariant_boundary_decider', 'knowledge_claim_extractor', 'knowledge_principle_reviewer',
  'knowledge_principle_synthesizer', 'knowledge_source_researcher', 'plan_reviewer', 'plan_ticket_reviewer', 'pr_author', 'requirements_gap_reviewer',
  'spec_adversarial_reviewer', 'spec_reviewer', 'stakeholder_persona', 'standards_reviewer',
  'tactical_contract_reviewer', 'design_consistency_reviewer', 'interface_section_writer', 'tactical_designer', 'tactical_implementation_agent', 'ticket_implementer', 'to_ticket', 'workflow_stage', 'workflow_stage_solo',
];

// Helper agents run on the configured low-performance model of the consumer, not on the parent's. An agent profile file
// cannot carry that value without making every installed copy differ from its source (lock hashes, Doctor drift, setup
// changes), so the start itself is checked here against agents.codex in .harness/harness.yaml.
export const HELPER_SKILLS = { interface_section_writer: 'interface-section-writer', plan_ticket_reviewer: 'plan-review', plan_reviewer: 'plan-review', invariant_boundary_decider: 'invariant-boundary-decision', code_researcher: 'code-research', stakeholder_persona: 'stakeholder-persona', requirements_gap_reviewer: 'requirements-gap-review', tactical_contract_reviewer: 'tactical-contract-review', design_consistency_reviewer: 'design-consistency-review' };

function workflowWorktreeRoot(start) {
  let directory = typeof start === 'string' ? start : '';
  for (let depth = 0; directory && depth < 12; depth += 1) {
    if (existsSync(join(directory, '.io/worktree.json'))) return directory;
    const parent = dirname(directory);
    if (parent === directory) return null;
    directory = parent;
  }
  return null;
}

// The configured { model, reasoning_effort } of a helper type in a workflow worktree, or null when it cannot be read.
// The writer of technology.md reads many web pages; a project may give it a stronger model than its other section writers with
// agents.<provider>.technology_research_model (and _reasoning_effort). Codex hides the message from the hook, so the task name tells.
export const TECHNOLOGY_TASK = 'technology';
export function helperBinding(agentType, cwd, taskName = '') {
  try {
    const skill = HELPER_SKILLS[agentType], root = skill && workflowWorktreeRoot(cwd);
    if (!root) return null;
    const guide = readFileSync(join(root, `.harness/internal-skills/${skill}/GUIDE.md`), 'utf8');
    const tier = /^---\r?\n(?:[^\n]*\r?\n)*?model_tier:[ \t]*["']?([a-z_]+)["']?[ \t]*\r?\n/.exec(guide)?.[1];
    if (!tier) return null;
    const lines = readFileSync(join(root, '.harness/harness.yaml'), 'utf8').split(/\r?\n/);
    const value = (key) => {
      let inAgents = false, inCodex = false;
      for (const line of lines) {
        if (/^\S/.test(line)) { inAgents = /^agents:\s*(#.*)?$/.test(line); inCodex = false; continue; }
        if (!inAgents) continue;
        if (/^ {2}\S/.test(line)) { inCodex = /^ {2}codex:\s*(#.*)?$/.test(line); continue; }
        const match = inCodex && new RegExp(`^ {4}${key}:[ \\t]*(.*?)[ \\t]*$`).exec(line);
        if (match) return match[1].replace(/\s+#.*$/, '').replace(/^(["'])(.*)\1$/, '$2');
      }
      return null;
    };
    const research = agentType === 'interface_section_writer' && String(taskName).includes(TECHNOLOGY_TASK) && value('technology_research_model');
    const model = research || value(`${tier}_model`), reasoning_effort = (research && value('technology_research_reasoning_effort')) || value(`${tier}_reasoning_effort`);
    return model && reasoning_effort ? { model, reasoning_effort } : null;
  } catch { return null; }
}

// The exact values the hook will accept, for the caller to read before its first start; unreadable bindings are left out.
export function helperSpawnBindings(cwd) {
  return Object.keys(HELPER_SKILLS).flatMap((agent_type) => {
    const binding = helperBinding(agent_type, cwd);
    const research = binding && agent_type === 'interface_section_writer' ? helperBinding(agent_type, cwd, TECHNOLOGY_TASK) : null;
    const own = research && (research.model !== binding.model || research.reasoning_effort !== binding.reasoning_effort);
    return binding ? [{ agent_type, fork_turns: 'none', ...binding }, ...(own ? [{ agent_type, task_name: TECHNOLOGY_TASK, fork_turns: 'none', ...research }] : [])] : [];
  });
}

export function freshAgentDecision(event) {
  if (event?.hook_event_name !== 'PreToolUse' || !/spawn_agent$/.test(event.tool_name || '')) return null;
  const input = event.tool_input || {};
  if (!FRESH_AGENT_TYPES.includes(input.agent_type)) return null;
  if (input.fork_turns === 'none') {
    const binding = helperBinding(input.agent_type, event.cwd, input.task_name);
    if (!binding || (input.model === binding.model && input.reasoning_effort === binding.reasoning_effort)) return null;
    return `Harness: ${input.agent_type} runs on the binding configured for its own tier, not the caller's. Nothing was started. Call spawn_agent again with fork_turns "none", model "${binding.model}" and reasoning_effort "${binding.reasoning_effort}" (it received model ${input.model ?? 'unset'} and reasoning_effort ${input.reasoning_effort ?? 'unset'}); this denial is not a stage failure, so do not call finish or fail because of it.`;
  }
  return `Harness: ${input.agent_type} must start with a fresh context. Nothing was started. Call spawn_agent again with fork_turns "none" and pass what it needs in the message; this denial is not a stage failure, so do not call finish or fail because of it.`;
}

// One ticket has one ticket_implementer: two agents in the same ticket worktree overwrite each other's edits and test runs.
// The first start of a ticket, found by the handoff file its message names, takes the ticket for that stage execution;
// a later start under another task name is refused and sent to the holder with followup_task. The holder's own name may
// start again, for a start that failed or an agent that is gone.
const HANDOFF_PATH = /((?:\/[^\s"'`]*\/)?\.io\/runtime\/executions\/[^/\s"'`]+)\/ticket-handoffs\/([^/\s"'`]+)\.md/;
export function ticketLockDecision(event) {
  if (event?.hook_event_name !== 'PreToolUse' || !/spawn_agent$/.test(event.tool_name || '')) return null;
  const input = event.tool_input || {};
  if (input.agent_type !== 'ticket_implementer') return null;
  const found = String(input.message || '').match(HANDOFF_PATH);
  if (!found) return null;
  const [, named, ticket] = found;
  const execution = named.startsWith('/') ? named : join(event.cwd || '.', named);
  if (!existsSync(execution)) return null;
  const name = String(input.task_name || '').trim();
  const path = join(execution, 'ticket-locks.json');
  let locks = {};
  try { locks = JSON.parse(readFileSync(path, 'utf8')) || {}; } catch { locks = {}; }
  const holder = locks[ticket]?.task_name;
  if (holder && holder !== name) {
    return `Harness: ticket ${ticket} already has its ticket_implementer "${holder}" in this stage execution, and one ticket has one implementer: a second agent in the same worktree overwrites the first one's edits. Nothing was started. Send the new work to it with followup_task target "${holder}". If that agent is gone, start it again with task_name "${holder}". This denial is not a stage failure, so do not call finish or fail because of it.`;
  }
  if (!holder) {
    locks[ticket] = { task_name: name, at: new Date().toISOString() };
    try { writeFileSync(path, `${JSON.stringify(locks, null, 2)}\n`); } catch { /* an unwritable lock never blocks a start */ }
  }
  return null;
}

// send_message does not start an agent whose turn has ended; followup_task does, and it reaches a running one too. A stage worker
// once sent the next work for its ticket to an implementer that had been stopped, and waited for it for nothing.
function ticketHolders(cwd) {
  let directory = typeof cwd === 'string' ? cwd : '';
  for (let depth = 0; directory && depth < 12; depth += 1) {
    const path = join(directory, '.io/runtime/orchestrator/state.json');
    if (existsSync(path)) {
      let state;
      try { state = JSON.parse(readFileSync(path, 'utf8')); } catch { return new Map(); }
      const holders = new Map();
      for (const entry of Object.values(state?.stages || {})) {
        if (entry?.status !== 'running' || !entry.execution_id) continue;
        let locks = {};
        try { locks = JSON.parse(readFileSync(join(directory, '.io/runtime/executions', String(entry.execution_id), 'ticket-locks.json'), 'utf8')) || {}; } catch { continue; }
        for (const [ticket, lock] of Object.entries(locks)) if (lock?.task_name) holders.set(lock.task_name, ticket);
      }
      return holders;
    }
    const parent = dirname(directory);
    if (parent === directory) break;
    directory = parent;
  }
  return new Map();
}
export function ticketMessageDecision(event) {
  if (event?.hook_event_name !== 'PreToolUse' || !/send_message$/.test(event.tool_name || '') || !event.agent_id) return null;
  const target = String(event.tool_input?.target ?? '').trim().replace(/\/+$/, '');
  const name = target.split('/').pop();
  const ticket = name ? ticketHolders(event.cwd).get(name) : undefined;
  if (!ticket) return null;
  return `Harness: "${name}" is the ticket_implementer of ticket ${ticket}, and send_message does not start an agent whose turn has ended. Nothing was sent. Send the same message with followup_task target "${target}" instead (it also reaches an implementer that is still running), then wait for it.`;
}

// While a stage execution runs, the orchestrator must wait for its worker with the full wait (no short polling) and must not
// message the worker (send_message does not start a worker whose turn ended; followup_task does).
export const WAIT_TIMEOUT_MS = 600000;

// The running stages of the workspace whose orchestrator state (.io/runtime/orchestrator) the event's cwd sits in: [{ stage, taskName }].
export function runningStageWorkers(cwd) {
  let directory = typeof cwd === 'string' ? cwd : '';
  for (let depth = 0; directory && depth < 12; depth += 1) {
    const io = join(directory, '.io/runtime/orchestrator');
    for (const file of ['workflow.json', 'state.json']) {
      const path = join(io, file);
      if (!existsSync(path)) continue;
      try {
        const parsed = JSON.parse(readFileSync(path, 'utf8'));
        const state = file === 'workflow.json' ? parsed.state : parsed;
        return Object.entries(state?.stages || {})
          .filter(([, entry]) => entry?.status === 'running' && entry.execution_id)
          .map(([stage, entry]) => ({ stage, taskName: codexTaskName(stage, entry.execution_id) }));
      } catch { return []; }
    }
    const parent = dirname(directory);
    if (parent === directory) break;
    directory = parent;
  }
  return [];
}

// A short wait, or one without a timeout (Codex then waits 30 s), only makes the agent poll and resend its context. The wait is
// lengthened in place instead of refused: a refusal costs one more model call. wait_agent still returns as soon as an agent reports.
export function waitInputFix(event) {
  if (event?.hook_event_name !== 'PreToolUse' || !/wait_agent$/.test(event.tool_name || '')) return null;
  const input = event.tool_input || {};
  if (input.timeout_ms >= WAIT_TIMEOUT_MS || !runningStageWorkers(event.cwd).length) return null;
  return { ...input, timeout_ms: WAIT_TIMEOUT_MS };
}

export function workerMessageDecision(event) {
  if (event?.hook_event_name !== 'PreToolUse') return null;
  const name = event.tool_name || '';
  const input = event.tool_input || {};
  if (/send_message$/.test(name)) {
    // A ticket implementer's final report reaches its parent by itself; a message before that only wakes the parent, which then waits again.
    if (event.agent_id && event.agent_type === 'ticket_implementer') return 'Harness: a ticket implementer sends no messages; your parent gets your final report when your turn ends. Nothing was sent. Continue with the ticket and put this into that report. If a decision stops you, end your turn with the report now.';
    const workers = runningStageWorkers(event.cwd);
    // The orchestrator only waits for the stage's result: a worker that asked it a question once waited for an answer nobody gave.
    if (event.agent_id && workers.length && /^\/?root\/?$/.test(String(input.target ?? '').trim())) return 'Harness: the main orchestrator waits for the result of this stage and answers no messages. Nothing was sent. Decide from your assignment and the GUIDE and continue; when that is not possible, submit your result with the reason. Do not wait for an answer.';
    const text = JSON.stringify(input);
    const target = workers.find((worker) => text.includes(worker.taskName));
    if (!target) return null;
    return `Harness: ${target.stage} is a running stage worker, and send_message does not start a worker whose turn has ended. Nothing was sent. Use followup_task with the worker's agent id (/root/${target.taskName}) and the message instead, then wait with wait_agent timeout_ms ${WAIT_TIMEOUT_MS}. This denial is not a stage failure, so do not call finish or fail because of it.`;
  }
  return null;
}

export async function runFreshAgentHook() {
  try {
    let text = '';
    for await (const chunk of process.stdin) text += chunk;
    const event = JSON.parse(text);
    const reason = unconfirmedIntentDecision(event) ?? freshAgentDecision(event) ?? ticketLockDecision(event) ?? ticketMessageDecision(event) ?? workerMessageDecision(event);
    const updatedInput = reason ? null : waitInputFix(event);
    if (reason || updatedInput) process.stdout.write(`${JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', ...(reason ? { permissionDecision: 'deny', permissionDecisionReason: reason } : { permissionDecision: 'allow', updatedInput }) } })}\n`);
  } catch (error) { process.stderr.write(`${error.message}\n`); }
}

if (import.meta.url === `file://${process.argv[1]}`) await runFreshAgentHook();
