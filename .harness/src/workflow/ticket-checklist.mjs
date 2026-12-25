import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { namedTests, testFileProblems } from './ticket-test-check.mjs';
import { evaluateFindings } from './handback-gaps.mjs';
import { missingNameSettled, missingTicketMethods, noteWords } from './ticket-names.mjs';
import { readTicketsJson } from './tickets-json.mjs';

// ADR-017 D1: a ticket is complete when its checklist has evidence, not when the worker says completed.
// Items: one `test` per named test file, one `as` per Application Service, `done_when` sentences (reviewer-confirmed).
// Everything here is structural; summary prose is never read.

function trackedFile(root, file) {
  try { execFileSync('git', ['cat-file', '-e', `HEAD:${file}`], { cwd: root, stdio: 'ignore' }); return true; } catch { return false; }
}
const AS_ID = /\bAS-\d+\b/g;
function trackedByName(root, name) {
  try {
    const found = execFileSync('git', ['ls-files', '--', `*/${name}`, name], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).split('\n').filter(Boolean);
    return found.length === 1 ? found[0] : null;
  } catch { return null; }
}
// Tickets list their own paths loosely ("and its adapters"), so ownership is judged by build module: the first two path segments.
const moduleOf = (path) => path.split('/').slice(0, 2).join('/');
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

// Evidence of an `as` item is only what the worker names for that item: a change somewhere in the ticket's modules once
// completed five Application Services with one unrelated file. earlierPaths: files of the ticket's earlier commits, so a rerun
// after a document change can name the code that already does the job. What the worker itself reports as remaining stays remaining.
export async function evaluateChecklist({ root, planSetId, planId, progress = [], changedPaths = [], earlierPaths = [], ownModules = null, claimed = true, findings = [], thisRunPaths = changedPaths, checklistRoot = root }) {
  // checklistRoot: where the ticket's items are read (tickets.json is not in a ticket worktree); root: where the code is checked.
  const { items } = await ticketChecklist({ root: checklistRoot, planSetId, planId });
  const reports = (Array.isArray(progress) ? progress : []).filter((entry) => entry?.ticket === planId);
  const open = new Map(reports.filter((entry) => entry.state === 'remaining').map((entry) => [entry.item, entry]));
  const reportedOpen = (entry) => `reported remaining by the worker${entry.notes ? `: ${entry.notes}` : ''}`;
  const known = [...changedPaths, ...earlierPaths];
  const evaluated = items.filter((item) => item.kind !== 'done_when').map((item) => {
    if (open.has(item.id)) return { ...item, state: 'remaining', missing: reportedOpen(open.get(item.id)) };
    if (item.kind === 'test') {
      const problems = testFileProblems(root, item);
      return { ...item, state: problems.length ? 'remaining' : 'done', ...(problems.length ? { missing: problems.join('; ') } : { evidence: `${item.file} present` }) };
    }
    const report = reports.find((entry) => entry.item === item.id && entry.state === 'done');
    const files = Array.isArray(report?.files) ? report.files : [];
    if (!files.length) {
      // No exact entry: Harness derives the evidence from what the ticket changed inside its own modules.
      const derived = changedPaths.filter((path) => !ownModules?.length || ownModules.some((module) => inside(path, module) || moduleOf(path) === moduleOf(module)));
      if (derived.length && !reports.some((entry) => entry.item === item.id)) return { ...item, state: 'done', evidence: `derived from the ticket's changed files: ${derived.slice(0, 5).join(', ')}` };
      return { ...item, state: 'remaining', missing: 'no result.ticket_progress entry with state done and the files that implement this AS' };
    }
    // Code another ticket already wrote counts when the worker says so in notes; otherwise the item could never be finished.
    const notChanged = files.filter((file) => !known.some((path) => path === file || inside(path, file) || inside(file, path)) && !(report.notes && trackedFile(root, file)));
    if (notChanged.length) return { ...item, state: 'remaining', missing: `reported files not changed by this ticket: ${notChanged.join(', ')}; when existing code already implements this AS, say in notes how` };
    if (ownModules?.length && !files.some((file) => ownModules.some((module) => inside(file, module) || moduleOf(file) === moduleOf(module)))) return { ...item, state: 'remaining', missing: `reported files outside the ticket's own modules: ${files.join(', ')}` };
    return { ...item, state: 'done', evidence: files.join(', ') };
  });
  evaluated.push(...evaluateFindings({ findings, reports, changedPaths: thisRunPaths }));
  const listed = new Set([...items, ...evaluated].map((item) => item.id));
  for (const [id, entry] of open) if (!listed.has(id)) evaluated.push({ id, kind: 'reported', state: 'remaining', missing: reportedOpen(entry) });
  if (claimed) {
    const ticketPath = join(root, 'docs/plans', planSetId, `${planId}.md`);
    for (const name of missingTicketMethods(root, existsSync(ticketPath) ? readFileSync(ticketPath, 'utf8') : '')) {
      const id = `name:${name}`;
      const sameName = (entry) => normalizeNameItem(entry.item) === normalizeNameItem(id);
      if (open.has(id) || reports.some((entry) => entry.state === 'remaining' && sameName(entry))) continue;
      const report = reports.find((entry) => sameName(entry) && entry.state === 'done');
      if (missingNameSettled({ root, planSetId, planId, name, words: noteWords(report?.notes), files: report?.files || [] })) continue;
      evaluated.push({ id, kind: 'name', state: 'remaining', missing: `the ticket names ${name}, and no source file holds it: implement it, or if it exists under another name report item ${id} done with its files and that name in notes, and if another ticket of the plan set implements it, with that ticket ID in notes; the name must be in those files and the ticket must name the method` });
    }
  }
  const allDone = evaluated.every((item) => item.state === 'done');
  for (const item of items.filter((i) => i.kind === 'done_when')) {
    if (open.has(item.id)) { evaluated.push({ ...item, state: 'remaining', review: true, missing: reportedOpen(open.get(item.id)) }); continue; }
    evaluated.push({ ...item, state: allDone ? 'done' : 'remaining', review: true, ...(allDone ? {} : { missing: 'test and as items are not all done' }) });
  }
  return evaluated;
}

// `name:` items are matched without gloss, backticks, `()` and the case of the first letter.
export const normalizeNameItem = (value) => String(value ?? '').replace(/^name:/, '').replace(/[`'"]/g, '').replace(/\s*[(（].*$/, '').replace(/\(\)$/, '').trim().replace(/(^|\.)([A-Za-z])/g, (_, dot, ch) => dot + ch.toLowerCase());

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
