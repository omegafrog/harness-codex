// Findings ledger and changed-only recheck for the interface contract review. A blocking finding closes only through a
// recheck answer after a relevant change or an accepted dispute, never because another reviewer passed.
import { fieldForm } from './requirements-layout.mjs';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sessionOutputPath } from './session-output.mjs';

export const STAGE_OWNERS = new Set(['tactical-technology', 'tactical-api', 'tactical-data', 'interface']);
// The sections tactical-design owns itself; only requirements.md is upstream of it.
const DESIGN_OWNERS = new Set(['domain-model', 'aggregate-design', 'application-service', 'context-boundary', 'tactical-design']);
const profileOf = (mode) => mode === 'design'
  ? { owners: DESIGN_OWNERS, upstreamPath: (path) => path.endsWith('/requirements.md') }
  : { owners: STAGE_OWNERS, upstreamPath: (path) => !path.startsWith('docs/implementation/') };
const RELATED_MAX_BYTES = 40 * 1024;
const sha = (value) => createHash('sha256').update(value).digest('hex');

export function ledgerPath(root, planSetId) { return sessionOutputPath(root, join('runtime/range-review-results', planSetId, 'ledger.json')); }
export const designLedgerPath = (root, executionId) => sessionOutputPath(root, join('runtime/executions', executionId, 'design-ledger.json'));
// Changed review criteria do not undo a passed review: what passed stays passed, later changes are judged by the new criteria, and
// a finding still open is judged once more even on unchanged text. Voiding the ledger here made every Harness update cost a full review.
export function underCriteria(ledger, criteria) {
  if (ledger.criteria_digest === criteria) return ledger;
  return { ...ledger, criteria_digest: criteria, findings: ledger.findings.map((f) => (f.status === 'open' ? { ...f, rejudge: true } : f)) };
}
// null for absent or unreadable data: the caller then runs one full review.
export function readLedger(root, planSetId, criteria) {
  try {
    const l = JSON.parse(readFileSync(ledgerPath(root, planSetId), 'utf8'));
    return l?.version === 1 && l.baseline && Array.isArray(l.findings) ? underCriteria(l, criteria) : null;
  } catch { return null; }
}
export async function writeLedger(root, planSetId, ledger, options = {}) {
  const path = ledger.mode === 'design' ? designLedgerPath(root, ledger.execution_id) : ledgerPath(root, planSetId);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify(ledger, null, 2)}\n`, { mode: 0o600, ...options });
}

// Segments are sentences, list items or table-row clauses, so one edit in a very long row stays small.
export function segmentsOf(text) {
  return String(text).split('\n').flatMap((line, index) => line.split(/(?<=[.;])\s+|(?=<li>)|<br\s*\/?>/).map((s) => s.trim()).filter((s) => s && !/^[|\-\s:]+$/.test(s)).map((s) => ({ line: index + 1, text: s })));
}
export const textsDigest = (texts) => sha(JSON.stringify(Object.entries(texts).sort()));
export async function readDocumentTexts(documents) {
  return Object.fromEntries(await Promise.all(Object.entries(documents).map(async ([path, file]) => [path, await readFile(file, 'utf8')])));
}
// The text a reviewer was handed, kept per execution and contract snapshot so later edits are seen as changes.
const reviewedPath = (root, executionId, snapshot) => sessionOutputPath(root, join('runtime/executions', executionId, 'review-bundles', `texts-${sha(String(snapshot))}.json`));
export async function saveReviewedTexts(root, executionId, snapshot, texts) {
  const path = reviewedPath(root, executionId, snapshot);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify(texts), { mode: 0o600 });
}
export function readReviewedTexts(root, executionId, snapshot) {
  try { return JSON.parse(readFileSync(reviewedPath(root, executionId, snapshot), 'utf8')); } catch { return null; }
}

// The ledger of this plan set. Without one, the first complete full-review round of this execution creates it, from the very
// texts its reviewers were handed: a correction made before anyone asked the gate must not cost a second full review.
export async function ensureLedger({ root, planSetId, executionId, criteria, events, coverage }) {
  const known = readLedger(root, planSetId, criteria);
  if (known) return known;
  const range = await import('./range-review.mjs');
  const snapshots = [...new Set(events.filter((e) => e.event === 'SubagentStart' && e.range_bundle_digest && !e.range_recheck).map((e) => e.contract_snapshot))];
  for (const snapshot of snapshots.reverse()) {
    const texts = readReviewedTexts(root, executionId, snapshot);
    if (!texts) continue;
    const state = await range.rangeGateState({ root, planSetId, executionId, bundles: range.buildBundlesFromText(texts), events, coverage });
    if (state.missing.length || state.gaps.length || state.invalid.length) continue;
    return writeFirstLedger({ root, planSetId, executionId, criteria, texts, state });
  }
  return null;
}
export async function writeFirstLedger({ root, planSetId, executionId, criteria, texts, state }) {
  const ledger = newLedger({ criteria, texts, findings: state.blocking, executionId });
  ledger.notes = state.findings.filter((f) => f.category === 'nonblocking');
  ledger.stop = state.reviews.findLast((r) => r.stop)?.stop ?? null;
  await writeLedger(root, planSetId, ledger);
  return ledger;
}

// Applies every completely answered recheck round of this execution, then says what is still pending.
// `checkStop` is range-review's result check; `events` and `coverage` are the reviewer records of the execution.
export async function settleLedger({ root, planSetId, executionId, ledger, texts, events, coverage, checkStop, maxBytes }) {
  const cov = new Map(coverage.map((c) => [c.agent_id, c]));
  const starts = new Map(events.filter((e) => e.event === 'SubagentStart' && e.range_recheck).map((e) => [e.agent_id, e]));
  const groups = new Map();
  for (const stop of events.filter((e) => e.event === 'SubagentStop')) {
    const start = starts.get(stop.agent_id);
    if (!start || start.range_recheck !== `${executionId}:${ledger.round}`) continue;
    const checked = checkStop({ root, start, stop });
    if (checked.problem || cov.get(stop.agent_id)?.coverage === 'gap') continue;
    const group = groups.get(start.contract_snapshot) || { parts: new Map(), count: start.shard_count };
    group.parts.set(start.shard, { ...checked, stop });
    groups.set(start.contract_snapshot, group);
  }
  for (const [snapshot, group] of groups) {
    if (group.parts.size < group.count) continue;
    const reviews = [...group.parts.values()];
    applyRecheck(ledger, { reviews: reviews.map((r) => r.review), texts: readReviewedTexts(root, executionId, snapshot) || texts, executionId });
    ledger.stop = reviews.at(-1).stop;
    await writeLedger(root, planSetId, ledger);
    break;
  }
  const state = ledgerState(ledger, texts, executionId);
  if (state.action !== 'recheck') return { state, bundles: [], pending: [], gaps: [], invalid: [] };
  const bundles = recheckBundles({ state, texts, maxBytes });
  const pending = []; const gaps = []; const invalid = [];
  for (const b of bundles) {
    const stops = events.filter((e) => e.event === 'SubagentStop' && starts.get(e.agent_id)?.range_bundle_digest === b.digest && starts.get(e.agent_id).range_recheck === `${executionId}:${ledger.round}`);
    const results = stops.map((stop) => ({ stop, checked: checkStop({ root, start: starts.get(stop.agent_id), stop }), gap: cov.get(stop.agent_id)?.coverage === 'gap' ? cov.get(stop.agent_id) : null }));
    if (results.some((r) => !r.checked.problem && !r.gap)) continue;
    pending.push(b.k);
    const gap = results.find((r) => !r.checked.problem && r.gap);
    const bad = results.find((r) => r.checked.problem);
    if (gap) gaps.push({ k: b.k, path: b.path, gaps: gap.gap.gaps });
    else if (bad) invalid.push({ k: b.k, ...bad.checked });
  }
  return { state, bundles, pending, gaps, invalid };
}

// The coordinator-facing instruction for open findings; no reviewer is started for any of these.
export function findingsMessage(state, planSetId) {
  const list = (items) => JSON.stringify(items.map((f) => ({ id: f.id, owner_stage: f.owner_stage, summary: f.summary, evidence: f.evidence, rationale: f.rationale, ...(f.answer ? { recheck_reason: f.answer.reason } : {}) })));
  const design = state.mode === 'design';
  const own = state.open.filter((f) => profileOf(state.mode).owners.has(f.owner_stage));
  const fix = design ? 'one batch of edits in your draft' : 'one interface_section_writer with section "fix"';
  const dispute = `To dispute a finding once, with evidence: node .harness/src/workflow/review-ledger.mjs dispute --plan-set-id ${planSetId}${design ? ` --execution-id ${state.execution_id}` : ''} --finding <id> --reason "<why>" --evidence <path:line>.`;
  if (state.action === 'upstream') return `Open findings belong to an upstream stage, so no further review round runs now. ${own.length ? `Finish one correction pass (${fix}) for this stage's findings ${own.map((f) => f.id).join(', ')}, then r` : 'R'}eturn blocked with all upstream findings at once. ${dispute} Upstream findings: ${list(state.upstream)}`;
  if (state.action === 'stopped') return `Findings are still open after one correction and recheck, so there is no third round. Hand each to its owner stage (blocked with owner_stage / dependency_gap); if the owner is this stage, ask the user through the stage's question path${design ? ' (action_required / USER_DECISION_REQUIRED)' : ''}. Still open: ${list(state.stopped)}`;
  return `Independent review found unresolved implementation contracts. ${design ? 'Fix all of them together in your draft, once; for a rule, requirements.md decides and every place that states the rule must agree' : 'Give all of them to one interface_section_writer with section "fix", once'}; then only the changed lines are rechecked. ${dispute} Open findings: ${list(state.open)}`;
}

