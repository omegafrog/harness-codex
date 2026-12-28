import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { briefSections, hasScreenSections, sectionProblems } from './brief-sections.mjs';
import { IMPECCABLE_USE, impeccableProblems, screenSlots } from './impeccable-use.mjs';
import { requirementItems } from './requirements-id-diff.mjs';
import { segmentsOf } from './review-ledger.mjs';
import { stageExecutionPaths } from './session-output.mjs';

// What a frontend design still owes: every rule, service and screen row that changed since the last design accepted by this
// check. The worker fills one entry per change; code only checks that the quoted brief text exists, never what it means.
const LIST = 'design-changes.json', BASE = 'design-base.json', DRAFT = 'design-brief-draft.md';
const ID = /\b(?:BIZ|AC|AS|EX|INV)-\d+/g;
const NEW_ID = /^(?:BIZ|AC|AS)-/;
const MIN_QUOTE = 8;
const SHOWN_CHARS = 700;
const flat = (text) => String(text ?? '').replace(/\s+/g, ' ').trim();
const readText = (path) => { try { return readFileSync(path, 'utf8'); } catch (error) { if (error.code === 'ENOENT') return ''; throw error; } };
const readJson = (path) => { try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return null; } };
const writeJson = (path, value) => writeFileSync(path, `${JSON.stringify(value, null, 1)}\n`, { mode: 0o600 });
const sentences = (text) => [...new Set(segmentsOf(text).map((part) => flat(part.text.replace(/^\||[|;.\s]+$/g, ''))).filter(Boolean))];

export const designDocumentPaths = (planSetId) => ({
  requirements: `docs/specs/${planSetId}/requirements.md`,
  design: `docs/specs/${planSetId}/tactical-design.md`,
  ui: `docs/implementation/${planSetId}/ui.md`,
});
const currentTexts = (root, planSetId) => Object.fromEntries(Object.entries(designDocumentPaths(planSetId)).map(([key, path]) => [key, readText(join(root, path))]));

const screenRows = (ui) => new Map(ui.split('\n').filter((line) => line.trim().startsWith('|')).map((line) => line.split('|').slice(1, -1).map((cell) => cell.trim()))
  .filter((cells) => cells.length >= 3 && /\bAS-/.test(cells[1])).map((cells) => [cells[0], cells]));
// Sentences of the design per service: those naming the AS, and the whole of its own table row.
function serviceSentences(design) {
  const own = new Map(design.split('\n').flatMap((line, i) => { const id = /^\s*\|\s*\**(AS-\d+)/.exec(line)?.[1]; return id ? [[i + 1, id]] : []; }));
  const out = new Map();
  for (const { line, text } of segmentsOf(design)) for (const id of new Set([...(text.match(/\bAS-\d+/g) || []), ...(own.has(line) ? [own.get(line)] : [])])) out.set(id, [...(out.get(id) || []), { line, text: flat(text) }]);
  return out;
}

