// requirements.md holds what a reader needs. The process records (6.5 업무 결정 점검, 6.6 빈틈 검토, 7. 출처 기록 and the
// per-line "— 출처:" suffixes) live in the sibling requirements-review.md. `splitRequirements` moves them there and
// `joinRequirements` gives every parser the full text again. A plan set that still holds them in requirements.md reads
// unchanged, and its next render or finish moves them.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { mergedStageId, stageCovers } from './worktree-stages.mjs';

export const REQUIREMENTS_REVIEW_DOCUMENT = 'requirements-review.md';
const TITLE = '# 요구사항 검토 기록';
const SOURCES_HEADING = '## 항목별 출처';
// [key, the record's heading, the headings that follow it in the full document]
const MOVED = [
  ['65', /^###[ \t]+6\.5(?!\d)/, /^(?:###[ \t]+6\.(?:[7-9]|\d{2})|##[ \t]+(?:[7-9]|\d{2})\.)/],
  ['66', /^###[ \t]+6\.6(?!\d)/, /^(?:###[ \t]+6\.(?:[7-9]|\d{2})|##[ \t]+(?:[7-9]|\d{2})\.)/],
  ['7', /^##[ \t]+7\.[ \t]*출처 기록\s*$/, /^##[ \t]+(?:[89]|\d{2})\./],
];
// A suffix starts at "출처:" after a dash, or directly after a finished sentence, and runs to the end of its line or table
// cell. "출처" used as a word of the requirement, or a "출처" table column, has neither separator and stays.
const SUFFIX = /(?:[ \t]*[—–][ \t]*|(?<=[.。!?])[ \t]+)출처[ \t]*[:：].*$/;
const DEFINED = /^[ \t]*(?:[-*][ \t]+|\d+[.)][ \t]+)?(?:(?:업무 규칙|예외 시나리오|완료 조건|정상 시나리오)[ \t]*[:：][ \t]*)?((?:SC|INV|EX|AC)-\d+)\b/;

// Every line with its heading scope, outside code fences: visit returns the line to keep, or null to drop it.
function walk(text, visit) {
  let fence = false, scope = '-', moved = null;
  const out = [];
  for (const line of String(text ?? '').split('\n')) {
    if (/^[ \t]*(```|~~~)/.test(line)) fence = !fence;
    const heading = fence ? null : /^(#{1,6})[ \t]+(.*)$/.exec(line);
    if (heading) {
      if (moved && heading[1].length <= moved.level) moved = null;
      const found = MOVED.find(([, pattern]) => pattern.test(line));
      if (found) moved = { key: found[0], level: heading[1].length };
      scope = /\bBIZ-\d+\b/.exec(heading[2])?.[0] ?? heading[2].trim();
    }
    const kept = visit({ line, scope, moved: moved?.key ?? null, fence });
    if (kept !== null) out.push(kept);
  }
  return out.join('\n');
}

// The parts of one line that can carry a suffix: a table row's cells, else the line itself.
const partsOf = (line) => /^[ \t]*\|/.test(line) ? line.split(/(?<!\\)\|/) : [line];
const keyOf = (scope, parts, index) => {
  const bare = parts.map((part) => part.replace(SUFFIX, '').trim());
  const label = bare.length > 1 ? bare.find(Boolean) ?? '' : bare[0];
  return `${scope} :: ${DEFINED.exec(label)?.[1] ?? label.slice(0, 60)} :: ${bare.length > 1 ? index : '-'}`;
};

function stripLine(line, scope, found) {
  if (!/출처[ \t]*[:：]/.test(line)) return line;
  const parts = partsOf(line);
  return parts.map((part, index) => {
    const suffix = SUFFIX.exec(part)?.[0].trim();
    if (!suffix) return part;
    found?.push([keyOf(scope, parts, index), suffix]);
    return part.replace(SUFFIX, '') + (parts.length > 1 ? ' ' : '');
  }).join('|');
}

export const stripSourceSuffixes = (markdown) => markdown === null || markdown === undefined ? markdown
  : walk(markdown, ({ line, scope, moved, fence }) => moved || fence ? line : stripLine(line, scope));

// Documents hold only what is valid now; Git keeps how they changed. Drops the `출처·변경 이력` field older documents still have.
export function withoutHistory(markdown) {
  let dropping = false;
  return walk(markdown, ({ line, fence }) => {
    if (fence) dropping = false;
    else if (/^- (?:출처\s*·\s*)?변경 이력[ \t]*[:：]/.test(line)) { dropping = true; return null; }
    else if (dropping && line.trim() && !/^\s/.test(line)) dropping = false;
    return dropping && line.trim() ? null : line;
  });
}

function readReview(review) {
  const sections = {}, sources = new Map();
  let listing = false;
  walk(review, ({ line, moved }) => {
    if (/^##[ \t]/.test(line)) listing = line.trim() === SOURCES_HEADING;
    if (moved) (sections[moved] ??= []).push(line);
    const entry = listing ? /^- (.* :: .* :: (?:\d+|-)) :: (.*)$/.exec(line) : null;
    if (entry) sources.set(entry[1], [...(sources.get(entry[1]) ?? []), entry[2]]);
    return null;
  });
  for (const key of Object.keys(sections)) sections[key] = sections[key].join('\n').trimEnd();
  return { sections, sources };
}

// Section 7 is a record that grows: rows written again replace the recorded row of the same ID, the others stay.
function mergeRecords(recorded, written) {
  if (!recorded) return written;
  const id = (line) => /^\|[ \t]*([A-Za-z]+-\d+)\b/.exec(line)?.[1];
  const rewritten = new Set(written.split('\n').map(id).filter(Boolean));
  const kept = recorded.split('\n').slice(1).filter((line) => id(line) && !rewritten.has(id(line)));
  const lines = written.split('\n');
  const separator = lines.findIndex((line) => /^\|[ \t:|-]+\|[ \t]*$/.test(line));
  if (separator < 0) return [...recorded.split('\n'), ...lines.slice(1)].join('\n');
  lines.splice(separator + 1, 0, ...kept);
  return lines.join('\n');
}

// Moves the review records out of `requirements` into `review` (null when there is none). Returns both texts; a
// requirements.md without records comes back unchanged.
export function splitRequirements(requirements, review = null) {
  const found = [], written = {};
  const rest = walk(requirements, ({ line, scope, moved, fence }) => {
    if (moved) { (written[moved] ??= []).push(line); return null; }
    return fence ? line : stripLine(line, scope, found);
  });
  if (!found.length && !Object.keys(written).length) return { requirements, review };
  const { sections, sources } = readReview(review);
  for (const [key, lines] of Object.entries(written)) {
    const text = lines.join('\n').trimEnd();
    sections[key] = key === '7' ? mergeRecords(sections[key], text) : text;
  }
  const fresh = new Map();
  for (const [key, suffix] of found) fresh.set(key, [...(fresh.get(key) ?? []), suffix]);
  for (const [key, suffixes] of fresh) sources.set(key, suffixes);
  const listed = [...sources].flatMap(([key, suffixes]) => suffixes.map((suffix) => `- ${key} :: ${suffix}`));
  const blocks = [TITLE, ...MOVED.map(([key]) => sections[key]), listed.length ? `${SOURCES_HEADING}\n\n${listed.join('\n')}` : null].filter(Boolean);
  return { requirements: `${rest.trimEnd()}\n`, review: `${blocks.join('\n\n')}\n` };
}

// The full requirements text: each recorded suffix back on its line, the recorded sections appended. A record that
// requirements.md still holds wins over the recorded one.
export function joinRequirements(requirements, review) {
  if (requirements === null || requirements === undefined || !review) return requirements;
  const { sections, sources } = readReview(review);
  const present = new Set();
  const restored = walk(requirements, ({ line, scope, moved, fence }) => {
    if (moved) present.add(moved);
    if (moved || fence || SUFFIX.test(line)) return line;
    const parts = partsOf(line);
    return parts.map((part, index) => {
      const suffix = part.trim() ? sources.get(keyOf(scope, parts, index))?.shift() : null;
      return suffix ? `${part.trimEnd()} ${suffix}${parts.length > 1 ? ' ' : ''}` : part;
    }).join('|');
  });
  // Each record returns to its place in the document order, so the full text reads as it did before the split.
  const lines = restored.trimEnd().split('\n');
  let added = false;
  for (const [key, , following] of MOVED) {
    if (present.has(key) || !sections[key]) continue;
    const at = lines.findIndex((line) => following.test(line));
    const block = sections[key].split('\n');
    if (at < 0) lines.push('', ...block);
    else lines.splice(at, 0, ...block, '');
    added = true;
  }
  return added ? `${lines.join('\n')}\n` : restored;
}

// Files of the requirements stage that only its own checks and reviewer use: whether every decision was taken is settled there, so no later
// design stage gets them as input. `requirements.json` repeats the document for tools; ticket planning reads it.
export const requirementsOnlyInput = (path, stageId) => typeof path === 'string' && /^docs\/specs\/[^/]+\/requirements(?:-review\.md|\.json)$/.test(path)
  && !stageCovers(stageId, 'requirements') && (path.endsWith('.md') || mergedStageId(stageId) === 'tactical-design');
// What tactical design is not given: documents of the stages after it, the copy of the requirements per activity and drawings. It designs from
// the requirements, the context map and the terms.
export const outsideTacticalDesign = (path, stageId) => typeof path === 'string' && mergedStageId(stageId) === 'tactical-design'
  && /^docs\/(?:implementation\/|specs\/[^/]+\/(?:biz|diagrams)\/)/.test(path);
export const requirementsReviewPath = (planSetId) => `docs/specs/${planSetId}/${REQUIREMENTS_REVIEW_DOCUMENT}`;
const readOrNull = (path) => existsSync(path) ? readFileSync(path, 'utf8') : null;

// A file as a commit holds it; null when that commit has none.
export function committedText(root, path, commit = 'HEAD') {
  const shown = spawnSync('git', ['show', `${commit}:${path}`], { cwd: root, encoding: 'utf8', timeout: 15000, maxBuffer: 64 * 1024 * 1024 });
  return shown.status === 0 ? shown.stdout : null;
}
export const committedRequirements = (root, planSetId, commit) => joinRequirements(committedText(root, `docs/specs/${planSetId}/requirements.md`, commit), committedText(root, requirementsReviewPath(planSetId), commit));

// The full text of the plan set's canonical documents, or null without a requirements.md.
export function readFullRequirements(root, planSetId) {
  return joinRequirements(readOrNull(join(root, `docs/specs/${planSetId}/requirements.md`)), readOrNull(join(root, requirementsReviewPath(planSetId))));
}

// Writes both canonical documents in the split layout. `text` replaces requirements.md before the split.
export function writeSplitRequirements(root, planSetId, text = null) {
  const path = join(root, `docs/specs/${planSetId}/requirements.md`), reviewPath = join(root, requirementsReviewPath(planSetId));
  const before = readOrNull(path), review = readOrNull(reviewPath);
  if (text === null && before === null) return false;
  const next = splitRequirements(text ?? before, review);
  // The record is written first: an interrupted run leaves a duplicate, never a loss.
  if (next.review !== null && next.review !== review) writeFileSync(reviewPath, next.review);
  if (next.requirements !== before) writeFileSync(path, next.requirements);
  return next.requirements !== before || next.review !== review;
}
