// A document of the former layout is not edited: a new one is written from the discussion result. What the user decided before is handed
// over as a list, so that it is neither asked again nor lost: every decided id that is gone names the entry that now carries it, and the
// reviewer gets each beside the ids that hold it now. What only an agent settled is listed apart: it may go, but it is not asked again.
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

// What became of each former rule: { rows: [{ id, before, now }], lost: [{ id, why }], figures: [{ id, missing, now }] }.
// Only rules of the user are followed (`decided(id)`); completion conditions are written anew.
export function rewriteReport({ before, after, map = {}, decided = () => true }) {
  const former = rules(before), current = rules(after), report = { rows: [], lost: [], figures: [] };
  for (const [id, text] of Object.entries(former)) {
    if (id.startsWith('AC-') || !decided(id)) continue;
    const now = current[id] === undefined ? targets(map[id]).filter((target) => current[target] !== undefined) : [id, ...targets(map[id]).filter((target) => current[target] !== undefined && target !== id)];
    if (!now.length) {
      report.lost.push({ id, why: map[id] === undefined ? 'is gone and the map does not say where its content is' : 'points at no entry of the new document' });
      continue;
    }
    const carried = now.map((target) => current[target]).join(' ');
    const missing = [...new Set(sentence(text).match(FIGURE) ?? [])].filter((figure) => !carried.includes(figure));
    if (missing.length) report.figures.push({ id, missing, now });
    report.rows.push({ id, before: sentence(text), now });
  }
  return report;
}

// The former rules whose long sentence stands in the new document word for word. A few may be right as they were; when at least half are,
// the document was converted, not written. Returns the ids then, else none.
const LONG_RULE = 60, COPIED_SHARE = 0.5;
export function copiedRules(before, after) {
  const plain = (value) => value.replace(/[\s\p{P}]+/gu, ''), text = plain(withoutRuleLinks(String(after)));
  const long = Object.entries(rules(before)).filter(([id, value]) => !id.startsWith('AC-') && plain(sentence(value)).length > LONG_RULE);
  const copied = long.filter(([, value]) => text.includes(plain(sentence(value)))).map(([id]) => id);
  return copied.length && copied.length >= long.length * COPIED_SHARE ? copied : [];
}

