import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { namedTests, testFileProblems } from './ticket-test-check.mjs';
import { readTicketsJson } from './tickets-json.mjs';

// ADR-017 D1: a ticket is complete when its checklist has evidence, not when the worker says completed.
// Items: one `test` per named test file, one `as` per Application Service, `done_when` sentences (reviewer-confirmed).
// Everything here is structural; summary prose is never read.

const AS_ID = /\bAS-\d+\b/g;
function trackedByName(root, name) {
  try {
    const found = execFileSync('git', ['ls-files', '--', `*/${name}`, name], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).split('\n').filter(Boolean);
    return found.length === 1 ? found[0] : null;
  } catch { return null; }
}
const inside = (path, base) => path === base || path.startsWith(`${base.replace(/\/$/, '')}/`);

export async function ticketChecklist({ root, planSetId, planId }) {
  const items = [];
  const ticketPath = join(root, 'docs/plans', planSetId, `${planId}.md`);
  const text = existsSync(ticketPath) ? readFileSync(ticketPath, 'utf8') : '';
  // A ticket may name a test file without its directory; it resolves to the one tracked file of that name. One item per file.
  const tests = new Map();
  for (const { file: named, names } of namedTests(text)) {
    const file = named.includes('/') ? named : (trackedByName(root, named) ?? named);
    const known = tests.get(file);
    if (known) known.names = [...new Set([...known.names, ...names])];
    else tests.set(file, { id: `test:${file}`, kind: 'test', file, names: [...names] });
  }
  items.push(...tests.values());
  const json = await readTicketsJson(root, planSetId).catch(() => null);
  const entry = json?.tickets?.find((t) => t.id === planId);
  let asIds = Array.isArray(entry?.application_services) ? entry.application_services : null;
  if (!asIds) {
    let scopeIds = null;
    try { scopeIds = (await (await import('./read-scope.mjs')).readScope({ root, planSetId, planId }))?.docs?.ids; } catch { /* fall back to ticket text */ }
    asIds = (scopeIds || text.match(AS_ID) || []).filter((id) => /^AS-\d+$/.test(id));
  }
  for (const id of [...new Set(asIds)]) items.push({ id: `as:${id}`, kind: 'as', as: id });
  (entry?.done_when || []).forEach((sentence, index) => items.push({ id: `done_when:${index + 1}`, kind: 'done_when', text: sentence }));
  return { ticket: planId, items };
}

export async function evaluateChecklist({ root, planSetId, planId, progress = [], changedPaths = [], ownModules = null, claimed = true }) {
  const { items } = await ticketChecklist({ root, planSetId, planId });
  const reports = (Array.isArray(progress) ? progress : []).filter((entry) => entry?.ticket === planId);
  const evaluated = items.filter((item) => item.kind !== 'done_when').map((item) => {
    if (item.kind === 'test') {
      const problems = testFileProblems(root, item);
      return { ...item, state: problems.length ? 'remaining' : 'done', ...(problems.length ? { missing: problems.join('; ') } : { evidence: `${item.file} present` }) };
    }
    const report = reports.find((entry) => entry.item === item.id && entry.state === 'done');
    const files = Array.isArray(report?.files) ? report.files : [];
    if (!files.length) {
      // Workers kept leaving ticket_progress empty after implementing; for a ticket the run claims completed, the ticket's own
      // changed files (this run's changes and its work already in HEAD) inside its own modules are the runner's evidence.
      // An unclaimed (partial) run gets no such credit, so the ledger never shows its unfinished items as done.
      const own = claimed ? changedPaths.filter((path) => !ownModules?.length || ownModules.some((module) => inside(path, module))) : [];
      if (own.length) return { ...item, state: 'done', evidence: `ticket changes: ${[...new Set(own)].join(', ')}` };
      return { ...item, state: 'remaining', missing: 'no result.ticket_progress entry with state done and files for this AS, and the ticket changed no file in its own modules' };
    }
    const notChanged = files.filter((file) => !changedPaths.some((path) => path === file || inside(path, file) || inside(file, path)));
    if (notChanged.length) return { ...item, state: 'remaining', missing: `reported files not changed by this ticket: ${notChanged.join(', ')}` };
    const outside = ownModules?.length ? files.filter((file) => !ownModules.some((module) => inside(file, module))) : [];
    if (outside.length) return { ...item, state: 'remaining', missing: `reported files outside the ticket's own modules: ${outside.join(', ')}` };
    return { ...item, state: 'done', evidence: files.join(', ') };
  });
  const allDone = evaluated.every((item) => item.state === 'done');
  for (const item of items.filter((i) => i.kind === 'done_when')) {
    evaluated.push({ ...item, state: allDone ? 'done' : 'remaining', review: true, ...(allDone ? {} : { missing: 'test and as items are not all done' }) });
  }
  return evaluated;
}

const named = (value) => typeof value === 'string' && value.trim() !== '';

// Pure per-ticket decision. deferred: result.deferred_tickets entry for the ticket or undefined.
export function ticketDecision({ ticket, completed, deferred, items }) {
  const remaining = items.filter((item) => item.state !== 'done');
  if (completed && !remaining.length) return { ticket, ok: true };
  if (deferred && [deferred.owner_stage, deferred.owner_ticket, deferred.dependency_gap].some(named)) return { ticket, ok: true, deferred: true };
  const listed = remaining.map((item) => `${item.id}${item.missing ? ` (${item.missing})` : ''}`);
  const reason = completed ? listed : ['not in completed_plan_ids and not in deferred_tickets', ...listed];
  return { ticket, ok: false, remaining: remaining.map((item) => item.id), reason };
}

export function checklistRejection(decisions) {
  const failed = decisions.filter((d) => !d.ok);
  const message = `Tickets with checklist items remaining: ${failed.map((d) => `${d.ticket}: ${d.reason.join(', ')}`).join('; ')}`;
  return { message, instruction: `${message}. Implement and verify the remaining items and report them in result.ticket_progress (list each ticket in result.completed_plan_ids and its changed files in commit_request.paths), or name the outside blocker of a ticket in result.deferred_tickets (owner_stage, owner_ticket or dependency_gap). A sub-agent's report that it stopped is not a blocker. Then submit again.` };
}
