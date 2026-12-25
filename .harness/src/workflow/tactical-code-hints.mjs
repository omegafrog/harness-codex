// Best-effort inputs the tactical-code worker gets beside the ticket: earlier code research of the same ticket and a
// compact brief for implementation helpers. Every failure yields no hints; input preparation never breaks here.
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { readExecutionInput } from './stage-runtime.mjs';
import { sessionOutputPath } from './session-output.mjs';
import { readScope } from './read-scope.mjs';
import { GAP_LINE } from './prerequisite-gaps.mjs';

const run = promisify(execFile);
export const PRIOR_RESEARCH_ITEM = 3000, PRIOR_RESEARCH_TOTAL = 9000, PRIOR_RESEARCH_COUNT = 3, CHANGED_CAP = 30;
export const HELPER_BRIEF_PATH = '.harness/internal-skills/tactical-code/helper-brief.md';
export const PRIOR_RESEARCH_NOTE = 'UNVERIFIED hints from earlier executions of this ticket: spot-check them against the code. Skip a fresh code_researcher when hints are present and changed_since touches nothing the ticket will change; otherwise research only the changed paths (changed_since "unknown": research normally). A last changed_since element like "+N more files" means the list is truncated: research the listed paths and run `git diff --name-only <inspected_commit>..HEAD` for the rest instead of researching everything.';

async function changedSince(root, commit) {
  if (!commit) return 'unknown';
  try {
    const { stdout } = await run('git', ['diff', '--name-only', `${commit}`, 'HEAD', '--'], { cwd: root, maxBuffer: 8 * 1024 * 1024 });
    const files = stdout.split('\n').filter(Boolean);
    return files.length > CHANGED_CAP ? [...files.slice(0, CHANGED_CAP), `+${files.length - CHANGED_CAP} more files`] : files;
  } catch { return 'unknown'; }
}

async function executionResearch(root, executionId) {
  try {
    const log = await readFile(sessionOutputPath(root, `runtime/executions/${executionId}/subagents.jsonl`, { create: false }), 'utf8');
    const found = [];
    for (const line of log.split('\n').filter(Boolean)) {
      let e; try { e = JSON.parse(line); } catch { continue; }
      if (e?.agent_type === 'code_researcher' && e.event === 'SubagentStop' && typeof e.result === 'string' && e.result.trim()) found.push({ execution_id: executionId, recorded_at: e.recorded_at ?? null, result: e.result.trim() });
    }
    return found;
  } catch { return []; }
}