export function designChanges(before, after) {
  const rows = screenRows(after.ui), oldRows = screenRows(before.ui);
  const cited = new Set([...rows.values()].flatMap((cells) => cells.join(' ').match(ID) || []));
  const screensOf = (id) => [...rows].filter(([, cells]) => cells.join(' ').includes(id) && (cells.join(' ').match(ID) || []).includes(id)).map(([name]) => name);
  const entries = [];
  const add = (source, screens, sentence, extra = {}) => entries.push({ source, screens, sentence, ...extra, brief_quote: '', reason: '' });
  for (const [name, cells] of rows) {
    // The last cell names sources only; the ids in it are followed below.
    const known = new Set(sentences((oldRows.get(name) || []).slice(1, 3).join('\n')));
    for (const text of sentences(cells.slice(1, 3).join('\n'))) if (!known.has(text) && flat(text) !== cells[1]) add(`ui.md: ${name}`, [name], text);
  }
  for (const name of oldRows.keys()) if (!rows.has(name)) add(`ui.md: ${name}`, [], 'This screen was removed from ui.md.');
  const items = requirementItems(after.requirements), oldItems = requirementItems(before.requirements);
  for (const id of [...cited].filter((value) => !value.startsWith('AS-')).sort()) {
    const now = sentences(items[id] || ''), was = new Set(sentences(oldItems[id] || ''));
    const added = now.filter((text) => !was.has(text));
    const removed = [...was].filter((text) => !now.includes(text));
    // One entry per rule: the first changed sentences, and a count when more are only in requirements.md.
    let shown = 0;
    for (let size = 0; shown < added.length && (shown === 0 || size + added[shown].length <= SHOWN_CHARS); shown += 1) size += added[shown].length;
    if (added.length) add(id, screensOf(id), `${added.slice(0, shown).join(' ')}${shown < added.length ? ` (${added.length - shown} more changed sentence(s): read ${id} in requirements.md)` : ''}`);
    if (!added.length && removed.length) add(id, screensOf(id), `Removed: ${removed.join(' ')}`);
  }
  // A service row is long and mostly internal: one entry per service names the changed lines instead of copying them.
  const services = serviceSentences(after.design), oldServices = serviceSentences(before.design);
  for (const id of [...cited].filter((value) => value.startsWith('AS-')).sort()) {
    const was = new Set((oldServices.get(id) || []).map((part) => part.text));
    const now = services.get(id) || [];
    const added = now.filter((part) => !was.has(part.text));
    const lines = [...new Set(added.map((part) => part.line))];
    if (lines.length) add(id, screensOf(id), `${added.length} changed sentence(s) in tactical-design.md, line(s) ${lines.join(', ')}`);
    else if ([...was].some((text) => !now.some((part) => part.text === text))) add(id, screensOf(id), 'Sentences about this service were removed from tactical-design.md.');
  }
  const newIds = [...new Set([...Object.keys(items).filter((id) => !(id in oldItems)), ...[...services.keys()].filter((id) => !oldServices.has(id))])].filter((id) => NEW_ID.test(id) && !cited.has(id)).sort();
  return { entries, newIds };
}

function committedAt(root, path, time) {
  const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
  try { const commit = git('log', '-1', `--before=${time}`, '--format=%H', '--', path).trim(); return commit ? git('show', `${commit}:${path}`) : null; } catch { return null; }
}

const finishedDesigns = (root, entry) => [entry, ...[...(entry?.attempts || [])].reverse()].filter((item) => item?.status === 'completed' && item.execution_id).flatMap((attempt) => {
    let paths; try { paths = stageExecutionPaths(root, attempt.execution_id, { create: false }); } catch { return []; }
    const brief = (readJson(paths.files.result)?.artifacts || []).find((item) => item.base === 'session' && item.kind === 'frontend_design_brief');
    return brief ? [{ attempt, paths, brief: join(paths.session, brief.path) }] : [];
  });

// A later attempt that passed this check but ended without a recorded result: its brief and answers are not made again.
function unrecordedDesign(root, entry) {
  for (const attempt of [entry, ...[...(entry?.attempts || [])].reverse()]) {
    if (!attempt?.execution_id) continue;
    if (attempt.status === 'completed') return null;
    let paths; try { paths = stageExecutionPaths(root, attempt.execution_id, { create: false }); } catch { continue; }
    const content = readJson(paths.files.raw)?.result?.artifact_contents?.find((item) => item?.kind === 'frontend_design_brief')?.content;
    const base = readJson(join(paths.directory, BASE));
    if (content && base?.accepted && base.impeccable) return { execution_id: attempt.execution_id, content, entries: readJson(join(paths.directory, LIST))?.entries || [] };
  }
  return null;
}

// The last design whose result passed this check. Designs older than the check: an update made without a change list proves
// nothing, so the newest one written without feedback counts, with the documents committed when it was made.
export function designBaseline({ root, planSetId, entry }) {
  const made = finishedDesigns(root, entry);
  for (const { attempt, paths, brief } of made) {
    const base = readJson(join(paths.directory, BASE));
    if (base?.accepted) return { execution_id: attempt.execution_id, texts: base.texts, brief };
  }
  const old = made.find(({ paths }) => !existsSync(paths.files.feedback)) || made.at(-1);
  if (!old?.attempt.started_at) return null;
  const docs = designDocumentPaths(planSetId);
  const at = (path, time) => committedAt(root, path, time);
  const texts = { requirements: at(docs.requirements, old.attempt.started_at), design: at(docs.design, old.attempt.started_at), ui: at(docs.ui, old.attempt.finished_at || old.attempt.updated_at || old.attempt.started_at) ?? '' };
  return texts.requirements === null || texts.design === null ? null : { execution_id: old.attempt.execution_id, texts, brief: old.brief };
}