// ---- what is handed over ----------------------------------------------------------------------------------------------------------
export const formerDecisionsPath = (root, executionId) => sessionOutputPath(root, `runtime/executions/${executionId}/former-decisions.md`, { create: false });
// The user's words of the former document: the request, the decided rules by activity, and the exclusions and additions they answered.
export function formerRequest(text) {
  const lines = String(text).split('\n'), at = lines.findIndex((line) => /요청 원문/.test(line)), out = [];
  for (const line of at < 0 ? [] : lines.slice(at + 1)) {
    const quote = /^[ \t]*>[ \t]?(.*)$/.exec(line);
    if (quote) out.push(quote[1]); else if (out.length && line.trim()) break;
  }
  return out.join('\n').trim();
}
export function formerDecisions(text, decided) {
  const items = requirementItems(text), listed = [], out = ['# 사용자가 이미 정한 것', '', '새 문서에 뜻을 그대로 담는다. 문장과 묶음은 새로 쓴다. 토의 결과와 다르면 토의 결과를 따른다.'];
  let title = null, common = null, activity = false;
  for (const line of String(text).split('\n')) {
    const heading = /^(#{1,6})[ \t]+(.*)$/.exec(line);
    if (heading) {
      activity = /^BIZ-\d+/.test(heading[2]) || activity && heading[1].length > 3;
      common = /^6\.[127]\b/.test(heading[2]) ? heading[2] : null;
      title = activity || common ? heading[2] : null;
      continue;
    }
    const id = activity ? /^\s*-\s+((?:INV|EX)-\d+)\b/.exec(line)?.[1] : null;
    if (!(id ? decided(id) : common && line.trim())) continue;
    if (title) { out.push('', `## ${title}`, ''); title = null; }
    if (id) listed.push(id);
    out.push(id ? `- ${id} ${sentence(items[id])}` : line);
  }
  // What an agent settled is no decision of the user, but it was approved with the document and decisions lean on it: asking it again
  // would only repeat work.
  const known = new Set(listed), rest = Object.keys(items).filter((id) => /^(?:INV|EX)-\d+$/.test(id) && !known.has(id)).sort();
  if (rest.length) out.push('', '## 이전 문서에서 에이전트가 정한 규칙 (필요한 것만 담고, 다시 묻지 않는다)', '', ...rest.map((id) => `- ${id} ${sentence(items[id])}`));
  return `${out.join('\n')}\n`;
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

// The completion conditions mirror the rules: nearly every one checks a single entry and there are about as many as entries. A hint.
const MIRROR_SHARE = 0.8, MIRROR_MIN = 10;
export function oneToOne(text) {
  const all = Object.keys(rules(text)), conditions = all.filter((id) => id.startsWith('AC-')).length, entries = all.length - conditions;
  const single = (withoutRuleLinks(String(text)).match(/^- 확인 대상:.*$/gm) ?? []).filter((line) => (line.match(/\b(?:INV|EX)-\d+/g) ?? []).length === 1).length;
  return entries >= MIRROR_MIN && single >= entries * MIRROR_SHARE ? { conditions, entries, single } : null;
}
// Former rules the user did not decide that are gone without a word: the writer looks at each once.
export const leftOut = (before, after, map, decided) => rewriteReport({ before, after, map, decided: (id) => !decided(id) }).lost.map(({ id }) => id);

// Entries with a line a reader cannot take in at once: longer than 110 characters, more than one sentence, or a full sentence. A hint.
export function wordy(text) {
  if (!isReaderLayout(text)) return [];
  const found = new Set();
  let id = null;
  for (const line of withoutRuleLinks(text).split('\n')) {
    if (/^#{1,6}[ \t]/.test(line)) { id = /^#{4,6}[ \t]+((?:INV|EX|AC)-\d+)\b/.exec(line)?.[1] ?? null; continue; }
    if (id && !line.trim().startsWith('|') && (line.trim().length > 110 || /[가-힣][.;] +\S/.test(line) || /다\.$/.test(line.trim()))) found.add(id);
  }
  return [...found];
}

// Lines of an activity a reader cannot take in at a glance, as { id, why }. Not a reason to write a whole document again (misshapen).
export const LINE_LIMIT = 35;
export function longLines(text, { biz = null } = {}) {
  if (!isReaderLayout(text)) return [];
  const found = [];
  let business = null, id = null, fence = false;
  for (const raw of withoutRuleLinks(text).split('\n')) {
    const line = raw.trim();
    if (/^```/.test(line)) fence = !fence;
    const heading = /^(#{1,6})[ \t]+(.*)$/.exec(line);
    if (heading) {
      if (heading[1].length <= 3) business = heading[1].length === 3 ? /^BIZ-\d+/.exec(heading[2])?.[0] ?? (/^공통 규칙/.test(heading[2]) ? '공통 규칙' : null) : null;
      id = /^(?:INV|EX|AC)-\d+/.exec(heading[2])?.[0] ?? null;
      continue;
    }
    if (fence || !business || biz && business !== biz || line.startsWith('|') || /^[-*][ \t]+확인 대상/.test(line)) continue;
    const length = line.replace(/^(?:[-*]|\d+\.)[ \t]+/, '').length;
    if (length > LINE_LIMIT) found.push({ id: id ?? business, why: `${length} characters in one line ("${line.slice(0, 24)}…"); one fact per line, at most ${LINE_LIMIT}: split conditions and results into bullets, drop nothing` });
  }
  return found;
}

// Where the document leaves the template's form, as { id, why }: a reader sees it on every page, so the worker submits none. Content is
// judged elsewhere; a finished document is never refused for its form.
export function formProblems(text, { biz = null } = {}) {
  if (!isReaderLayout(text)) return [];
  const problems = [], sentences = new Map(), add = (id, why) => problems.push({ id, why });
  let business = null, section = null, id = null, fence = false;
  for (const raw of withoutRuleLinks(text).split('\n')) {
    const line = raw.trim();
    if (/^```/.test(line)) fence = !fence;
    if (fence || !line) continue;
    const heading = /^(#{1,6})[ \t]+(.*)$/.exec(line);
    if (heading) {
      if (heading[1].length < 3) business = null;
      if (heading[1].length === 3) business = /^BIZ-\d+/.exec(heading[2])?.[0] ?? (/^공통 규칙/.test(heading[2]) ? '공통 규칙' : null);
      if (heading[1].length < 5) { section = heading[1].length === 4 ? heading[2].trim() : null; id = null; }
      else id = /^(?:INV|EX|AC)-\d+/.exec(heading[2])?.[0] ?? null;
      continue;
    }
    if (!business || biz && business !== biz) continue;
    if (/^\*\*주체\*\*/.test(line)) { section = '주체'; add(`${business} 주체`, 'is bold text, not a heading; write `#### 주체`'); continue; }
    if (/^\*\*[^*]+\*\*$/.test(line)) { if (section === '주체') section = null; id = null; add(`${business} ${line.replaceAll('*', '')}`, 'is bold text, not a heading; write `#### 핵심 규칙: 주제` for a group of rules'); continue; }
    if (/다\.$/.test(line)) { const at = id ?? `${business} ${section ?? '목적'}`; sentences.set(at, line); }
    if (section === '흐름' && !/^\d+\.[ \t]/.test(line)) add(`${business} 흐름`, 'is running text; write one numbered step per line');
    if (section === '주체' && (!/^[-*][ \t]+[^:：]+[:：][ \t]*\S/.test(line) || /[;；]/.test(line))) add(`${business} 주체`, 'needs one bullet per actor as `이름: 하는 일`');
  }
  for (const at of sentences.keys()) add(at, 'ends as a full sentence (`~한다.`); end on a noun or an action, one condition or result per bullet');
  const mirror = biz ? null : oneToOne(text);
  if (mirror) add('완료 조건', `mirror the rules one by one (${mirror.single} conditions check a single entry, ${mirror.entries} entries); keep the scenes that show the activity is done and let each check several rules`);
  return problems;
}
// Written past the template as a whole, not in a few places: such a document is written again instead of patched.
export function misshapen(text) {
  if (!isReaderLayout(text)) return false;
  const entries = Object.keys(rules(text)).filter((id) => !id.startsWith('AC-')).length;
  return Boolean(oneToOne(text)) || formProblems(text).filter(({ id }) => /^(?:INV|EX)-/.test(id)).length > entries / 2;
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
