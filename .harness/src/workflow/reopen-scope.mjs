// Reopen scope: when a later stage sends work back to an earlier design stage, the rerun may change only the rows named by the gap
// and their direct callers/callees. Pure helpers (scope computation, row mapping, diff check) plus the gate and the carry text.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ID_PATTERN, sectionPaths } from './document-change-map.mjs';
import { declaredNames, distinctiveMethod } from './design-names.mjs';
import { changedSinceBaseline } from './stage-document-ownership.mjs';

export const SCOPE_CAP = 40;
export const SCOPE_LIST_CAP = 30;
const ROW_ID = /(?<![A-Za-z0-9_-])[A-Z][A-Z0-9]{0,7}-\d+(?![A-Za-z0-9_-])/;
const ROW_ID_ALL = new RegExp(ROW_ID.source, 'g');
const NAME = /\b([A-Z][A-Za-z0-9]*(?:Service|Port|Gateway|Repository))(?:\.([a-z][A-Za-z0-9]*))?/;
const esc = (v) => v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const word = (n) => new RegExp(`(?<![A-Za-z0-9_-])${esc(n)}(?![A-Za-z0-9_-])`);
const lines = (text) => { const l = String(text ?? '').split(/\r?\n/); if (l.at(-1) === '') l.pop(); return l; };