// A design the user wants written again stays that way through a cancelled or failed attempt.
function freshPending(root, entry) {
  for (const attempt of [entry, ...[...(entry?.attempts || [])].reverse()]) {
    if (!attempt?.execution_id) continue;
    if (attempt.status === 'completed') return false;
    try { if (readJson(join(stageExecutionPaths(root, attempt.execution_id, { create: false }).directory, BASE))?.fresh) return true; } catch { /* no such execution */ }
  }
  return false;
}

// The earlier brief is not a source. Every statement of ui.md is listed, so writing again cannot lose what a screen must show.
function prepareFreshDesign({ root, directory, texts, entry }) {
  const none = { requirements: '', design: '', ui: '' };
  const { entries } = designChanges(none, { ...none, ui: texts.ui });
  const latest = finishedDesigns(root, entry)[0];
  const path = join(directory, LIST);
  writeJson(join(directory, BASE), { accepted: false, fresh: true, prepared_at: new Date().toISOString(), texts, entries, previous: { execution_id: null, ui: '', brief: null }, latest_brief: null });
  writeJson(path, { changed_since: null, new_ids: [], entries, other_screens: [] });
  writeJson(join(directory, IMPECCABLE_USE), { decisions: screenSlots([...screenRows(texts.ui).keys()]) });
  return `The user asked for a new brief: write it from scratch in the per-screen form of the guide, from requirements.md, tactical-design.md, ui.md and the existing frontend. This overrides any instruction above to update or keep an earlier brief. ${latest ? `Take from the earlier brief (${latest.brief}) only the visual style the user already chose and where that choice was made; do not ask about style again, copy no other text, and never edit that file. ` : ''}Phase 0 applies: use Impeccable before you write. ${join(directory, IMPECCABLE_USE)} holds one slot per screen for layout, emphasis and states: settle those decisions with the playbooks first, screen by screen, then write each section from them, and fill every slot. ${path} lists the ${entries.length} statement(s) of ui.md the brief must cover: after writing, fill each entry with brief_quote = the exact brief text that covers it, or, when nothing of it is visible, reason = why. Keep every value, condition and state a statement names, and do not copy the list into the brief. Submit the whole text as artifact_contents with artifacts empty.`;
}

