// The part of the requirements a narrow step needs, cut out by the runner: a worker that writes an answer down, or a reviewer of a few
// changed rules, would otherwise read every document and carry all of it through each of its calls.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { newerDecisions } from './discussion-result.mjs';
import { isReaderLayout, withoutRuleLinks } from './requirements-layout.mjs';
import { lineText } from './requirements-edits.mjs';
import { misshapen } from './requirements-rewrite.mjs';

const ID = /\b(?:INV|EX|AC)-\d+\b/g;
const ID_AT = /(?:INV|EX|AC)-\d+/;
const read = (path) => { try { return readFileSync(path, 'utf8'); } catch { return null; } };
const json = (path) => { try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return null; } };
const unique = (list) => [...new Set(list)];

// { 'BIZ-01': section text, '공통 규칙': … } and { 'INV-01': { biz, text } } of a document in the reader layout.
function sections(text) {
  const biz = {}, entries = {};
  let part = null, id = null;
  for (const line of withoutRuleLinks(text).split('\n')) {
    const heading = /^(#{1,6})[ \t]+(.*)$/.exec(line);
    if (heading && heading[1].length <= 3) { part = heading[1].length === 3 ? /^BIZ-\d+/.exec(heading[2])?.[0] ?? (/^공통 규칙/.test(heading[2]) ? '공통 규칙' : null) : null; id = null; }
    else if (heading) id = part ? /^(?:INV|EX|AC)-\d+/.exec(heading[2])?.[0] ?? null : null;
    if (part) biz[part] = `${biz[part] ?? ''}${line}\n`;
    if (part && id) entries[id] = { biz: part, text: `${entries[id]?.text ?? ''}${line}\n` };
  }
  return { biz, entries };
}
// The rows of the review record (6.5, 6.6, section 7) that speak of these activities or ids, each table with its header.
function recordRows(review, wanted) {
  const out = [];
  let title = null, header = [];
  for (const line of (review ?? '').split('\n')) {
    if (/^#{1,6}[ \t]/.test(line)) { title = line; header = []; continue; }
    if (!line.trim().startsWith('|')) continue;
    if (header.length < 2) { header.push(line); continue; }
    if (!wanted.some((id) => new RegExp(`(?<![\\w-])${id}(?!\\d)`).test(line))) continue;
    if (title) { out.push('', title, '', ...header); title = null; }
    out.push(line);
  }
  return out.join('\n').trim();
}
// Entries of other activities that these ones cite, or that cite them.
function neighbours({ entries }, ids, inside) {
  const cited = unique(ids.flatMap((id) => entries[id]?.text.match(ID) ?? []));
  return Object.keys(entries).filter((id) => !inside.includes(entries[id].biz) && !id.startsWith('AC-') && (cited.includes(id) || (entries[id].text.match(ID) ?? []).some((other) => other !== id && ids.includes(other))));
}

// What the user answered: the question, the chosen option and what it does.
export function answeredQuestions(root, answers) {
  return answers.map(({ question_id, answer }) => {
    const at = String(question_id).lastIndexOf(':'), asked = json(join(root, '.io/runtime/executions', String(question_id).slice(0, at), 'result.json'));
    const question = (asked?.questions ?? asked?.result?.questions ?? [])[Number(String(question_id).slice(at + 1)) - 1] ?? null;
    const option = question?.options?.find(({ id, label }) => answer.includes(`(${id})`) || answer.startsWith(label)) ?? null;
    return { question_id, answer, question, option };
  });
}
const answerLines = (answered) => answered.flatMap(({ question_id, answer, question, option }) => [
  `- ${question_id}: ${question?.title ?? '(question not found)'}`, `  - answer of the user: ${answer}`,
  ...(option ? [`  - what the chosen option does: ${option.consequence ?? ''} ${option.effect ?? ''}`.trimEnd()] : []),
]);

// The written document of a plan set and its parts, or null when it has to be written (again).
function writtenDocument(root, planSetId, draftRoot) {
  const base = [draftRoot, root].filter(Boolean).find((path) => existsSync(join(path, 'docs/specs', planSetId, 'requirements.md')));
  const text = base ? read(join(base, 'docs/specs', planSetId, 'requirements.md')) : null;
  if (!text || !isReaderLayout(text) || misshapen(text)) return null;
  return { parts: sections(text), review: read(join(base, 'docs/specs', planSetId, 'requirements-review.md')) };
}
// The activities, what is tied to them and their review rows.
function activitySections({ parts, review }, biz, heading) {
  const own = Object.keys(parts.entries).filter((id) => biz.includes(parts.entries[id].biz)), near = neighbours(parts, own, biz);
  const records = recordRows(review, [...biz, ...own]);
  return [`## Activities ${heading} (present text)`, '', ...biz.map((id) => parts.biz[id].trim()),
    ...(near.length ? ['', '## Entries of other activities they are tied to', '', ...near.map((id) => parts.entries[id].text.trim())] : []),
    ...(records ? ['', '## Their rows in requirements-review.md', '', records] : [])];
}
// Id and name of every rule outside these activities: the words of a user can end or change a rule of an activity they did not name.
function otherRules({ parts }, biz) {
  const names = Object.entries(parts.entries).filter(([, entry]) => !biz.includes(entry.biz)).map(([, entry]) => `- ${entry.biz} ${entry.text.split('\n')[0].replace(/^#+[ \t]+/, '')}`);
  return names.length ? ['', '## Rules of the other activities (names only)', '', ...names] : [];
}
const narrow = (parts, biz) => biz.length > 0 && biz.length <= Math.max(2, Object.keys(parts.biz).length / 2);

// The entries a request quotes a line of. A short line stands in many sentences by chance.
const QUOTED = 8;
const quotedEntries = ({ entries }, request) => { const said = request.replace(/\s+/g, ' '); return Object.keys(entries).filter((id) => entries[id].text.split('\n').slice(1).map(lineText).some((line) => line.length >= QUOTED && said.includes(line))); };
// The activities of these ids with what is tied to them, for a worker who had only the names; null when none of them exists.
export function shownEntries({ root, planSetId, draftRoot, ids }) {
  const written = writtenDocument(root, planSetId, draftRoot), biz = written ? unique(ids.map((id) => (id.startsWith('BIZ-') ? id : written.parts.entries[id]?.biz)).filter((id) => written.parts.biz[id])) : [];
  return biz.length ? activitySections(written, biz, 'you asked for').join('\n') : null;
}

// What a revision needs: the entries it names or quotes, or, when it does neither, the names of all, to pick from. null when it names
// some that do not exist, or most of the document.
// `decided`: the request is a list of decisions the user took on open points, however many activities it names.
export function revisionBrief({ root, planSetId, request, draftRoot = null, decided = false }) {
  const written = planSetId && request ? writtenDocument(root, planSetId, draftRoot) : null;
  if (!written) return null;
  const named = unique(request.match(/(?<![A-Za-z0-9_-])(?:BIZ|INV|EX|AC)-\d+(?![A-Za-z0-9_-])/g) ?? []), { parts } = written;
  const biz = unique(named.map((id) => (id.startsWith('BIZ-') ? id : parts.entries[id]?.biz)).filter((id) => parts.biz[id]));
  if (decided) return biz.length ? ['## Decisions of the user to write down', '', request, '', ...activitySections(written, biz, 'they concern'), ...otherRules(written, biz)].join('\n') : null;
  if (!named.length) biz.push(...unique(quotedEntries(parts, request).map((id) => parts.entries[id].biz)));
  if (!named.length && !biz.length) return ['## The request names no rule', '', 'Pick from the names below those it is about, then read their activities with step 1 of the guide.', ...otherRules(written, [])].join('\n');
  return narrow(parts, biz) ? [...activitySections(written, biz, 'the request names'), ...otherRules(written, biz)].join('\n') : null;
}

// What a discussion settled after the document was written, with the activities it touches: a worker otherwise searches both documents
// for it piece by piece. null when nothing is newer or the document has to be written anew.
export function discussionBrief({ root, planSetId, draftRoot = null }) {
  const written = planSetId ? writtenDocument(root, planSetId, draftRoot) : null, base = `docs/specs/${planSetId}`, now = read(join(root, base, 'stakeholder-analysis.md'));
  if (!written || !now) return null;
  const git = (...args) => spawnSync('git', args, { cwd: root, encoding: 'utf8', timeout: 15000, maxBuffer: 64 * 1024 * 1024 }).stdout ?? '';
  const at = git('log', '-1', '--format=%H', '--', `${base}/requirements.md`).trim(), before = at ? git('show', `${at}:${base}/stakeholder-analysis.md`) : '';
  const { text, rows, gone, cites } = before ? newerDecisions(before, now) : { text: [], rows: [] };
  if (!text.length && !rows.length) return null;
  const { parts, review } = written, rowsOf = (review ?? '').split('\n').filter((line) => /^\|\s*(?:INV|EX|AC)-\d+/.test(line) && cites.some((cite) => new RegExp(`(?<![\\w-])${cite.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?!\\d)`).test(line)));
  const biz = unique(rowsOf.map((line) => parts.entries[ID_AT.exec(line)[0]]?.biz)).filter((id) => parts.biz[id]);
  return ['## Decided in the discussion after requirements.md was written', '', ...text.flatMap((block) => [block, '']),
    ...(rows.length ? ['New or changed rows of `사용자 의도`:', '', ...rows, ''] : []),
    ...(gone.length ? [`Replaced and no longer valid: ${gone.join(', ')}. A rule whose row cites only these follows the decisions above now.`, ''] : []),
    ...(biz.length ? activitySections(written, biz, 'whose rules cite what changed') : []), ...otherRules(written, biz)].join('\n');
}

// Everything a run that only brings answers needs, or null when the ordinary way applies: no document yet, one that has to be written
// again, or a question that names no activity.
export function answerBrief({ root, planSetId, answers, draftRoot = null }) {
  if (!planSetId || !answers?.length) return null;
  const written = writtenDocument(root, planSetId, draftRoot);
  if (!written) return null;
  const { parts } = written, answered = answeredQuestions(root, answers);
  const biz = unique(answered.flatMap(({ question }) => {
    const cited = question?.gap_ref?.biz ? [question.gap_ref.biz] : JSON.stringify(question ?? '').match(/\b(?:BIZ|INV|EX|AC)-\d+\b/g) ?? [];
    // A question in plain words names none: it is about the points the review record still holds open.
    const named = cited.length ? cited : [...(written.review ?? '').matchAll(/^\|\s*(BIZ-\d+)\s*\|[^\n]*\|\s*미정\s*\|/gm)].map((found) => found[1]);
    return named.map((id) => (id.startsWith('BIZ-') ? id : parts.entries[id]?.biz)).filter((id) => parts.biz[id]);
  }));
  // A question of no activity, or of most of them, is no narrow change.
  if (answered.some(({ question }) => !question) || !narrow(parts, biz)) return null;
  return ['## Answers', ...answerLines(answered), '', ...activitySections(written, biz, 'they concern'), ...otherRules(written, biz)].join('\n');
}

// The same for the reviewer: the changed activities, what is tied to them, the discussion decisions they cite and the answers. null when
// the change is not narrow, so that the reviewer reads the documents.
export function reviewSlice({ text, review, analysis, biz, ids, answered = [] }) {
  if (!isReaderLayout(text) || !biz?.length) return null;
  const parts = sections(text);
  // However many activities changed: the slice is never longer than the documents, and it carries the answers the reviewer has to check.
  if (biz.some((id) => !parts.biz[id])) return null;
  const own = Object.keys(parts.entries).filter((id) => biz.includes(parts.entries[id].biz)), near = neighbours(parts, ids?.length ? ids : own, biz);
  const records = recordRows(review, [...biz, ...own]);
  const decided = unique(records.match(/\b(?:ISS|INT)-\d+\b/g) ?? []);
  const decisions = [];
  let issue = null;
  for (const line of (analysis ?? '').split('\n')) {
    const heading = /^#{1,6}[ \t]+(.*)$/.exec(line);
    if (heading) issue = /^ISS-\d+/.exec(heading[1])?.[0] ?? null;
    if (issue && decided.includes(issue) && /^\*\*결정\*\*/.test(line)) decisions.push(`- ${issue}: ${line.replace(/^\*\*결정\*\*:?\s*/, '')}`);
    if (/^\|/.test(line) && decided.some((id) => id.startsWith('INT-') && new RegExp(`^\\|\\s*${id}\\b`).test(line))) decisions.push(line);
  }
  return [`Changed activities: ${biz.join(', ')}`, ...(ids?.length ? [`Changed entries: ${ids.join(', ')}`] : []), '', ...biz.map((id) => parts.biz[id].trim()),
    ...(near.length ? ['', '## Unchanged entries of other activities they are tied to', '', ...near.map((id) => parts.entries[id].text.trim())] : []),
    ...(records ? ['', '## requirements-review.md', '', records] : []),
    ...(decisions.length ? ['', '## Decisions of the discussion they cite', '', ...decisions] : []),
    ...(answered.length ? ['', '## Answers of the user', '', 'Compare them with the entries above and return `unsupported` and `conflicts` in the same object as `rows` and `gaps`, `[]` for each when there is none. Without these two fields another reviewer has to be started.', '', ...answerLines(answered)] : []), ''].join('\n');
}