function without(from, other) {
  const count = new Map();
  for (const s of other) count.set(s.text, (count.get(s.text) || 0) + 1);
  return from.filter((s) => { const n = count.get(s.text) || 0; if (n) count.set(s.text, n - 1); return !n; });
}
export function changesOf(baseline, current) {
  const removed = []; const added = [];
  for (const path of new Set([...Object.keys(baseline), ...Object.keys(current)])) {
    const before = segmentsOf(baseline[path] || ''); const after = segmentsOf(current[path] || '');
    removed.push(...without(before, after).map((s) => ({ path, ...s })));
    added.push(...without(after, before).map((s) => ({ path, ...s })));
  }
  return { removed, added };
}
const methodsIn = (text) => String(text).replaceAll('`', '').match(/\b[A-Z][A-Za-z0-9]*\.[a-z][A-Za-z0-9]*(?=\()/g) || [];
// Type names of two words or more: a contract table keeps the port and its method in separate cells.
const typesIn = (text) => String(text).match(/\b(?:[A-Z][a-z0-9]+){2,}\b/g) || [];
const idsIn = (text) => String(text).match(/\b[A-Z][A-Z0-9]*-\d+\b/g) || [];
export const namesIn = (text) => [...new Set([...methodsIn(text), ...idsIn(text)])];

function citedLines(evidence, texts) {
  return [...String(evidence || '').matchAll(/([\w./-]+\.md):(\d+)/g)].flatMap(([, file, n]) => {
    const path = Object.keys(texts).find((p) => p === file || p.endsWith(`/${file}`) || file.endsWith(`/${p}`));
    const text = path && texts[path].split('\n')[Number(n) - 1];
    return text?.trim() ? [{ path, line: Number(n), text }] : [];
  });
}
export function addFindings(ledger, findings, texts, executionId) {
  for (const f of findings.filter((x) => x.category === 'blocking')) {
    if (ledger.findings.some((old) => old.status === 'open' && old.summary === f.summary && old.evidence === f.evidence)) continue;
    ledger.findings.push({ id: `F${ledger.next++}`, category: 'blocking', owner_stage: f.owner_stage, summary: f.summary, evidence: f.evidence, rationale: f.rationale,
      lines: citedLines(f.evidence, texts), names: namesIn(`${f.summary} ${f.rationale}`), status: 'open', rechecks: 0, execution_id: executionId, dispute: null });
  }
  return ledger;
}
export function newLedger({ criteria, texts, findings, executionId }) {
  return addFindings({ version: 1, criteria_digest: criteria, baseline: texts, findings: [], next: 1, round: 1 }, findings, texts, executionId);
}
export const openFindings = (ledger) => ledger.findings.filter((f) => f.status === 'open');
export function relevantlyChanged(finding, changes, texts) {
  if (finding.lines.some((l) => !(texts[l.path] || '').split('\n').includes(l.text))) return true;
  return [...changes.removed, ...changes.added].some((s) => { const text = s.text.replaceAll('`', ''); return finding.names.some((n) => text.includes(n)); });
}

// What the gate or the reviewer assignment does next: pass | return open findings | stop | upstream | recheck.
export function ledgerState(ledger, texts, executionId) {
  const changes = changesOf(ledger.baseline, texts);
  const open = openFindings(ledger);
  const changed = changes.added.length + changes.removed.length > 0;
  // Upstream findings end this execution without another review; a later execution rechecks them once an upstream document changed.
  const { owners, upstreamPath } = profileOf(ledger.mode);
  const base = { open, changes, mode: ledger.mode, execution_id: ledger.execution_id };
  const upstreamChanged = [...changes.removed, ...changes.added].some((s) => upstreamPath(s.path));
  const upstream = open.filter((f) => !owners.has(f.owner_stage) && !f.dispute?.pending && !f.rejudge && (f.execution_id === executionId || !(upstreamChanged || relevantlyChanged(f, changes, texts))));
  if (upstream.length) return { action: 'upstream', ...base, upstream };
  const stopped = open.filter((f) => f.rechecks >= 1 && f.stopped_execution === executionId && !f.dispute?.pending && !f.rejudge);
  if (stopped.length) return { action: 'stopped', ...base, stopped };
  // A reviewer runs for any change, so it answers every open finding: a fix may sit on a line the finding never cited.
  const targets = changed ? open : open.filter((f) => f.dispute?.pending || f.rejudge);
  if (!changed && !targets.length) return { action: open.length ? 'open' : 'pass', ...base };
  return { action: 'recheck', ...base, targets };
}

// The full table rows that define these type names, and the names their rows are built from (one level), within a fixed budget:
// a row that names a result is judged against what the result contains.
const DEFINITION_MAX_BYTES = 16 * 1024;
export function definitionLines(texts, names) {
  const rows = new Map();
  for (const [path, text] of Object.entries(texts)) text.split('\n').forEach((line, i) => {
    const name = /^\s*\|\s*`?([A-Z][A-Za-z0-9]*)`?\s*\|\s*(?:Value Object|Entity|Domain Service|외부 시스템)/.exec(line)?.[1];
    if (name && !rows.has(name)) rows.set(name, `definition ${path}:${i + 1}: ${line.trim()}`);
  });
  const direct = [...names].filter((name) => rows.has(name));
  const parts = direct.flatMap((name) => typesIn(rows.get(name))).filter((name) => rows.has(name));
  let used = 0;
  return [...new Set([...direct, ...parts])].map((name) => rows.get(name)).filter((line) => { const size = Buffer.byteLength(line) + 1; if (used + size > DEFINITION_MAX_BYTES) return false; used += size; return true; });
}

// Recheck bundles: open findings with their cited lines, changed segments before and after, and related unchanged segments.
export function recheckBundles({ state, texts, maxBytes }) {
  const { changes, targets } = state;
  const rel = (s) => `${s.path}:${s.line}: ${s.text}`;
  const findingText = targets.map((f) => [`=== finding ${f.id} (${f.owner_stage})`, `summary: ${f.summary}`, `rationale: ${f.rationale}`, `evidence: ${f.evidence}`,
    ...f.lines.filter((l) => (texts[l.path] || '').split('\n').includes(l.text)).map((l) => `cited (unchanged) ${l.path}:${(texts[l.path].split('\n').indexOf(l.text)) + 1}: ${l.text}`),
    ...(f.dispute?.pending ? [`disputed by the coordinator: ${f.dispute.reason} (evidence: ${f.dispute.evidence})`] : [])].join('\n'));
  const changeText = [...changes.removed.map((s) => `before ${rel(s)}`), ...changes.added.map((s) => `after ${rel(s)}`)];
  // Methods of changed and finding lines first, then ids the findings name, within a fixed budget.
  const methods = new Set([...[...changes.added, ...changes.removed].flatMap((s) => methodsIn(s.text)), ...targets.flatMap((f) => f.names.filter((n) => n.includes('.')))]);
  const ids = new Set(targets.flatMap((f) => f.names.filter((n) => !n.includes('.'))));
  const changedTexts = new Set(changes.added.map((s) => `${s.path}\n${s.text}`));
  const candidates = Object.entries(texts).flatMap(([path, text]) => segmentsOf(text).map((s) => ({ path, ...s }))).filter((s) => !changedTexts.has(`${s.path}\n${s.text}`));
  const byMethod = candidates.filter((s) => methodsIn(s.text).some((m) => methods.has(m)));
  const byId = candidates.filter((s) => !byMethod.includes(s) && idsIn(s.text).some((i) => ids.has(i)));
  const types = new Set([...changes.added, ...changes.removed, ...targets.map((f) => ({ text: `${f.summary} ${f.rationale}` }))].flatMap((s) => typesIn(s.text)));
  const near = new Set([...byMethod, ...byId]); const users = new Map();
  for (const s of candidates) if (!near.has(s)) for (const type of new Set(typesIn(s.text))) if (types.has(type)) users.set(type, [...(users.get(type) || []), s]);
  // The rarest type first: it says most about the change.
  const byType = [...new Set([...users.values()].sort((a, b) => a.length - b.length).flat())];
  const related = []; let used = 0; let omitted = 0;
  for (const s of [...byMethod, ...byId, ...byType]) { const size = Buffer.byteLength(rel(s)) + 1; if (used + size > RELATED_MAX_BYTES) omitted++; else { related.push(`related ${rel(s)}`); used += size; } }
  if (omitted) related.push(`(${omitted} further related lines omitted; search the reference documents if needed)`);
  // A changed sentence about a rule or criterion is judged against the requirement itself.
  if (state.mode === 'design') {
    const stated = new Set([...changes.added, ...changes.removed].flatMap((s) => idsIn(s.text)).filter((id) => /^(?:INV|EX|AC)-/.test(id)));
    const rules = Object.entries(texts).filter(([path]) => path.endsWith('/requirements.md')).flatMap(([path, text]) => fieldForm(text).split('\n').flatMap((line, i) => stated.has(/^\s*[-*]\s+\**((?:INV|EX|AC)-\d+)\b/.exec(line)?.[1]) ? [`requirement ${path}:${i + 1}: ${line.trim()}`] : []));
    // The rule is stated in more than one place; the reviewer compares them all.
    const shown = new Set(related);
    const places = candidates.filter((s) => idsIn(s.text).some((id) => stated.has(id)) && !s.path.endsWith('/requirements.md')).map((s) => `related ${rel(s)}`).filter((line) => !shown.has(line));
    for (const line of places) { const size = Buffer.byteLength(line) + 1; if (used + size > RELATED_MAX_BYTES * 1.5) break; related.push(line); used += size; }
    related.unshift(...rules);
  }
  // A finding may name the result only through the line it cites.
  related.unshift(...definitionLines(texts, new Set([...types, ...targets.flatMap((f) => f.lines.flatMap((l) => typesIn(l.text)))])));
  const parts = []; let part = { lines: [], bytes: 0, ids: [] };
  [...findingText.map((t, i) => ({ t, id: targets[i].id })), ...changeText.map((t) => ({ t })), ...related.map((t) => ({ t }))].forEach(({ t, id }) => {
    const size = Buffer.byteLength(t) + 1;
    if (part.lines.length && part.bytes + size > maxBytes) { parts.push(part); part = { lines: [], bytes: 0, ids: [] }; }
    part.lines.push(t); part.bytes += size; if (id) part.ids.push(id);
  });
  if (part.lines.length) parts.push(part);
  return parts.map((p, i) => {
    const text = `${p.lines.join('\n')}\n`;
    return { k: i + 1, recheck: true, finding_ids: p.ids, label: 'recheck of changed lines', reference: Object.keys(texts), toc_lines: 0, text, bytes: Buffer.byteLength(text), lines: text.split('\n').length - 1, excerpts: [], digest: sha(`recheck\n${p.ids.join(',')}\n${text}`) };
  });
}

// Applies every part's answers at once and moves the baseline to the reviewed text.
export function applyRecheck(ledger, { reviews, texts, executionId }) {
  for (const answer of reviews.flatMap((r) => r.answers || [])) {
    const f = ledger.findings.find((x) => x.id === answer.id && x.status === 'open');
    if (!f) continue;
    f.answer = { reason: answer.reason, evidence: answer.evidence };
    if (f.dispute) f.dispute.pending = false;
    delete f.rejudge;
    if (answer.status === 'resolved') f.status = 'closed';
    else { f.rechecks += 1; f.stopped_execution = executionId; f.lines = [...citedLines(answer.evidence, texts), ...f.lines.filter((l) => (texts[l.path] || '').split('\n').includes(l.text))]; }
  }
  addFindings(ledger, reviews.flatMap((r) => r.findings), texts, executionId);
  ledger.baseline = texts;
  ledger.round += 1;
  return ledger;
}

export async function disputeFinding({ root, planSetId, executionId = null, id, reason, evidence }) {
  const ledger = JSON.parse(await readFile(executionId ? designLedgerPath(root, executionId) : ledgerPath(root, planSetId), 'utf8'));
  const f = ledger.findings.find((x) => x.id === id && x.status === 'open');
  if (!f) throw new Error(`No open finding ${id}`);
  if (f.dispute) throw new Error(`Finding ${id} was already disputed once`);
  if (!reason?.trim() || !evidence?.trim()) throw new Error('A dispute needs --reason and --evidence');
  f.dispute = { reason: reason.trim(), evidence: evidence.trim(), pending: true };
  await writeLedger(root, planSetId, ledger);
  return f;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url) && process.argv[2] === 'dispute') {
  const flag = (name) => process.argv.includes(`--${name}`) ? process.argv[process.argv.indexOf(`--${name}`) + 1] : undefined;
  await disputeFinding({ root: process.cwd(), planSetId: flag('plan-set-id'), executionId: flag('execution-id'), id: flag('finding'), reason: flag('reason'), evidence: flag('evidence') })
    .then((f) => console.log(`Dispute recorded for ${f.id}; run the gate again to have it rechecked.`), (e) => { console.error(e.message); process.exitCode = 1; });
}