// At launch: stores what the design is made from and lists the changes. Returns the text for the worker, or null.
export function prepareDesignUpdate({ root, planSetId, executionId, entry, fresh = false }) {
  const { directory } = stageExecutionPaths(root, executionId);
  const texts = currentTexts(root, planSetId);
  if (fresh || freshPending(root, entry)) return prepareFreshDesign({ root, directory, texts, entry });
  const base = designBaseline({ root, planSetId, entry });
  const { entries, newIds } = base ? designChanges(base.texts, texts) : { entries: [], newIds: [] };
  const newest = finishedDesigns(root, entry)[0];
  const previous = base && { execution_id: base.execution_id, ui: base.texts.ui, brief: base.brief };
  writeJson(join(directory, BASE), { accepted: false, prepared_at: new Date().toISOString(), texts, entries: structuredClone(entries), previous, latest_brief: newest?.brief ?? null });
  if (!base) return null;
  const path = join(directory, LIST), draft = join(directory, DRAFT);
  // The worker edits a copy: the brief of a finished execution is a recorded result and must not change.
  const carried = unrecordedDesign(root, entry);
  writeFileSync(draft, carried?.content ?? readText(newest.brief), { mode: 0o600 });
  const key = (item) => `${item.source}\n${item.sentence}`;
  const answers = new Map((carried?.entries || []).map((item) => [key(item), item]));
  for (const item of entries) { const answer = answers.get(key(item)); if (answer) Object.assign(item, { brief_quote: String(answer.brief_quote ?? ''), reason: String(answer.reason ?? '') }); }
  const open = entries.filter((item) => !item.brief_quote && !item.reason).length;
  writeJson(path, { changed_since: base.execution_id, new_ids: newIds, entries, other_screens: [] });
  const screens = [...new Set(entries.flatMap((item) => item.screens))];
  const place = `Change the sentences where they stand and delete those that are no longer true; never add a section about the update.${hasScreenSections(readText(draft)) ? ` Keep one section per screen. Sections of screens no change concerns stay as they are; when the feedback asks for another screen, add {"screen": "<name>", "reason": "<why>"} to other_screens in ${path}.` : ''}`;
  const copy = `Edit only ${draft}, a copy of the latest brief, never a file of another execution; leave the text that no change touches as it is, and submit its whole text as artifact_contents with artifacts empty. ${place} Phase 0 applies to an update too: use Impeccable before you edit and record its decisions in ${join(directory, IMPECCABLE_USE)}, as the guide says.`;
  if (!entries.length && !newIds.length) return `No source of the design changed since ${base.execution_id}; do only what the feedback asks. ${copy}`;
  return `Changes the design must cover: ${path} lists ${entries.length} change(s)${open < entries.length ? `, ${entries.length - open} already answered (recheck only those whose quoted text you change)` : ''} since ${base.execution_id}, the last design that covered all its sources${newest.attempt.execution_id !== base.execution_id ? ` (the later ${newest.attempt.execution_id} did not prove that it did)` : ''}. ${screens.length ? `Screens: ${screens.join(', ')}. ` : ''}This list, not any id list above, decides what to revisit. ${carried ? `The draft and ${entries.length - open} answer(s) come from ${carried.execution_id}, which passed this check but could not be recorded: read the draft once against the list, correct only what is wrong or open, and submit it. ` : 'Read it first. '}${copy} For each ${carried ? 'open ' : ''}entry put into the brief what the user sees or does because of that sentence, then fill the entry: brief_quote = the exact brief text that states it, or, when the sentence changes nothing on screen, reason = why. Keep every value, condition and state the sentence names. Quoting text the previous brief already had also needs a reason. Never copy the list or its answers into the brief.${newIds.length ? ' new_ids have no screen yet: add one to ui.md only where a user needs it.' : ''} Harness checks every entry when you submit.`;
}

