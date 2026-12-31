#!/usr/bin/env node
// Antigravity has no sub-agent events: a sub-agent is a conversation of its own that starts and stops. This turns the start and the end of a
// helper conversation into the event the shared recorder takes. Stage workers register and submit themselves, so they are left out.
import { spawnSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ANTIGRAVITY_SHELL } from '../src/providers/worker-port.mjs';
import { finalText, startedAgents, transcriptPath, transcriptRows } from '../src/providers/antigravity-transcripts.mjs';

const answer = (value = {}) => { process.stdout.write(`${JSON.stringify(value)}\n`); process.exit(0); };
const WORKER = /harness-execution: /;
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Who started `child`: the root conversation or an agent below it.
async function starter(root, child, depth = 0) {
  const agents = startedAgents(await transcriptRows(root) ?? []);
  const own = agents.find((agent) => agent.id === child);
  if (own) return { parent: root, agent: own, via: null };
  if (depth >= 3) return null;
  for (const agent of agents) {
    const found = await starter(agent.id, child, depth + 1);
    if (found) return found.via ? found : { ...found, via: agent };
  }
  return null;
}

try {
  const workspace = realpathSync(join(dirname(fileURLToPath(import.meta.url)), '../..'));
  let text = '';
  for await (const chunk of process.stdin) text += chunk;
  const event = JSON.parse(text), child = event.conversationId, root = event.rootConversationId;
  const isWorktree = () => existsSync(join(workspace, '.io/worktree.json'));
  if (child && child === root && event.hookEventName === 'SessionStart' && isWorktree()) answer({ injectSteps: [{ systemMessage: { systemMessage: ANTIGRAVITY_SHELL } }] });
  if (!child || !root || child === root || (event.hookEventName === 'Stop' && event.fullyIdle !== true)) answer();
  if (!isWorktree()) answer();
  // The answer of the start call is written while the sub-agent already starts.
  let found = null;
  for (let attempt = 0; !found && attempt < 10; attempt += 1) { if (attempt) await wait(300); found = await starter(root, child); }
  if (!found?.agent.type || WORKER.test(found.agent.prompt)) answer();
  const name = found.via && /--agent-id (\/root\/[A-Za-z0-9_-]+)/.exec(found.via.prompt)?.[1];
  const stop = event.hookEventName === 'Stop';
  const forwarded = { hook_event_name: stop ? 'SubagentStop' : 'SubagentStart', session_id: root, agent_id: child, agent_type: found.agent.type, cwd: workspace,
    ...(name ? { parent_agent_id: name } : {}), agent_transcript_path: await transcriptPath(child), ...(stop ? { last_assistant_message: finalText(await transcriptRows(child) ?? []) } : {}) };
  const run = spawnSync(process.execPath, [join(workspace, '.harness/scripts/harness-agent-event.mjs')], { cwd: workspace, input: JSON.stringify(forwarded), encoding: 'utf8', env: { ...process.env, HARNESS_PROVIDER_ID: 'antigravity' }, timeout: 280_000 });
  if (run.status !== 0) process.stderr.write(run.stderr || '');
  const said = run.stdout?.trim() ? JSON.parse(run.stdout) : null;
  if (stop) answer(said?.decision === 'block' ? { decision: 'continue', reason: said.reason } : {});
  const context = said?.hookSpecificOutput?.additionalContext;
  answer(context ? { injectSteps: [{ systemMessage: { systemMessage: context } }] } : {});
} catch (error) { process.stderr.write(`${error.message}\n`); answer(); }
