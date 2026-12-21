// Uncommitted files an earlier run's helper wrote into the shared workspace for a ticket. Nobody owns such a draft any more, but it
// conflicts with the finished ticket on every integration, because an uncommitted change there normally is the user's.
// The proof uses only what Harness recorded: the file was clean when a run of this ticket started, has kept its present content since
// the start of the next run, and was last written while a ticket_implementer of that run was at work. Anything else is the user's.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

const json = (path) => { try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return null; } };

// The runs of the plan set that recorded their start, oldest first: [{ id, at, files, planIds }].
function recordedRuns(root, planSetId) {
  const inputs = join(root, '.io', planSetId, 'tactical-code');
  if (!existsSync(inputs)) return [];
  return readdirSync(inputs).flatMap((id) => {
    const path = join(root, '.io/runtime/executions', id, 'document-baseline.json');
    const files = json(path)?.files;
    const context = json(join(inputs, id, 'input.json'))?.context;
    return files && context ? [{ id, at: statSync(path).mtimeMs, files, planIds: context.plan_ids || [context.plan_id] }] : [];
  }).sort((a, b) => a.at - b.at);
}

function implementerAtWork(root, id, time) {
  const spans = new Map();
  let text = '';
  try { text = readFileSync(join(root, '.io/runtime/executions', id, 'subagents.jsonl'), 'utf8'); } catch { return false; }
  for (const line of text.split('\n').filter(Boolean)) {
    let event;
    try { event = JSON.parse(line); } catch { continue; }
    if (event.agent_type !== 'ticket_implementer') continue;
    const at = Date.parse(event.recorded_at);
    if (event.event === 'SubagentStart') spans.set(event.agent_id, { start: at, end: null });
    else if (event.event === 'SubagentStop' && spans.has(event.agent_id)) spans.get(event.agent_id).end = at;
  }
  return [...spans.values()].some(({ start, end }) => end !== null && time >= start && time <= end);
}

// Returns path -> id of the earlier run that wrote the draft, or null.
export function earlierDrafts({ root, planSetId, ticketId, executionId }) {
  let runs = null;
  const claims = new Map();
  const claimedByOther = (planIds, path) => planIds.some((id) => {
    if (id === ticketId) return false;
    if (!claims.has(id)) claims.set(id, new Set(json(join(root, '.io/runtime/tickets', planSetId, `${id}.json`))?.changed_paths || []));
    return claims.get(id).has(path);
  });
  return (path) => {
    if (!planSetId) return null;
    const target = join(root, path);
    if (!existsSync(target)) return null;
    runs ??= recordedRuns(root, planSetId);
    let index = runs.findIndex(({ id }) => id === executionId);
    const hash = createHash('sha256').update(readFileSync(target)).digest('hex');
    if (index < 0 || runs[index].files[path] !== hash) return null;
    while (index >= 0 && runs[index].files[path] === hash) index -= 1;
    const writer = runs[index];
    if (!writer || Object.hasOwn(writer.files, path) || !writer.planIds.includes(ticketId) || claimedByOther(writer.planIds, path)) return null;
    return implementerAtWork(root, writer.id, statSync(target).mtimeMs) ? writer.id : null;
  };
}
