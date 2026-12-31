// Port: a worker that is named by the runner (/root/<task>), registers itself with its first command, reads one assignment file and
// submits with its own receive command. A provider whose hooks bind the worker and record its last message has no entry here.
// Each entry is the wording of that provider's own tools; the steps are the same.
// The terminal sandbox of Antigravity hides the Git directory of a linked worktree and the records of other conversations. A Harness command
// that starts inside it can only fail and be run again.
export const ANTIGRAVITY_SHELL = 'Run every `node .harness/…` command and every Git command with BypassSandbox: true from the first time: they need the Git directory and the conversation records, which the sandbox hides. Leave the sandbox on for all other commands.';

const PORTS = {
  codex: {
    start: (ready, name) => `The worker does not exist yet: your next call is spawn_agent, not another runner command. Call it once with task_name=task_name, agent_type=subagent_type, fork_turns=none, model, reasoning_effort=effort and message=prompt, every line of it unchanged. ${ready ? 'That worker has everything: send it nothing and do not bind it. Wait with wait_agent timeout_ms 600000, then run node .harness/scripts/harness.mjs next.' : `Then run node .harness/scripts/harness.mjs next --bind-worker ${name}, send its assignment_path and receive_command to that worker with followup_task, and wait with wait_agent timeout_ms 600000.`} Only when your own spawn_agent call already returned this task_name, do not spawn another: run next. Never send this execution to an agent with another name: it belongs to an earlier execution. A fresh-context hook denial started nothing; retry spawn with fork_turns=none.`,
    resume: 'Resume this same worker with followup_task.',
    wait: 'The bound worker is still working. Do not end the turn and do not send a status or final message. Wait for the worker with the provider wait tool (for example wait_agent with timeout_ms 600000), then run `node .harness/scripts/harness.mjs next` again and follow the returned kind.',
    submitted: '',
    helpers: null,
  },
  antigravity: {
    start: () => 'The worker does not exist yet: your next call is invoke_subagent, not another runner command. Call it once with TypeName=subagent_type, Role=task_name and Prompt=prompt, every line of it unchanged; do not pass Workspace. That worker has everything: send it nothing. Then end your turn without a message to the user: its message wakes you, and you run `node .harness/scripts/harness.mjs next`. Do not poll, and start no second worker for this execution. ' + ANTIGRAVITY_SHELL,
    resume: 'Resume this same worker with send_message (Recipient is the conversationId that invoke_subagent returned for it).',
    wait: 'The worker is still working. End your turn without a message to the user and do not poll: its message wakes you. Then run `node .harness/scripts/harness.mjs next` again and follow the returned kind.',
    submitted: ' After `received`, tell the agent that started you with one send_message that says only `submitted`, and end your turn.',
    helpers: ({ agent_type }) => `- TypeName "${agent_type}"`,
    helperIntro: 'Helper agents: start each one with a direct invoke_subagent call that names its TypeName exactly as listed and gives only what the guide says it needs; its model is set by its profile. Where a text says spawn_agent, it means invoke_subagent. Then end your turn: the helper\'s message wakes you with its result. Do not poll.',
  },
};

export const workerPort = (provider) => PORTS[provider] ?? null;
export const submitsItself = (provider) => Object.hasOwn(PORTS, provider ?? '');