const ENDPOINT = /^\s*`?((?:GET|POST|PUT|PATCH|DELETE) \/[^\s`|]*)`?\s*$/;
const cellKey = (cell) => {
  const id = cell.match(ROW_ID)?.[0];
  if (id) return id;
  const own = cell.match(NAME);
  return own ? (own[2] ? `${own[1]}.${own[2]}` : own[1]) : null;
};
// The key of a table row: its first cell's id, else its first declared service/port name, else an HTTP endpoint "METHOD /path"
// in the first cell, else the id/name of the second cell (infra binding rows start with the context name). null for any other line.
export function rowKeyOf(line) {
  if (!line.startsWith('|') || /^\|\s*:?-{2,}/.test(line)) return null;
  const cells = line.split('|');
  const first = cells[1] || '';
  return cellKey(first) || first.match(ENDPOINT)?.[1] || cellKey(cells[2] || '');
}

export async function readDocuments(documents) {
  const out = [];
  for (const path of Object.values(documents || {})) {
    const text = await readFile(path, 'utf8').catch(() => null);
    if (text !== null) out.push({ path, lines: lines(text) });
  }
  return out;
}

export function computeReopenScope({ gapTexts = [], gapIds = [], addedIds = [], texts = [] }) {
  const gap = gapTexts.filter((t) => typeof t === 'string').join('\n');
  const rows = texts.flatMap(({ path, lines: ls }) => ls.map((line, i) => ({ path, line: i + 1, text: line, key: rowKeyOf(line) })).filter((r) => r.key));
  const seeds = new Set([...gapIds.filter((id) => ROW_ID.test(id)), ...(gap.match(ID_PATTERN) || []), ...addedIds]);
  // A declared type/port name in the gap text points at its row.
  const declared = new Map();
  for (const r of rows) {
    const own = r.text.split('|')[1]?.match(NAME);
    if (own && !declared.has(own[0])) declared.set(own[0], r.key);
    if (own && own[2] && !declared.has(own[1])) declared.set(own[1], r.key);
  }
  for (const [name, key] of declared) if (word(name).test(gap)) seeds.add(key);
  if (!seeds.size) return null;
  const all = texts.flatMap((t) => t.lines);
  const hops = new Set();
  const designKey = (k) => /^AS-\d+$/.test(k) || !ROW_ID.test(k);
  const addHop = (seed, key) => { if (key !== seed && (!designKey(seed) || designKey(key))) hops.add(key); };
  for (const seed of seeds) {
    const own = rows.filter((r) => r.key === seed);
    const names = ROW_ID.test(seed) ? declaredNames(all, seed) : [seed];
    const nameRes = names.map(word);
    const bare = [...new Set(names.filter((n) => n.includes('.')).map((n) => n.split('.')[1]).filter(distinctiveMethod))].map((m) => new RegExp(`(?<![A-Za-z0-9_])${esc(m)}\\(`));
    // callees: ids and declared names the seed's own row names
    for (const r of own) {
      for (const id of r.text.match(ROW_ID_ALL) || []) addHop(seed, id);
      for (const [name, key] of declared) if (word(name).test(r.text)) addHop(seed, key);
    }
    // callers: rows that name the seed id or one of its declared names
    for (const r of rows) {
      if (r.key === seed) continue;
      if (word(seed).test(r.text) || nameRes.some((re) => re.test(r.text)) || bare.some((re) => re.test(r.text))) addHop(seed, r.key);
    }
  }
  const ids = [...new Set([...seeds, ...hops])].slice(0, SCOPE_CAP);
  const set = new Set(ids);
  const located = rows.filter((r) => set.has(r.key)).map(({ path, line, key }) => ({ path, line, id: key }));
  return { ids, rows: located, reason: `gap ids ${[...seeds].slice(0, 10).join(', ')} plus ${hops.size} direct caller/callee row(s)${ids.length >= SCOPE_CAP ? ` (capped at ${SCOPE_CAP})` : ''}` };
}

export const mergeScope = (scope, extraIds = []) => scope ? { ...scope, ids: [...new Set([...scope.ids, ...extraIds])] } : null;

export const SCOPE_EXTENSION_MAX = 10;
export const SCOPE_EXTENSION_REASON_MIN = 20;
const EXTENSION_ID = new RegExp(`^(?:${ROW_ID.source}|[A-Z][A-Za-z0-9]*(?:Service|Port|Gateway|Repository)(?:\\.[a-z][A-Za-z0-9]*)?|(?:GET|POST|PUT|PATCH|DELETE) /[^\\s\\x60|]*)$`);
// scope_extensions of a completed result: [{ id, reason }] with a row id, declared name or endpoint `METHOD /path` and a reason of at least 20 chars. Returns { extensions, errors }.
export function scopeExtensionsOf(raw) {
  const list = raw?.result?.scope_extensions;
  if (list === undefined || list === null) return { extensions: [], errors: [] };
  const errors = [];
  if (!Array.isArray(list)) return { extensions: [], errors: ['scope_extensions must be an array of { id, reason }'] };
  if (list.length > SCOPE_EXTENSION_MAX) errors.push(`scope_extensions has ${list.length} entries; at most ${SCOPE_EXTENSION_MAX} are allowed. Keep the out-of-scope problems as "out of scope: ..." in the summary`);
  const valid = [];
  list.slice(0, SCOPE_EXTENSION_MAX).forEach((e, i) => {
    const before = errors.length;
    if (!e || typeof e.id !== 'string' || !EXTENSION_ID.test(e.id.trim().replace(/^`|`$/g, ''))) errors.push(`scope_extensions[${i}].id must be a row id (e.g. AS-02), a declared name (e.g. OrderService.place) or an endpoint (e.g. GET /api/v1/items)`);
    if (!e || typeof e.reason !== 'string' || e.reason.trim().length < SCOPE_EXTENSION_REASON_MIN) errors.push(`scope_extensions[${i}].reason must say in at least ${SCOPE_EXTENSION_REASON_MIN} characters why closing the gap needs this row`);
    if (errors.length === before) valid.push({ id: e.id.trim().replace(/^`|`$/g, ''), reason: e.reason.trim() });
  });
  // Invalid entries are ignored (the errors are advisory notes); the valid ones still extend the scope.
  return { extensions: valid, errors };
}
export const scopeExtensionsFile = 'scope-extensions.json';

export const scopeFeedback = (scope) => scope?.ids?.length ? `Reopen scope: edit these rows and sections: ${scope.ids.slice(0, SCOPE_LIST_CAP).join(', ')}${scope.ids.length > SCOPE_LIST_CAP ? ` (+${scope.ids.length - SCOPE_LIST_CAP} more in context.reopen_scope)` : ''}. New rows for new ids are allowed. If closing the gap truly needs a row outside this scope, edit it and list it in scope_extensions as { id, reason } (id is a row id, a declared name, or an endpoint "METHOD /path") with why (a reviewer checks each one). Otherwise do not edit it; write the problem in your result summary as "out of scope: ...". Harness refuses any other out-of-scope change.` : '';

// Violations of a scoped rerun in one document: changed rows whose key is outside scope and not new, and changed other lines in
// sections that hold no scoped or new row. Lines are compared as multisets, so a moved line is not a change.
// A ticket document (docs/plans/) that names any in-scope id or name anywhere (before or after) is tied to the gap: all its lines are in scope.
export function scopeViolations({ scope, path, before, after }) {
  const S = new Set(scope?.ids || []);
  if (!S.size) return [];
  if (/^docs\/plans\//.test(path) && [...S].some((id) => word(id).test(String(before ?? '')) || word(id).test(String(after ?? '')))) return [];
  const oldL = lines(before), newL = lines(after);
  const count = (ls) => ls.reduce((m, l) => m.set(l, (m.get(l) || 0) + 1), new Map());
  const oldCount = count(oldL), newCount = count(newL);
  const oldKeys = new Set(oldL.map(rowKeyOf).filter(Boolean));
  const names = new Set();
  for (const l of [...oldL, ...newL]) { const k = rowKeyOf(l); if (k && S.has(k) && !ROW_ID.test(k)) names.add(k); }
  const inScope = (k) => S.has(k);
  const isNew = (k) => !oldKeys.has(k);
  const newSec = sectionPaths(newL), oldSec = sectionPaths(oldL);
  const hot = (ls, secs) => { const h = new Set(); ls.forEach((l, i) => { const k = rowKeyOf(l); if (k && (inScope(k) || isNew(k))) h.add(secs[i]); }); return h; };
  const hotNew = hot(newL, newSec), hotOld = hot(oldL, oldSec);
  const out = [];
  const check = (ls, secs, mine, other, hotSet, side) => {
    const seen = new Map();
    ls.forEach((l, i) => {
      if (!l.trim()) return;
      const n = (seen.get(l) || 0) + 1; seen.set(l, n);
      if (n <= (other.get(l) || 0)) return; // present on the other side too
      const k = rowKeyOf(l);
      if (k) { if (inScope(k) || (side === 'new' && isNew(k))) return; out.push({ path, line: i + 1, side, id: k }); }
      else if (!hotSet.has(secs[i])) out.push({ path, line: i + 1, side, id: null, section: secs[i] });
    });
  };
  check(newL, newSec, newCount, oldCount, hotNew, 'new');
  check(oldL, oldSec, oldCount, newCount, hotOld, 'old');
  return out;
}

const gitShow = (root, path) => { const r = spawnSync('git', ['show', `HEAD:${path}`], { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }); return r.status === 0 ? r.stdout : ''; };

// Gate at result receipt/finish: every design document changed since the execution's baseline is diffed against HEAD.
// No scope in the input means no lock.
export function reopenScopeViolations({ root, input, baselinePath, extensions = [] }) {
  const scope = mergeScope(input?.context?.reopen_scope, extensions.map((e) => e.id));
  if (!scope?.ids?.length) return [];
  const changed = changedSinceBaseline(root, baselinePath) || [];
  // The baseline keeps hashes, not bytes, so HEAD is the only readable start state. A document already changed (dirty) when the
  // execution started has no readable start state, so it is not judged.
  let dirtyAtStart = {};
  try { dirtyAtStart = JSON.parse(readFileSync(baselinePath, 'utf8')).files || {}; } catch { /* no baseline: nothing changed is judged */ }
  const out = [];
  for (const path of changed) {
    if (!/^docs\/.*\.md$/.test(path) || path in dirtyAtStart) continue;
    let after = '';
    try { after = readFileSync(join(root, path), 'utf8'); } catch { continue; }
    out.push(...scopeViolations({ scope, path, before: gitShow(root, path), after }));
  }
  return out;
}

export const violationText = (violations) => violations.slice(0, 40).map((v) => `${v.path}:${v.line} ${v.id ? `row ${v.id}` : `line in section ${v.section}`} (${v.side === 'old' ? 'removed or changed' : 'changed or added'})`).join('; ');

// Out-of-scope reviewer findings become non-blocking notes: a finding that names ids, none of them in scope.
export function downgradeOutOfScope(review, scopeIds) {
  if (!Array.isArray(scopeIds) || !scopeIds.length || !Array.isArray(review?.findings)) return review;
  const S = new Set(scopeIds);
  return { ...review, findings: review.findings.map((f) => {
    const named = `${f.summary ?? ''} ${f.rationale ?? ''} ${f.dependency_gap ?? ''} ${f.id ?? ''}`.match(ROW_ID_ALL) || [];
    return f.category !== 'nonblocking' && named.length && !named.some((id) => S.has(id)) ? { ...f, category: 'nonblocking' } : f;
  }) };
}
