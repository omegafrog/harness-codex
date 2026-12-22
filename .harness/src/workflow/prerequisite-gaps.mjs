// A ticket implementer that finds a completed prerequisite ticket wrong or incomplete declares it in one JSON line of its report.
// The stage worker once left such a gap out of its result, and the next runs never heard of it. Harness reads the helper's own
// recorded report and compares; the declaration carries the meaning, no wording is interpreted.
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { stageExecutionPaths } from './session-output.mjs';

export const GAP_LINE = '{"ticket":"<this ticket>","ticket_progress":[{"item":"<checklist item id>","state":"done or remaining","files":["<file that implements it>"],"notes":"<for remaining: what stops it>"}],"prerequisite_gaps":[{"owner_ticket":"<ticket id>","gap":"<what its code lacks, and which document sentence requires it>"}]}';
const MAX_REFUSALS = 2;
const filled = (value) => typeof value === 'string' && value.trim() !== '';

// The latest declaration per ticket; a later one (also an empty list) replaces the earlier.
export function declaredGaps(lines) {
  const gaps = new Map();
  for (const line of lines.split('\n')) {
    let event;
    try { event = JSON.parse(line); } catch { continue; }
    if (event?.event !== 'SubagentStop' || event.agent_type !== 'ticket_implementer' || typeof event.result !== 'string') continue;
    for (const row of event.result.split('\n')) {
      const text = row.trim().replace(/^`+|`+$/g, '');
      if (!text.startsWith('{')) continue;
      let entry;
      try { entry = JSON.parse(text); } catch { continue; }
      if (filled(entry?.ticket) && Array.isArray(entry.prerequisite_gaps)) gaps.set(entry.ticket, entry.prerequisite_gaps.filter((gap) => filled(gap?.owner_ticket) && filled(gap?.gap)));
    }
  }
  return gaps;
}

// null when the result names the owner of every declared gap, else { gate, message, instruction }. A question to the user is no
// end of the work, and after two refusals the result is taken: a worker that cannot repair it must not loop for ever.
export async function droppedGapRejection({ root, input, raw }) {
  const result = raw?.result;
  const assigned = input.context?.plan_ids;
  if (!assigned?.length || !result || result.questions?.length) return null;
  const { directory } = stageExecutionPaths(root, input.execution_id, { create: false });
  const gaps = declaredGaps(await readFile(join(directory, 'subagents.jsonl'), 'utf8').catch(() => ''));
  const list = (value) => (Array.isArray(value) ? value : []);
  const named = new Set([result.owner_ticket, ...list(result.other_dependency_gaps).map((entry) => entry?.owner_ticket), ...list(result.deferred_tickets).map((entry) => entry?.owner_ticket)]);
  const done = list(result.completed_plan_ids);
  const dropped = assigned.filter((ticket) => !done.includes(ticket))
    .flatMap((ticket) => (gaps.get(ticket) || []).filter(({ owner_ticket: owner }) => !assigned.includes(owner) && !named.has(owner)).map((gap) => ({ ticket, ...gap })));
  if (!dropped.length) return null;
  const recordPath = join(directory, 'prerequisite-gaps.json');
  const refusals = Number(await readFile(recordPath, 'utf8').then((text) => JSON.parse(text).refusals, () => 0)) || 0;
  await writeFile(recordPath, `${JSON.stringify({ refusals: refusals + 1, dropped }, null, 2)}\n`);
  if (refusals >= MAX_REFUSALS) return null;
  return {
    gate: 'prerequisite_gap_check',
    message: `the implementer reported a gap in a prerequisite ticket that this result does not name: ${dropped.map(({ ticket, owner_ticket: owner, gap }) => `${ticket} needs ${owner}: ${gap}`).join('; ')}`,
    instruction: 'With at least one completed ticket, name it in the result.deferred_tickets entry of the ticket that needs it (owner_stage tactical-code, owner_ticket, dependency_gap). Without one, submit blocked / DEPENDENCY_INCOMPLETE with owner_stage tactical-code, owner_ticket and dependency_gap, further owners in other_dependency_gaps. When the documents or the code show that the gap is not real, have that implementer check it again with a followup; its newer report replaces this one.',
  };
}
