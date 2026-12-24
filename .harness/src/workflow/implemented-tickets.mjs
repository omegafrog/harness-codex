// Tickets whose code was already implemented earlier in this workflow (commits `tactical-code: <plan set>/<ticket>[,<ticket>]`).
// After a design reopen the to-ticket writer and the ticket reviewer get the files those commits created, so a rewritten
// ticket keeps and extends them instead of asking to create them again. Implemented code is never invalidated.
import { existsSync } from 'node:fs';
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
