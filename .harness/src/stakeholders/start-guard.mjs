// Refuses helpers of the discover stage until there is something to work from: the confirmed intent for the roles, the user's decisions for a review. Synchronous: it runs in a tool hook.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { LEDGER_VERSION } from './discussion.mjs';

const HELPERS = new Set(['stakeholder_persona', 'requirements_gap_reviewer']);
const read = (path) => { try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return null; } };

function workflowOf(cwd) {
  for (let directory = typeof cwd === 'string' ? cwd : '', depth = 0; directory && depth < 12; depth += 1) {
    const io = join(directory, '.io');
    const state = read(join(io, 'runtime/orchestrator/workflow.json'))?.state ?? read(join(io, 'runtime/orchestrator/state.json'));
    if (state) return { io, state };
    const parent = dirname(directory);
    if (parent === directory) return null;
    directory = parent;
  }
  return null;
}

export function unconfirmedIntentDecision(event) {
  if (event?.hook_event_name !== 'PreToolUse') return null;
  const type = event.tool_input?.agent_type ?? event.tool_input?.subagent_type;
  if (!HELPERS.has(type)) return null;
  const found = workflowOf(event.cwd);
  const running = found?.state?.stages?.discover;
  if (running?.status !== 'running' || !running.execution_id) return null;
  const base = join(found.io, 'runtime/stakeholders');
  let planSets = [];
  try { planSets = readdirSync(base); } catch { return null; }
  const planSet = planSets.find((id) => existsSync(join(found.io, id, 'discover', String(running.execution_id))));
  const ledger = planSet && read(join(base, planSet, 'discussion.json'));
  if (ledger?.version !== LEDGER_VERSION) return null;
  if (ledger.intent?.confirmed_by) {
    if (type !== 'requirements_gap_reviewer') return null;
    const heard = new Set([...Object.keys(ledger.proposals ?? {}), ...(ledger.absent ?? []).map((item) => item.persona_id)]);
    if (heard.size >= 4 && !(ledger.issues ?? []).some((issue) => !issue.decision)) return null;
    return 'Harness: there is no requirements draft to review before the user has decided the issues of the discussion. Nothing was started. Go on with the discussion. This denial is not a stage failure.';
  }
  return `Harness: ${type} has nothing to work from until the user's answer on the intent is recorded. Nothing was started. When your assignment has answers, record them first with \`harness-stakeholder-discussion.mjs confirm\` (discussion rules, section 0), then run \`input --round 1\` and start the roles; otherwise return the intent questions. This denial is not a stage failure.`;
}