// At submission: null when acceptable, otherwise what the same worker must complete.
export function designUpdateRejection({ root, planSetId, executionId, raw }) {
  if (raw?.status !== 'completed' || raw.code !== 'OK') return null;
  const content = (raw.result?.artifact_contents || []).find((item) => item?.kind === 'frontend_design_brief')?.content;
  if (!content) return null;
  const { directory } = stageExecutionPaths(root, executionId);
  // `finish` refuses to replace an artifact file; the worker that wrote it can still make both texts equal.
  const name = raw.result.artifact_contents.find((item) => item?.kind === 'frontend_design_brief').name;
  const file = join(directory, 'artifacts', String(name).replace(/[\\/]/g, '_'));
  if (existsSync(file) && readText(file) !== content) return { path: file, problems: [`${file} differs from the submitted brief`], instruction: `Make ${file} and the submitted content the same text, then submit again.` };
  const stored = readJson(join(directory, BASE));
  if (!stored) return null;
  const path = join(directory, LIST);
  const texts = currentTexts(root, planSetId);
  const problems = [];
  if (stored.previous) {
    const list = existsSync(path) ? readJson(path) : { changed_since: stored.previous.execution_id, new_ids: [], entries: [] };
    if (!Array.isArray(list?.entries)) return { path, problems: ['the file is not valid JSON with an entries list'], instruction: `Repair ${path}: keep the JSON shape and every entry.` };
    // Rows this execution itself changed in ui.md are owed too; the original entries are recomputed, so none can be dropped.
    const now = designChanges({ requirements: '', design: '', ui: stored.previous.ui }, { requirements: '', design: '', ui: texts.ui }).entries;
    const key = (item) => `${item.source}\n${item.sentence}`;
    const have = new Set(list.entries.map(key));
    const added = [...now, ...(stored.entries || [])].filter((item) => !have.has(key(item)) && have.add(key(item)));
    if (added.length) { list.entries.push(...added); writeJson(path, list); }
    // A copy of the answers in the brief would match every quote without describing a screen.
    if (content.includes('brief_quote')) return { path, problems: ['the brief contains the change list itself'], instruction: `Remove the change list and its answers from the brief; they belong only in ${path}. Describe the screens in the brief, then submit again.` };
    const brief = flat(content), before = flat(readText(stored.previous.brief || ''));
    // A row this execution rewrote replaces the sentence listed at launch.
    const live = new Set(now.map(key));
    problems.push(...list.entries.flatMap((item, index) => {
      if (String(item.source).startsWith('ui.md: ') && !live.has(key(item))) return [];
      const quote = flat(item.brief_quote), reason = flat(item.reason), name = `entries[${index}] ${item.source}`;
      if (!quote) return reason ? [] : [`${name}: neither brief_quote nor reason is filled`];
      if (quote.length < MIN_QUOTE || !brief.includes(quote)) return [`${name}: brief_quote is not text of the submitted brief`];
      return !reason && before.includes(quote) ? [`${name}: this text was already in the previous brief; say in reason how it covers the changed sentence, or add what is missing to the brief`] : [];
    }));
  }
  const listed = problems.length;
  // Briefs older than the per-screen layout keep their shape; a new brief and every update of a sectioned one are held to it.
  const latest = stored.latest_brief ? readText(stored.latest_brief) : '';
  const rows = screenRows(texts.ui);
  if (stored.prepared_at && rows.size && (!latest || hasScreenSections(latest))) {
    const list = readJson(path), oldRows = screenRows(stored.previous?.ui ?? '');
    const affected = [...(list?.entries || []).flatMap((item) => item.screens || []),
      ...[...rows].filter(([name, cells]) => JSON.stringify(cells) !== JSON.stringify(oldRows.get(name))).map(([name]) => name),
      ...(Array.isArray(list?.other_screens) ? list.other_screens : []).filter((item) => flat(item?.reason)).map((item) => item.screen)];
    problems.push(...sectionProblems({ brief: content, previous: latest || null, screens: [...rows.keys()], affected }));
  }
  const placed = problems.length;
  // An execution started before this check has no start time and is not asked for proof.
  const old = new Map(briefSections(latest).screens.map((item) => [item.name, item.text]));
  const sections = latest && !old.size ? [] : briefSections(content).screens.filter((item) => old.get(item.name) !== item.text).map((item) => ({ ...item, isNew: !old.has(item.name) }));
  const required = (readJson(path)?.entries || []).map((item) => item.brief_quote);
  if (stored.prepared_at) problems.push(...impeccableProblems({ root, directory, content, previousBrief: latest, since: stored.prepared_at, sections, required }));
  if (problems.length) {
    const steps = [listed ? `Complete ${path} (${listed} open)` : '', placed > listed ? 'put every statement into the one section of its screen' : '', problems.length > placed ? `use Impeccable as Phase 0 of the guide says and record it in ${join(directory, IMPECCABLE_USE)}` : ''].filter(Boolean).join('; ');
    return { path, problems, instruction: `${steps[0].toUpperCase()}${steps.slice(1)}. Fix everything together with the brief in one batch, then submit the whole brief again.` };
  }
  // The specs as they were read at launch, ui.md as this design leaves it: the starting point of the next comparison.
  writeJson(join(directory, BASE), { ...stored, accepted: true, impeccable: Boolean(stored.prepared_at), texts: { ...stored.texts, ui: texts.ui } });
  return null;
}

// True for a design update made before this check existed while changes since the last proven design remain: it is redone once.
export function designUpdateOwed({ root, planSetId, entry }) {
  const [latest] = finishedDesigns(root, entry);
  if (!latest || latest.attempt.execution_id !== entry?.execution_id || existsSync(join(latest.paths.directory, BASE))) return false;
  const base = designBaseline({ root, planSetId, entry });
  return Boolean(base) && base.execution_id !== entry.execution_id && designChanges(base.texts, currentTexts(root, planSetId)).entries.length > 0;
}
