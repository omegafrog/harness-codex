// Tickets whose code was already implemented earlier in this workflow (commits `tactical-code: <plan set>/<ticket>[,<ticket>]`).
// After a design reopen the to-ticket writer and the ticket reviewer get the files those commits created, so a rewritten
// ticket keeps and extends them instead of asking to create them again. Implemented code is never invalidated.
import { existsSync, readFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { tacticalCommits } from './ticket-ledger.mjs';

export const implementedTicketsNote = 'Files these tickets created in their earlier implementation in this workflow (folder: file names). When rewriting a ticket describe them as existing code to keep or extend, never as new files to create, and never ask to redo or revert that implementation.';

// { "<folder>/": ["name", ...] } for the paths that still exist.
function byFolder(root, paths) {
  const out = {};
  for (const path of [...new Set(paths)].sort()) {
    if (!existsSync(join(root, path))) continue;
    (out[`${dirname(path)}/`] ||= []).push(basename(path));
  }
  return out;
}

// -> [{ ticket, commits: [short sha], created: { folder: [names] } }] for tickets with created files still present. Never throws.
export function implementedTicketFacts({ root, planSetId, ticketIds = null }) {
  try {
    const commits = tacticalCommits({ root, planSetId, added: true });
    const ids = [...new Set(commits.flatMap((commit) => commit.tickets))].filter((id) => !ticketIds || ticketIds.includes(id)).sort();
    const facts = [];
    for (const ticket of ids) {
      const named = commits.filter((commit) => commit.tickets.includes(ticket));
      const created = byFolder(root, named.flatMap((commit) => commit.files));
      if (Object.keys(created).length) facts.push({ ticket, commits: named.map((commit) => commit.sha), created });
    }
    return facts;
  } catch { return []; }
}

export const createdText = (created) => Object.entries(created).map(([folder, names]) => `${folder}{${names.join(', ')}}`).join('; ');

const esc = (v) => v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const word = (n) => new RegExp(`(?<![A-Za-z0-9_-])${esc(n)}(?![A-Za-z0-9_-])`);

// With a reopen scope keep only tickets whose document or recorded facts name a scope id or name as a whole word. -> { tickets, omitted }
export function scopeImplementedTickets({ root, planSetId, facts, scope }) {
  const ids = (scope?.ids || []).filter(Boolean);
  if (!ids.length) return { tickets: facts, omitted: 0 };
  const res = ids.map(word);
  const tickets = facts.filter((fact) => {
    let doc = '';
    try { doc = readFileSync(join(root, 'docs', 'plans', planSetId, `${fact.ticket}.md`), 'utf8'); } catch { /* no document: facts only */ }
    const text = `${doc}\n${fact.ticket}\n${createdText(fact.created)}`;
    return res.some((re) => re.test(text));
  });
  return { tickets, omitted: facts.length - tickets.length };
}

export const omittedTicketsNote = (omitted, planSetId) => `${omitted} other implemented ticket(s) are unaffected by the reopen scope and omitted here; read their facts with git log --grep "tactical-code: ${planSetId}/" --name-status (tacticalCommits in ticket-ledger.mjs) if needed.`;
