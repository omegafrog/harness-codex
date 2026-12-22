// A ticket_implementer once reported its ticket done while five methods the ticket names were missing; the stage worker found
// out only when it tried to integrate, and the same work went back and forth. So when the implementer ends its turn, Harness
// runs the checklist the finish gate uses on its ticket worktree, and sends it back in the same turn while an item is missing.
// The implementer declares its items in the last line of its report; no wording is read. An item it reports as remaining (with
// what stops it) ends the turn: the parent decides about it, and the implementer is not sent back for its own honest answer.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';

export const MAX_STOP_CHECKS = 3;
const filled = (value) => typeof value === 'string' && value.trim() !== '';

// The last line of the report that is a JSON object with a ticket.
export function reportLine(result) {
  if (typeof result !== 'string') return null;
  for (const row of result.split('\n').reverse()) {
    const text = row.trim().replace(/^`+|`+$/g, '');
    if (!text.startsWith('{')) continue;
    try { const entry = JSON.parse(text); if (filled(entry?.ticket)) return entry; } catch { /* not the report line */ }
  }
  return null;
}

const changedIn = (worktree) => {
  const out = execFileSync('git', ['--no-optional-locks', 'status', '--porcelain', '-z', '-uall'], { cwd: worktree, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).split('\0').filter(Boolean);
  const paths = [];
  for (let index = 0; index < out.length; index += 1) { paths.push(out[index].slice(3)); if (out[index][0] === 'R' || out[index][0] === 'C') index += 1; }
  return paths;
};

// -> null (let the turn end) | { block: reason }. root: the workspace that holds .io/ticket-worktrees; directory: the execution's
// runtime directory, where the number of checks per ticket is kept so a worker that cannot repair never loops.
export async function ticketStopCheck({ root, executionId, directory, result }) {
  const base = join(root, '.io/ticket-worktrees', executionId);
  if (!existsSync(base)) return null;
  const counts = (() => { try { return JSON.parse(readFileSync(join(directory, 'ticket-stop-checks.json'), 'utf8')) || {}; } catch { return {}; } })();
  const count = (key) => {
    if ((counts[key] || 0) >= MAX_STOP_CHECKS) return false;
    counts[key] = (counts[key] || 0) + 1;
    try { writeFileSync(join(directory, 'ticket-stop-checks.json'), `${JSON.stringify(counts, null, 2)}\n`); } catch { return false; }
    return true;
  };
  const report = reportLine(result);
  if (!report) {
    return count('@no-report') ? { block: 'Harness: your report has no last line with the JSON object your handoff asks for ({"ticket":...,"ticket_progress":[...],"prerequisite_gaps":[...]}), so your ticket cannot be checked. End your turn again with the same report and that line as its last line.' } : null;
  }
  const ticket = report.ticket;
  const worktree = join(base, ticket);
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(ticket) || !existsSync(join(worktree, '.git'))) return null;
  let planSetId = '';
  try { planSetId = readFileSync(join(base, '.plan-set'), 'utf8').trim(); } catch { return null; }
  if (!planSetId) return null;
  const { evaluateChecklist } = await import('./ticket-checklist.mjs');
  const { committedPaths, landedPaths } = await import('./ticket-ledger.mjs');
  const { readScope } = await import('./read-scope.mjs');
  const progress = (Array.isArray(report.ticket_progress) ? report.ticket_progress : []).filter((entry) => filled(entry?.item)).map((entry) => ({ ...entry, ticket }));
  let landed = [];
  try { landed = landedPaths({ root, planSetId, ticketId: ticket }); } catch { /* no ledger */ }
  const changed = changedIn(worktree);
  const items = await evaluateChecklist({
    // The items come from the workspace, as in the handoff: tickets.json is not committed, so a ticket worktree has none, and
    // the ticket text alone names every AS it mentions (an implementer was sent back for four AS of other tickets).
    root: worktree, checklistRoot: root, planSetId, planId: ticket, progress, changedPaths: [...changed, ...landed], thisRunPaths: changed,
    earlierPaths: committedPaths({ root, planSetId, ticketId: ticket }),
    ownModules: (await readScope({ root, planSetId, planId: ticket }).catch(() => null))?.own_modules || null,
  });
  const declaredOpen = new Set(progress.filter((entry) => entry.state === 'remaining').map((entry) => entry.item));
  // done_when follows the other items; with an item declared open it is open for that reason, not a new one.
  const missing = items.filter((item) => item.state !== 'done' && !declaredOpen.has(item.id) && !(item.kind === 'done_when' && declaredOpen.size));
  if (!missing.length || !count(ticket)) return null;
  return { block: [
    `Harness checked ticket ${ticket} in ${worktree} before your report reaches your parent, and these items are not done:`,
    ...missing.map((item) => `- ${item.id}${item.missing ? `: ${item.missing}` : ''}`),
    'Implement each of them in your worktree and run its tests there, then end your turn with your report again. In the last line, give every item in ticket_progress with state "done" and the files that implement it. An item you cannot finish in this ticket, give with state "remaining" and in notes what stops it; Harness does not send you back for that.',
  ].join('\n') };
}
