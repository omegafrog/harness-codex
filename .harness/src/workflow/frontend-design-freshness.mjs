import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { requirementIdDigests } from './requirements-id-diff.mjs';
import { segmentsOf } from './review-ledger.mjs';

// Staleness of the frontend design is decided from digests recorded when it was launched, never from wording.
const ID = /\b(?:BIZ|AC|AS|EX|INV)-[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*/g;
const hash = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const read = (path) => { try { return readFileSync(path, 'utf8'); } catch (error) { if (error.code === 'ENOENT') return ''; throw error; } };

export function frontendDesignSnapshot({ root, planSetId }) {
  const requirements = read(join(root, `docs/specs/${planSetId}/requirements.md`));
  const design = read(join(root, `docs/specs/${planSetId}/tactical-design.md`));
  const ui = read(join(root, `docs/implementation/${planSetId}/ui.md`));
  const items = requirementIdDigests(requirements);
  const parts = new Map([...(items instanceof Map ? items : Object.entries(items))].map(([id, value]) => [id, [value]]));
  // By sentence, not by line: a table row holds many ids, and an edit about one of them must not mark the others changed.
  // An AS row itself defines that AS, so its other sentences count for the AS of its first cell.
  const own = new Map(design.split('\n').flatMap((line, i) => { const id = /^\s*\|\s*\**(AS-[A-Za-z0-9]+)/.exec(line)?.[1]; return id ? [[i + 1, id]] : []; }));
  for (const { line, text } of segmentsOf(design)) for (const id of new Set([...(text.match(ID) || []), ...(own.has(line) ? [own.get(line)] : [])])) parts.set(id, [...(parts.get(id) || []), text]);
  // ui.md screen table: | screen | AS | required response fields | source |
  const rows = ui.split('\n').filter((line) => line.trim().startsWith('|')).map((line) => line.split('|').slice(1, -1).map((cell) => cell.trim()))
    .filter((cells) => cells.length >= 3 && /\bAS-/.test(cells[1]));
  return {
    screens: Object.fromEntries(rows.map((cells) => [cells[0], { ids: [...new Set(cells.join(' ').match(ID) || [])].sort(), row: hash(cells) }])),
    ids: Object.fromEntries([...parts].sort(([a], [b]) => a.localeCompare(b)).map(([id, value]) => [id, hash(value)])),
    cited: [...new Set(ui.match(ID) || [])].sort(),
    ui_data: hash(rows.map((cells) => `${cells[1]}|${cells[2]}`).sort()),
    ui: hash(ui),
  };
}

// Screens an update has to revisit: those whose row cites a changed id.
export function frontendDesignAffectedScreens(record, changes) {
  return Object.entries(record.screens || {}).filter(([, screen]) => screen.ids.some((id) => changes.includes(id))).map(([name]) => name);
}

// What the update actually did to each screen, handed to the stages that reran because of it.
export function frontendDesignScreenDiff(before = {}, after = {}) {
  const names = [...new Set([...Object.keys(before), ...Object.keys(after)])];
  const changed = names.filter((name) => before[name]?.row !== after[name]?.row);
  return { changed, unchanged: names.filter((name) => !changed.includes(name)) };
}

export const screenList = ({ changed, unchanged }) => `Changed screens: ${changed.join(', ') || 'none in the screen table'}. Unchanged screens: ${unchanged.join(', ') || 'none'}.`;

// Changed or removed ids behind the recorded screens, plus every new use case, criterion or service (it may need a screen).
export function frontendDesignChanges(record, current) {
  const changed = record.cited.filter((id) => record.ids[id] !== current.ids[id]);
  const added = Object.keys(current.ids).filter((id) => /^(?:BIZ|AC|AS)-/.test(id) && !(id in record.ids));
  return [...new Set([...changed, ...added])].sort();
}
