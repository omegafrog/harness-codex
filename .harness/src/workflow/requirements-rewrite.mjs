// A document of the former layout is rewritten whole, and rules that say the same are merged. Nothing may get lost on the way: every id
// that is gone names the entry that now carries it, and the reviewer gets each former rule beside the ids that hold it now.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { sessionOutputPath } from './session-output.mjs';
import { requirementItems } from './requirements-id-diff.mjs';
import { isReaderLayout, withoutRuleLinks } from './requirements-layout.mjs';

const RULE = /^(?:INV|EX|AC)-\d+$/;
const LEADING = /^\s*(?:[-*+]\s+|#{1,6}\s+)?(?:INV|EX|AC)-\d+\s*/;
const FIGURE = /(?<![\p{L}\d-])\d[\d,]*(?:\.\d+)?%?/gu;

export const isFormerLayout = (text) => typeof text === 'string' && /^###[ \t]+BIZ-\d+/m.test(text) && !isReaderLayout(text);
export const rewriteMapPath = (root, executionId) => sessionOutputPath(root, `runtime/executions/${executionId}/rewrite-map.json`, { create: false });
export function readRewriteMap(root, executionId) {
  try { const map = JSON.parse(readFileSync(rewriteMapPath(root, executionId), 'utf8')); return map && typeof map === 'object' && !Array.isArray(map) ? map : {}; } catch { return {}; }
}
const rules = (text) => Object.fromEntries(Object.entries(requirementItems(text)).filter(([id]) => RULE.test(id)));
// The sentence alone: no id, no list of cited ids in brackets, no source.
const sentence = (text) => text.replace(LEADING, '').replace(/^\[[^\]]*\]\s*/, '').replace(/\s*[—–]\s*출처:.*$/gm, '').replace(/\s+/g, ' ').trim();
const targets = (value) => (typeof value === 'string' ? [value] : Array.isArray(value) ? value : []);
const reasonOf = (value) => (value && !Array.isArray(value) && typeof value === 'object' && typeof value.removed === 'string' ? value.removed.trim() : '');

// What became of each former rule: { rows: [{ id, before, now }], lost: [{ id, why }], figures: [{ id, missing, now }] }.
// `decided(id)` says whether the user decided the rule; such a rule is carried on, never dropped with a reason.
export function rewriteReport({ before, after, map = {}, decided = () => false }) {
  const former = rules(before), current = rules(after), report = { rows: [], lost: [], figures: [] };
  for (const [id, text] of Object.entries(former)) {
    const now = current[id] === undefined ? targets(map[id]).filter((target) => current[target] !== undefined) : [id, ...targets(map[id]).filter((target) => current[target] !== undefined && target !== id)];
    if (!now.length) {
      const reason = reasonOf(map[id]);
      if (!reason || decided(id)) report.lost.push({ id, why: reason ? 'was decided by the user and cannot be dropped with a reason' : map[id] === undefined ? 'is gone and the map does not say where its content is' : 'points at no entry of the new document' });
      continue;
    }
    // Completion conditions only check rules, so their wording is not compared.
    if (id.startsWith('AC-')) continue;
    const carried = now.map((target) => current[target]).join(' ');
    const missing = [...new Set(sentence(text).match(FIGURE) ?? [])].filter((figure) => !carried.includes(figure));
    if (missing.length) report.figures.push({ id, missing, now });
    report.rows.push({ id, before: sentence(text), now });
  }
  return report;
}

// ---- entries that may say the same ----------------------------------------------------------------------------------------------
const grams = (text) => { const plain = text.replace(/\b(?:BIZ|SC|INV|EX|AC)-\d+\b/g, '').replace(/[\s\p{P}]+/gu, ''), out = new Set(); for (let at = 0; at + 3 <= plain.length; at += 1) out.add(plain.slice(at, at + 3)); return out; };
const share = (a, b) => { let both = 0; for (const gram of a) if (b.has(gram)) both += 1; return both / Math.max(1, Math.min(a.size, b.size)); };
// A hint for the writer, never a refusal: whether two entries mean the same is not a matter of shared letters.
export function overlaps(text, { limit = 20 } = {}) {
  const found = [], all = Object.entries(rules(text)).map(([id, item]) => ({ id, grams: grams(sentence(item)) })).filter((item) => item.grams.size >= 12);
  for (const [at, one] of all.entries()) for (const other of all.slice(at + 1)) {
    if (one.id.startsWith('AC-') && other.id.startsWith('AC-')) continue;
    const value = share(one.grams, other.grams);
    if (value >= 0.6) found.push({ ids: [one.id, other.id], value });
  }
  return found.sort((a, b) => b.value - a.value).slice(0, limit).map(({ ids }) => ids);
}

// Entries with a line a reader cannot take in at once: longer than 110 characters, or more than one sentence. A hint as well.
export function wordy(text) {
  if (!isReaderLayout(text)) return [];
  const found = new Set();
  let id = null;
  for (const line of withoutRuleLinks(text).split('\n')) {
    if (/^#{1,6}[ \t]/.test(line)) { id = /^#{4,6}[ \t]+((?:INV|EX|AC)-\d+)\b/.exec(line)?.[1] ?? null; continue; }
    if (id && !line.trim().startsWith('|') && (line.trim().length > 110 || /[가-힣][.;] +\S/.test(line))) found.add(id);
  }
  return [...found];
}

// ---- what the user approved before ----------------------------------------------------------------------------------------------
// The approval lists rules that changed since the last one. A rule that was approved as it stood and is now only written shorter is not a
// change of the user's rules; one that was already waiting for approval still is.
const pendingPath = (root, executionId) => sessionOutputPath(root, `runtime/executions/${executionId}/rewrite-approved.json`, { create: false });
export function keepRewrite(root, executionId, { before, map }) {
  writeFileSync(pendingPath(root, executionId), JSON.stringify({ before: Object.fromEntries(before), map }));
}
export function settleRewrite(root, executionId, { approvedPath, now }) {
  const path = pendingPath(root, executionId);
  if (!existsSync(path) || !existsSync(approvedPath)) return;
  const { before, map } = JSON.parse(readFileSync(path, 'utf8')), approved = JSON.parse(readFileSync(approvedPath, 'utf8')), next = {};
  for (const [id, text] of Object.entries(approved)) {
    if (before[id] !== text) next[id] = text;
    else if (now.has(id)) next[id] = now.get(id);
    else if (map[id] === undefined) next[id] = text;
  }
  writeFileSync(approvedPath, JSON.stringify(next));
}