// Code research recorded by earlier single-ticket tactical-code executions of this plan_id in this plan set, newest first.
export async function priorCodeResearch({ root, state, planSetId, planId, currentExecutionId }) {
  try {
    const entry = state?.stages?.['tactical-code'];
    const ids = [...new Set([...(entry?.attempts || []), ...(entry ? [entry] : [])].map((a) => a?.execution_id).filter((id) => typeof id === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(id) && id !== currentExecutionId))];
    const records = [];
    for (const id of ids) {
      try {
        const input = await readExecutionInput({ root, execution_id: id });
        if (input.context?.plan_id !== planId || input.context?.plan_set_id !== planSetId || input.context?.plan_ids) continue;
        records.push(...await executionResearch(root, id));
      } catch { /* skip this execution */ }
    }
    records.sort((a, b) => String(b.recorded_at).localeCompare(String(a.recorded_at)));
    const out = []; let left = PRIOR_RESEARCH_TOTAL;
    for (const r of records.slice(0, PRIOR_RESEARCH_COUNT)) {
      if (left <= 0) break;
      const t = r.result.slice(0, Math.min(PRIOR_RESEARCH_ITEM, left));
      left -= t.length;
      const commit = /Inspected commit:\**\s*`?([0-9a-f]{7,40})\b/i.exec(r.result)?.[1] ?? null;
      out.push({ execution_id: r.execution_id, recorded_at: r.recorded_at, ...(commit ? { inspected_commit: commit } : {}), changed_since: await changedSince(root, commit), text: t.length < r.result.length ? `${t}...[truncated]` : t });
    }
    return out;
  } catch { return []; }
}

export async function helperBrief(root) {
  try { const text = (await readFile(join(root, HELPER_BRIEF_PATH), 'utf8')).trim(); return text || null; } catch { return null; }
}

// Adds prior_code_research (array for one ticket, object by plan_id for a batch) and helper_brief to a tactical-code context.
export async function addTacticalCodeHints({ root, state, context, planSetId, batch, executionId, session = null }) {
  const ids = batch.length ? batch : [context.plan_id];
  // The prerequisites already implemented in HEAD, with their commits: a worker that cannot see them assumes they are missing.
  try {
    const { ticketDependencies, implementedTickets } = await import('./tactical-tickets.mjs');
    const needs = await ticketDependencies({ root, planSetId, planIds: ids.filter(Boolean) });
    const done = session ? await implementedTickets({ root, session, planSetId, anyRevision: true }) : new Map();
    const completed = Object.fromEntries([...new Set([...needs.values()].flat())].filter((id) => done.has(id)).sort().map((id) => [id, done.get(id)]));
    if (Object.keys(completed).length) {
      context.completed_prerequisites = completed;
      context.completed_prerequisites_note = 'These prerequisite tickets are implemented and committed in HEAD (plan id: commit). Their code is in this workspace: read it there and build on it; never block because their result is not in your input.';
    }
  } catch { /* no prerequisite summary */ }
  const per = {};
  for (const planId of ids) {
    if (!planId) continue;
    const hints = await priorCodeResearch({ root, state, planSetId, planId, currentExecutionId: executionId });
    if (hints.length) per[planId] = hints;
  }
  if (Object.keys(per).length) {
    context.prior_code_research = batch.length ? per : per[ids[0]];
    context.prior_code_research_note = PRIOR_RESEARCH_NOTE;
  }
  const { knownTestCommands } = await import('./test-commands.mjs');
  const commands = knownTestCommands(root).map((entry) => entry.command);
  if (commands.length) {
    context.known_test_commands = commands;
    context.known_test_commands_note = 'These commands ran in this workspace for earlier workers. Use them before any other way to run tests; a command that a ticket or design document names may not exist on this machine.';
  }
  const { knownBaselineFailures } = await import('./baseline-tests.mjs');
  const baseline = knownBaselineFailures(root).map(({ command, tail }) => ({ command, tail: tail.split('\n').slice(-12).join('\n') }));
  if (baseline.length) {
    context.known_baseline_failures = baseline;
    context.known_baseline_failures_note = 'Harness ran these commands in a clean checkout of HEAD and they failed there, without any change of this run. Such a failure is no reason to fail or block: do not investigate it again, report it in test_runs and the summary.';
  }
  const brief = await helperBrief(root);
  if (brief) context.helper_brief = brief;
  try {
    const scopes = {};
    for (const planId of ids) {
      if (!planId) continue;
      const scope = await readScope({ root, planSetId, planId });
      if (scope) scopes[planId] = scope;
    }
    if (Object.keys(scopes).length) context.read_scope = batch.length ? scopes : scopes[ids[0]];
  } catch { /* no read_scope */ }
  // An earlier attempt integrated these tickets into the workspace and ended before committing. A fresh ticket worktree
  // starts from HEAD without that work, so re-implementing there only conflicts with it on integration.
  try {
    const { integratedUncommittedPlans } = await import('./ticket-batch.mjs');
    const integrated = integratedUncommittedPlans(root, planSetId, ids.filter(Boolean));
    if (Object.keys(integrated).length) {
      context.integrated_uncommitted = integrated;
      context.integrated_uncommitted_note = 'An earlier attempt already integrated these tickets: their changes are uncommitted in the workspace at these paths. Do not start a ticket sub-agent or use a ticket worktree for them. Finish any missing part directly in the workspace, run their tests there, and include these paths in commit_request.';
    }
  } catch { /* no integration summary */ }
  // ADR-017 D2: finished/remaining items, restored files and worker notes of a ticket with a ledger. Batch tickets get it in their handoff file.
  try {
    const { readLedger, renderProgress } = await import('./ticket-ledger.mjs');
    const progress = {};
    for (const planId of ids) {
      const ledger = planId ? readLedger({ root, planSetId, ticketId: planId }) : null;
      const text = renderProgress(ledger, { reopened: Boolean(context.ticket_refresh?.[planId] || context.handback_findings?.[planId]) });
      if (text) progress[planId] = text;
    }
    if (Object.keys(progress).length) { context.ticket_progress_so_far = progress; if (!batch.length) context.ticket_progress_so_far = progress[ids[0]]; }
  } catch { /* no ledger */ }
  if (batch.length && context.ticket_worktrees) context.ticket_handoffs = await writeTicketHandoffs({ root, context, planSetId, executionId, ids, brief });
}

// A relative path in a command that only the workspace root has (an installed environment) becomes absolute, so it runs from the worktree.
const fromWorktree = (command, root, worktree, exists) => command.split(' ')
  .map((word) => (/^\.?[\w.-]*\/[\w./-]+$/.test(word) && !word.startsWith('/') && !exists(join(worktree, word)) && exists(join(root, word)) ? join(root, word) : word)).join(' ');

// One self-contained file per batch ticket, with absolute paths only: a ticket sub-agent works in a detached worktree that
// has no .harness and no .io, so it must not depend on what the parent remembers to paste.
async function writeTicketHandoffs({ root, context, planSetId, executionId, ids, brief }) {
  const { mkdir, writeFile } = await import('node:fs/promises');
  const directory = join(root, '.io/runtime/executions', executionId, 'ticket-handoffs');
  await mkdir(directory, { recursive: true });
  const { existsSync } = await import('node:fs');
  const guidance = ['implementation-guidance.md', 'testing-guidance.md'].map((name) => join(root, '.harness/agents', name)).filter((path) => existsSync(path));
  const handoffs = {};
  const { ticketChecklist } = await import('./ticket-checklist.mjs');
  const checklists = {};
  for (const planId of ids) checklists[planId] = (await ticketChecklist({ root, planSetId, planId }).catch(() => null))?.items || [];
  for (const planId of ids) {
    const worktree = context.ticket_worktrees[planId];
    if (!worktree || context.integrated_uncommitted?.[planId]) continue;
    const pick = (value) => (value && typeof value === 'object' && !Array.isArray(value) ? value[planId] : null);
    const lines = [
      `# Ticket ${planId}`,
      '',
      ...(context.handback_findings?.[planId] ? ['## Why this ticket came back: fix these first',
        'The ticket was completed before, and a ticket that builds on it found the code wrong or incomplete here. Existing tests pass without showing it. Keep the existing code, check each finding against the ticket, the design documents and the code, fix it, and write or change a test that fails without the fix. "Already implemented" needs such a test too.',
        ...context.handback_findings[planId].map(({ id, text, settled, document, quote }) => (settled ? `- ${id} (settled by an earlier run in ${settled}; keep it, nothing to do): ${text}` : `- ${id}: ${text}${document ? ` (${document}: "${quote}")` : ''}`)),
        'Finish every open id in this run, also when it changes several types, the schema and their callers: a partial report only starts the same work again. When the ticket or a design document says otherwise than a finding, the document wins: write the test that shows the documented behaviour and quote the document in your report.',
        'In your report give, for each id, the changed source files and that test.', ''] : []),
      `- Change code and tests only in your worktree: ${worktree}`,
      `- Ticket (read it whole first): ${join(worktree, 'docs/plans', planSetId, `${planId}.md`)}`,
      `- Design and implementation documents: ${join(worktree, 'docs/implementation', planSetId)}/ and ${join(worktree, 'docs/specs', planSetId)}/`,
      `- Workspace root (read only): ${root}`,
      `- Stage GUIDE, read only when a rule below does not settle a decision: ${join(root, '.harness/internal-skills/tactical-code/GUIDE.md')}`,
      ...guidance.length ? [`- Implementation and testing guidance: ${guidance.join(', ')}`] : [],
      ...(context.carried_changes?.[planId] ? [`- An earlier attempt's unfinished changes for this ticket are already in your worktree, uncommitted: ${context.carried_changes[planId].join(', ')}. Keep them and complete the ticket from there.`] : []),
      ...(context.ticket_refresh?.[planId] ? [`- This ticket was implemented before and its document changed since${context.ticket_refresh[planId].unfinished ? ', and an earlier run left part of it undone' : ''}. Keep the existing code. Read the change with \`${context.ticket_refresh[planId].diff_command}\`, check every changed line against the code, and implement all that is missing, storage and wiring included. Finding that something does not exist yet is your work, not a reason to stop.`] : []),
      '- Finish every item the ticket requires in this worktree, refactors and changed signatures included. Report an item as `remaining` only when you cannot do it here (a prerequisite ticket or a design decision is missing) and say what is missing; work you chose not to do is not remaining.',
      '- When the ticket changed (a ticket diff is given), list in your report every changed ticket line with its state: `applied`, `already present` (name the code), or `not done` with the reason. The coordinator checks only this list and sends back any changed line that is missing from it.',
      ...(context.worktree_move_conflicts?.[planId] ? [`- Your worktree is at ${context.worktree_move_conflicts[planId].base.slice(0, 9)}, older than the workspace HEAD ${context.worktree_move_conflicts[planId].head.slice(0, 9)}; moving it conflicted in: ${context.worktree_move_conflicts[planId].files.join(', ')}. Merge HEAD into it before work.`] : []),
      ...(context.completed_prerequisites ? [`- Prerequisite tickets already committed in HEAD, so their code is in your worktree: ${Object.entries(context.completed_prerequisites).map(([id, sha]) => `${id} (${sha.slice(0, 9)})`).join(', ')}`] : []),
      ...(pick(context.read_scope) ? ['', '## Read scope', 'This narrows where you search code; it never forbids the ticket, the documents listed above or any path the ticket names. When you must open a path outside it, open it and name it in your report.', '```json', JSON.stringify(pick(context.read_scope), null, 2), '```'] : []),
      ...(pick(context.prior_code_research) ? ['', '## Prior code research (unverified hints)', '```json', JSON.stringify(pick(context.prior_code_research), null, 2), '```'] : []),
      ...(context.ticket_progress_so_far?.[planId] ? ['', context.ticket_progress_so_far[planId]] : []),
      '',
      '## Running tests',
      `While you work, run the ticket's own tests narrowed to the test classes or files the ticket names and those you wrote or changed. Before you report done, also run the full test task of each module (build unit) you changed, not only the targeted tests, with the project's test CLI from technology.md (or the known commands below). Fix failures in your worktree, also in tests of other tickets that your change broke, and report the commands and results. Do not run the project-wide suite of modules you did not change: your parent runs it once after integrating every ticket. Do not wait for integration. What Git does not hold (a .venv, node_modules, a tool directory) exists only in the workspace root: keep your worktree as the working directory and call the program by its absolute path below ${root}. Check that the run loads the code of your worktree, and install nothing into the workspace root.`,
      ...(existsSync(join(root, '.harness/agents/EXEC.md')) ? [`How this project runs its tests: ${join(root, '.harness/agents/EXEC.md')}`] : []),
      ...(context.known_test_commands ? ['These commands ran here before. Use them first:', ...context.known_test_commands.map((command) => `- \`${fromWorktree(command, root, worktree, existsSync)}\``)] : []),
      ...(brief ? ['', '## Rules', brief] : []),
      '',
      'Before you report, go through the whole ticket again: every Application Service, every method it names and every completion criterion. When done, report to the parent, per AS and criterion, the files that implement it, then the tests you ran with their results, and name everything you left undone. Never call the ticket completed while something is undone. Do not commit.',
      `The last line of every report is one JSON object on a single line: ${GAP_LINE}. In ticket_progress give every checklist item below. When you end your turn, Harness checks them in your worktree (the item's files changed, its named test files present, every method the ticket names in the code) and sends you back at once for an item that is missing, or done without its files. In prerequisite_gaps list only code of an already completed other ticket that this ticket cannot be finished without; otherwise the list is empty.`,
      ...(checklists[planId]?.length ? ['Checklist items: ' + checklists[planId].map((item) => (item.kind === 'done_when' ? `${item.id} (${item.text})` : item.id)).join('; ')] : []),
    ];
    const path = join(directory, `${planId}.md`);
    await writeFile(path, `${lines.join('\n')}\n`, { mode: 0o600 });
    handoffs[planId] = path;
  }
  return handoffs;
}
