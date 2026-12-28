// Range-bundle review of the interface-mode tactical_contract_reviewer: Harness cuts the design documents into per-context
// bundles, a reviewer reads one bundle completely and returns findings only. Design mode never uses this module.
import { FINDING_DUTY_TEXT } from './stage-duties.mjs';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { documentIndex } from './document-index.mjs';
import { sessionOutputPath } from './session-output.mjs';
import { checklistBlock } from './stage-references.mjs';
import { subagentShellCalls } from './subagent-transcript.mjs';
import { evidencePaths, validTacticalFinding } from './tactical-contract-review.mjs';

export const BUNDLE_MAX_BYTES = 120 * 1024;
const OWNERS = new Set(['requirements', 'domain-model', 'aggregate-design', 'application-service', 'context-boundary', 'tactical-design', 'tactical-technology', 'tactical-ui', 'tactical-api', 'tactical-data', 'interface']);
const sha = (text) => createHash('sha256').update(text).digest('hex');
const bytes = (text) => Buffer.byteLength(text);

// Headings (level, title, 1-based line) outside code fences.
function headings(lines) {
  const out = [];
  let fence = false;
  lines.forEach((line, i) => {
    if (/^\s*(```|~~~)/.test(line)) fence = !fence;
    const m = !fence && /^(#{1,6})\s+(.*\S)\s*$/.exec(line);
    if (m) out.push({ level: m[1].length, title: m[2], line: i + 1 });
  });
  return out;
}
// Sections of one heading level: from the heading to the line before the next heading of the same or a higher level.
function sections(lines, hs, level) {
  return hs.map((h, i) => {
    if (h.level !== level) return null;
    const next = hs.slice(i + 1).find((n) => n.level <= level);
    return { ...h, from: h.line, to: next ? next.line - 1 : lines.length };
  }).filter(Boolean);
}
const trimEnd = (lines, from, to) => { let t = to; while (t > from && !lines[t - 1].trim()) t -= 1; return t; };

function excerpt(doc, from, to, heading) {
  const t = trimEnd(doc.lines, from, to);
  const text = doc.lines.slice(from - 1, t).join('\n');
  return { path: doc.path, from, to: t, heading, text, digest: sha(`${doc.path}\n${text}`) };
}

const isRow = (line) => /^\s*\|/.test(line);
const kb = (n) => (n / 1024).toFixed(1);
const TOC_ORDER = ['tactical-design.md', 'requirements.md', 'domain-model.md', 'api.md', 'data.md', 'technology.md', 'ui.md'];
const TOC_HINT = "Other documents: open only the line ranges you need from this table, or find a name with `rg -n '<Name>' docs/`.";

// One line per ##/### heading of the design documents; every bundle starts with it. Not part of read coverage.
function tocLinesOf(docs) {
  const out = [];
  for (const name of TOC_ORDER) {
    const doc = Object.values(docs).find((d) => d.path.endsWith(`/${name}`) || d.path === name);
    if (!doc) continue;
    for (const s of documentIndex(doc.lines.join('\n')).sections) {
      if (s.depth < 2 || s.depth > 3) continue;
      out.push(`${doc.path} L${s.start}-${s.end} ${kb(s.bytes)}KB ${s.path.split(' > ').at(-1).trim()}`);
    }
  }
  return [...out, TOC_HINT, ''];
}

// Heading sections (levels 1-3) in document order as {from, to, heading, level}; to excludes trailing blank lines.
function units(doc) {
  const bounds = doc.hs.filter((h) => h.level <= 3);
  const list = [];
  const first = bounds[0]?.line ?? doc.lines.length + 1;
  if (first > 1) list.push({ from: 1, to: first - 1, heading: '', level: 0 });
  bounds.forEach((h, i) => list.push({ from: h.line, to: (bounds[i + 1]?.line ?? doc.lines.length + 1) - 1, heading: h.title, level: h.level }));
  return list.map((u) => ({ ...u, doc, to: trimEnd(doc.lines, u.from, u.to) })).filter((u) => doc.lines.slice(u.from - 1, u.to).some((l) => l.trim()));
}
const unitBytes = (u) => { let n = 0; for (let l = u.from; l <= u.to; l += 1) n += bytes(u.doc.lines[l - 1]) + 1; return n; };

// Cuts a unit larger than `budget` into the fewest parts at table-row boundaries, else line boundaries (never mid-line).
function cutUnit(u, budget) {
  const parts = [];
  let from = u.from;
  while (from <= u.to) {
    let to = from, acc = bytes(u.doc.lines[from - 1]) + 1;
    while (to < u.to && acc + bytes(u.doc.lines[to]) + 1 <= budget) { to += 1; acc += bytes(u.doc.lines[to - 1]) + 1; }
    if (to < u.to) {
      let rowCut = -1;
      for (let l = to; l > from; l -= 1) if (isRow(u.doc.lines[l - 1]) && isRow(u.doc.lines[l])) { rowCut = l; break; }
      if (rowCut > 0) to = rowCut;
    }
    parts.push({ ...u, from, to, heading: u.heading });
    from = to + 1;
  }
  return parts;
}

// Packs units in order into parts of at most `budget` bytes; a unit that does not fit is cut (### sections are already units).
function pack(list, budget) {
  const parts = [];
  let cur = [], size = 0;
  for (const u of list) {
    for (const piece of unitBytes(u) > budget ? cutUnit(u, budget) : [u]) {
      const n = unitBytes(piece) + 80;
      if (cur.length && size + n > budget) { parts.push(cur); cur = []; size = 0; }
      cur.push(piece); size += n;
    }
  }
  if (cur.length) parts.push(cur);
  return parts;
}

// Consecutive units of one document with only blank lines between them become one excerpt.
function toExcerpts(list) {
  const merged = [];
  for (const u of list) {
    const prev = merged.at(-1);
    if (prev && prev.doc === u.doc && u.from > prev.to && u.doc.lines.slice(prev.to, u.from - 1).every((l) => !l.trim())) prev.to = u.to;
    else merged.push({ ...u });
  }
  return merged.map((u) => excerpt(u.doc, u.from, u.to, u.heading));
}

export function buildBundlesFromText(texts) {
  const docs = {};
  for (const [path, text] of Object.entries(texts)) { const lines = String(text).split('\n'); docs[path] = { path, lines, hs: headings(lines) }; }
  const find = (name) => Object.values(docs).find((d) => d.path.endsWith(`/${name}`) || d.path === name);
  const tactical = find('tactical-design.md'), data = find('data.md');
  const reference = ['domain-model.md', 'requirements.md'].map(find).filter(Boolean).map((d) => d.path);
  const toc = tocLinesOf(docs);
  const tocBytes = bytes(toc.join('\n')) + 1;
  const budget = Math.max(1024, BUNDLE_MAX_BYTES - tocBytes);
  const groups = []; // { label, parts: [units[]] }
  const taken = new Map(Object.values(docs).map((d) => [d, new Set()])); // unit starts used by context bundles

  if (tactical) {
    const tu = units(tactical);
    for (const s of sections(tactical.lines, tactical.hs, 2)) {
      const m = /^BC\s+(.+)$/.exec(s.title);
      if (!m) continue;
      const name = m[1].trim();
      const inside = tu.filter((u) => u.from >= s.from && u.from <= s.to);
      inside.forEach((u) => taken.get(tactical).add(u.from));
      const list = inside.filter((u) => u.from === s.from || (u.level === 3 && /Application Service|사용 인터페이스/.test(u.heading)));
      if (data) {
        const re = new RegExp(`^BC\\s+${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:\\s|$)`);
        for (const u of units(data)) if (u.level === 3 && re.test(u.heading)) { list.push(u); taken.get(data).add(u.from); }
      }
      groups.push({ label: `BC ${name}`, parts: pack(list, budget) });
    }
  }
  const rest = [];
  for (const doc of [tactical, data, ...['api.md', 'technology.md', 'ui.md'].map(find)].filter(Boolean)) rest.push(...units(doc).filter((u) => !taken.get(doc).has(u.from)));
  const restParts = pack(rest, budget);
  const docLabel = (part) => {
    const names = [...new Set(part.map((u) => u.doc.path.split('/').pop()))];
    return names.length === 1 ? (/^(data|tactical-design)\.md$/.test(names[0]) ? `${names[0]} 기타` : names[0]) : 'contracts';
  };
  const labelled = restParts.map((p) => ({ label: docLabel(p), parts: [p] }));
  const out = [];
  for (const g of [...groups, ...labelled]) g.parts.forEach((p, i) => out.push({ label: g.parts.length > 1 ? `${g.label} (${i + 1}/${g.parts.length})` : g.label, units: p }));
  const same = new Map();
  for (const o of out) same.set(o.label, (same.get(o.label) || 0) + 1);
  const seen = new Map();
  return out.map((o, i) => {
    let label = o.label;
    if (same.get(label) > 1) { const n = (seen.get(label) || 0) + 1; seen.set(label, n); label = `${label} ${n}/${same.get(label)}`; }
    const excerpts = toExcerpts(o.units);
    const oversize = excerpts.some((e) => e.text.split('\n').some((l) => bytes(l) + 1 > budget));
    const text = `${[...toc, ...excerpts.flatMap((e, j) => [...(j ? [''] : []), `=== ${e.path}:${e.from}-${e.to} (${e.heading})`, e.text])].join('\n')}\n`;
    return { k: i + 1, label, ...(oversize ? { oversize: true } : {}), reference, toc_lines: toc.length, text, bytes: bytes(text), lines: text.split('\n').length - 1, excerpts: excerpts.map(({ path, from, to, digest }) => ({ path, from, to, digest })), digest: sha(excerpts.map((e) => e.digest).join('\n')) };
  });
}

// Reads the effective (draft) documents and builds the bundles. `documents` maps repo path to absolute file.
export async function buildBundles({ documents }) {
  const texts = {};
  for (const [path, file] of Object.entries(documents)) texts[path] = await readFile(file, 'utf8').catch(() => '');
  return buildBundlesFromText(texts);
}

export async function writeBundles({ root, executionId, bundles }) {
  for (const b of bundles) {
    const file = sessionOutputPath(root, `runtime/executions/${executionId}/review-bundles/${b.k}.md`);
    await mkdir(dirname(file), { recursive: true, mode: 0o700 });
    await writeFile(file, b.text, { mode: 0o600 });
    b.path = file;
  }
  return bundles;
}

export const RANGE_OUTPUT_CONTRACT = 'Reply with exactly one JSON object as your final message, no prose, no code fence: {"verdict":"pass"|"revise","findings":[{"category":"blocking"|"nonblocking","owner_stage":"<one of: requirements, domain-model, aggregate-design, application-service, context-boundary, tactical-design, tactical-technology, tactical-ui, tactical-api, tactical-data, interface>","summary":"<finding in Korean>","evidence":"<document path:line you read, e.g. docs/x.md:12>","rationale":"<why it is a defect and its consequence>"}]}. A blocking finding is a confirmed contract violation (a contradiction, a missing provider or caller) and its evidence names an existing document path. A blocking finding also has the key "duty" described above. Verdict revise exactly when a blocking finding exists. Add no other keys.';

export const READ_CHUNK_BYTES = 12 * 1024;
// Consecutive 1-based line ranges of at most READ_CHUNK_BYTES each; a single longer line is its own range.
export function readChunks(text) {
  const lines = String(text).split('\n');
  if (lines.at(-1) === '') lines.pop();
  const chunks = [];
  let from = 1; let size = 0;
  lines.forEach((line, i) => {
    const n = bytes(line) + 1;
    if (i + 1 > from && size + n > READ_CHUNK_BYTES) { chunks.push([from, i]); from = i + 1; size = 0; }
    size += n;
  });
  if (lines.length) chunks.push([from, lines.length]);
  return chunks;
}
const rangesText = (rs) => rs.map(([a, b]) => `${a}-${b}`).join(', ');

const RECHECK_INSTRUCTIONS = [
  'This is a recheck. The bundle holds only open findings, the lines changed since the last review ("before"/"after") and related lines, each as path:line. Do not re-review unchanged text.',
  'Answer every finding id in the bundle: "resolved" only when the current lines remove the defect, or when the coordinator\'s dispute is correct; otherwise "open". Answer "resolved" as well when the finding breaks no duty of its owner stage. Add new findings only about the changed lines. A "definition" line is the full row that defines a name used in the findings or changes; read it before you call data missing. A "before" line with no "after" line is a deletion: report it when a duty was fulfilled only there. Where a "requirement" line is shown, every changed and related line that states the same rule must agree with it.',
  'Return only one JSON object, no other keys: {"verdict":"pass"|"revise","findings":[{"category":"blocking"|"nonblocking","owner_stage":"<stage>","summary":"<Korean>","evidence":"<path:line>","rationale":"<why>","duty":"<id, blocking only>"}],"answers":[{"id":"F1","status":"resolved"|"open","reason":"<why>","evidence":"<path:line>"}]}. The verdict is "pass" exactly when there is no blocking new finding and no open answer.',
];
export async function rangeAssignmentText({ root, bundle, count, mode = 'interface' }) {
  return [
    `Harness assignment for this tactical_contract_reviewer (${mode} range review, bundle ${bundle.k} of ${count}: ${bundle.label}).`,
    bundle.reference?.length ? `Approved in earlier stages and not part of the bundle: ${bundle.reference.join(', ')}. Open the referenced sections only when a contract in your bundle depends on them.` : '',
    `Bundle file: ${bundle.path} (${bundle.bytes} bytes, ${bundle.lines} lines). Read it completely with exactly one \`sed -n 'A,Bp' ${bundle.path}\` call per range, in order, A-B being: ${rangesText(readChunks(bundle.text ?? ''))}. The tool cuts off long outputs; a read whose output was cut off ("truncated output") does not count as read, and Harness checks that every line was read. The first lines are a table of contents of the other documents (not checked); excerpts start with "=== <path>:<from>-<to> (<heading>)". Do not open source code. Return only findings.`,
    // Before the checklist: the end of a long start context is only in a file.
    ...(bundle.recheck ? RECHECK_INSTRUCTIONS : [RANGE_OUTPUT_CONTRACT]),
    ...checklistBlock(root, mode === 'design' ? 'tactical-design' : 'interface').join('\n').split('\n').filter((l) => !/caller_locations|`(?:calls|flow|state|failures|existing):/.test(l)),
    'Also check across the documents only, without opening code, that a call gives the callee what it needs in meaning and time, every used value has a producer, state changes have an owner and port failures are handled; report each defect as a finding with the row id in brackets. Do not fill any per-id record.',
    FINDING_DUTY_TEXT,
  ].filter(Boolean).join('\n');
}

// JSON shape, owner stage, verdict consistency and an existing path in each blocking finding's evidence.
export function checkRangeReview({ root, start, stop }) {
  const bad = (problem, reason = 'INVALID') => ({ problem, reason });
  if (!start || !start.agent_id || !start.session_id || start.session_id !== stop.session_id || start.forked || stop.forked || stop.provenance_verified !== true || !start.contract_snapshot || start.contract_snapshot !== stop.contract_snapshot) return bad(`The independent reviewer provenance could not be verified; run a fresh reviewer.`, 'UNVERIFIED');
  let review; try { review = JSON.parse(stop.result); } catch { return bad('The independent reviewer returned invalid JSON; run it again.'); }
  if (!review || Object.keys(review).sort().join(',') !== (start.recheck_ids ? 'answers,findings,verdict' : 'findings,verdict') || !['pass', 'revise'].includes(review.verdict) || !Array.isArray(review.findings)) return bad('The independent reviewer returned an invalid result shape; run it again.');
  for (const f of review.findings) {
    if (!validTacticalFinding(f, OWNERS) || !['blocking', 'nonblocking'].includes(f.category)) return bad('The independent reviewer returned an invalid finding; run it again.');
    if (f.category === 'blocking' && !evidencePaths(f.evidence).some((p) => existsSync(join(root, p)))) return bad(`A blocking finding names no existing repository path in its evidence: ${f.summary}`);
  }
  const blocking = review.findings.filter((f) => f.category === 'blocking');
  let open = 0;
  if (start.recheck_ids) {
    const answers = Array.isArray(review.answers) ? review.answers : [];
    if (answers.length !== start.recheck_ids.length || !start.recheck_ids.every((id) => answers.some((a) => a?.id === id && ['resolved', 'open'].includes(a.status) && a.reason && a.evidence))) return bad(`Answer every finding id (${start.recheck_ids.join(', ')}) exactly once with status, reason and evidence.`);
    open = answers.filter((a) => a.status === 'open').length;
  }
  if ((review.verdict === 'pass') === (blocking.length + open > 0)) return bad('The independent reviewer returned a verdict inconsistent with its findings; run it again.');
  return { review, unresolvedFindings: blocking };
}

// Lines of the bundle the subagent read, from its shell commands. Returns {gaps:[[from,to]], unmeasured}.
export function readCoverage({ commands, bundlePath, total, tocLines = 0 }) {
  if (!Array.isArray(commands)) return { unknown: true, gaps: [], unmeasured: false };
  const covered = new Set();
  let unmeasured = false;
  let truncated = false;
  const mark = (a, b) => { for (let l = Math.max(1, a); l <= Math.min(total, b); l += 1) covered.add(l); };
  const rel = bundlePath.split('/').slice(-3).join('/');
  for (const call of commands) {
    const cmd = typeof call === 'string' ? call : call.command;
    if (typeof call !== 'string' && call.truncated) { if (cmd.includes(bundlePath) || cmd.includes(rel)) truncated = true; continue; }
    if (!cmd.includes(bundlePath) && !cmd.includes(rel)) continue;
    let m;
    if (/\b(?:python3?|node|perl|ruby)\b/.test(cmd)) { unmeasured = true; mark(1, total); continue; }
    if (/\bsed\b.*\s-n\b|\bsed\s+-n/.test(cmd)) {
      const re = /(\d+)(?:,(\+?)(\d+))?p/g; let any = false;
      for (const r of cmd.matchAll(re)) { any = true; const a = Number(r[1]); mark(a, r[3] === undefined ? a : r[2] ? a + Number(r[3]) : Number(r[3])); }
      if (any) continue;
    }
    if ((m = /\bhead\s+(?:-n\s*|-)(\d+)/.exec(cmd))) { mark(1, Number(m[1])); continue; }
    if ((m = /\btail\s+(?:-n\s*)?\+(\d+)/.exec(cmd))) { mark(Number(m[1]), total); continue; }
    if ((m = /\btail\s+(?:-n\s*|-)(\d+)/.exec(cmd))) { mark(total - Number(m[1]) + 1, total); continue; }
    if ((m = /NR\s*>=\s*(\d+)\s*&&\s*NR\s*<=\s*(\d+)/.exec(cmd))) { mark(Number(m[1]), Number(m[2])); continue; }
    if (/\b(?:cat|nl|less|more)\b/.test(cmd)) mark(1, total);
  }
  const gaps = [];
  for (let l = tocLines + 1; l <= total; l += 1) {
    if (covered.has(l)) continue;
    if (gaps.length && gaps.at(-1)[1] === l - 1) gaps.at(-1)[1] = l; else gaps.push([l, l]);
  }
  return { unknown: false, gaps, unmeasured, truncated };
}

export function rangeCoverageOf({ transcriptPath, bundlePath, total, tocLines = 0 }) {
  const cov = readCoverage({ commands: subagentShellCalls(transcriptPath), bundlePath, total, tocLines });
  try { cov.chunks = readChunks(readFileSync(bundlePath, 'utf8')); } catch { cov.chunks = []; }
  return cov;
}
export function coverageSendBack({ gaps, bundlePath, chunks = [], truncated = false }) {
  const head = `Harness: you have not read lines ${rangesText(gaps)} of ${bundlePath}.`;
  const cut = truncated ? ' The output of earlier reads was cut off by the tool, and a cut-off output does not count as read.' : '';
  const parts = chunks.filter(([a, b]) => gaps.some(([x, y]) => a <= y && b >= x));
  const how = parts.length ? ` Read exactly these ranges, one \`sed -n 'A,Bp' ${bundlePath}\` call each: ${rangesText(parts)}.` : '';
  return `${head}${cut}${how} Read them and reply again with the complete JSON object.`;
}

const resultFile = (root, planSetId, digest) => sessionOutputPath(root, `runtime/range-review-results/${planSetId}/${digest}.json`);
import { reviewCriteriaDigest } from './review-criteria-digest.mjs';
export async function recordRangeResult({ root, planSetId, digest, executionId, review, contractSnapshot = null }) {
  const file = resultFile(root, planSetId, digest);
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  await writeFile(file, `${JSON.stringify({ digest, execution_id: executionId, verdict: review.verdict, findings: review.findings, contract_snapshot: contractSnapshot ?? null, criteria_digest: await reviewCriteriaDigest(root), recorded_at: new Date().toISOString() })}\n`, { mode: 0o600 });
}
export async function hasRangeResult({ root, planSetId, digest }) { return (await carriedResult(root, planSetId, digest)) !== null; }
async function carriedResult(root, planSetId, digest) {
  try { const r = JSON.parse(await readFile(resultFile(root, planSetId, digest), 'utf8')); return r.verdict === 'pass' && r.criteria_digest === await reviewCriteriaDigest(root) ? r : null; } catch { return null; }
}

// The gate state of the current bundles. `events` are the live reviewer events of this execution; `coverage` the RangeCoverage
// records. Every bundle needs a reviewer stop that passed the read check, or a recorded result for identical excerpt digests.
export async function rangeGateState({ root, planSetId, executionId, bundles, events, coverage = [] }) {
  const missing = [], gaps = [], invalid = [], carried = [], reviews = [];
  const cov = new Map(coverage.map((c) => [c.agent_id, c]));
  const starts = new Map(events.filter((e) => e.event === 'SubagentStart' && e.range_bundle_digest).map((e) => [e.agent_id, e]));
  for (const b of bundles) {
    const stops = events.filter((e) => e.event === 'SubagentStop' && starts.get(e.agent_id)?.range_bundle_digest === b.digest);
    let ok = null, problem = null, gap = null;
    for (const stop of stops.reverse()) {
      const start = starts.get(stop.agent_id);
      const checked = checkRangeReview({ root, start, stop });
      if (checked.problem) { problem ||= checked; continue; }
      const c = cov.get(stop.agent_id);
      if (c?.coverage === 'gap') { gap ||= c; continue; }
      ok = { ...checked, stop, start, coverage: c?.coverage || 'unknown' }; break;
    }
    if (ok) { reviews.push({ k: b.k, ...ok }); await recordRangeResult({ root, planSetId, digest: b.digest, executionId, review: ok.review, contractSnapshot: ok.stop.contract_snapshot }).catch(() => {}); continue; }
    const prior = await carriedResult(root, planSetId, b.digest);
    if (prior) { carried.push(b.k); reviews.push({ k: b.k, review: { verdict: prior.verdict, findings: prior.findings }, carried: true }); continue; }
    if (problem && problem.reason === 'UNVERIFIED') invalid.push({ k: b.k, ...problem });
    else if (problem) invalid.push({ k: b.k, ...problem });
    else if (gap) gaps.push({ k: b.k, path: b.path, gaps: gap.gaps });
    else missing.push(b.k);
  }
  const findings = reviews.flatMap((r) => r.review.findings);
  return { missing, gaps, invalid, carried, reviews, findings, blocking: findings.filter((f) => f.category !== 'nonblocking'), review: { verdict: findings.some((f) => f.category !== 'nonblocking') ? 'revise' : 'pass', findings } };
}
