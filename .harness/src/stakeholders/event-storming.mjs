// Event storming over the approved requirements. The roles write down events on their own, one reader puts them on one timeline, the roles
// correct it, one reader per activity adds commands, actors and policies, and the roles read the whole and agree, amend or reject. Then they
// discuss what the requirements leave open. The checks, ids, tables and questions are code, so the
// stage worker carries none of the findings. The state is kept per activity: a changed activity is brought up to date alone.
import { createHash } from 'node:crypto';
import { withoutRuleLinks, isReaderLayout } from '../workflow/requirements-layout.mjs';
import { QUESTION_LINE_LIMIT } from '../workflow/questions.mjs';
import { ROLES, ROLE_IDS, STANCES } from './discussion.mjs';

export const STORM_VERSION = 1;
export const EVENT_STORMING_DOCUMENT = 'event-storming.md';
export const GAP_LIMIT = 3; // open points a role may raise per activity
export const PROBE_LIMIT = 2; // open points a role may raise about changed rules, all activities together
export const REJECTIONS = 3;
export const AMENDS = 2; // how often an activity is put right after the roles read it; what they still object to is shown to the user
export const STORM_METHOD = 3; // a picture made by an earlier method is made again from the start
const READ_BATCH = 2;
const FIND_BATCH = 1; // a reader that writes everything down for one activity leaves a second one out
const RULE = /(?<![\w-])(?:INV|EX|AC)-\d+(?!\d)/g;
const KINDS = ['missing', 'conflict', 'design'];
const list = (value) => (Array.isArray(value) ? value : []);
const filled = (value) => typeof value === 'string' && value.trim() !== '';
const digest = (text) => createHash('sha256').update(text).digest('hex');
const oneLine = (value) => String(value ?? '').replace(/\s+/g, ' ').trim();
const short = (value) => { const text = oneLine(value); return text.length > QUESTION_LINE_LIMIT ? `${text.slice(0, QUESTION_LINE_LIMIT - 1)}…` : text; };
const cell = (value) => oneLine(value).replaceAll('|', '\\|') || '-';
const roleName = (id) => ROLES[id]?.name ?? id;

// [{ id, name, text, digest, rules }] in document order; null when the document has no rule headings to work from.
export function activities(text) {
  if (!isReaderLayout(text)) return null;
  const found = [...withoutRuleLinks(text).matchAll(/^### (BIZ-\d+)[ \t]*([^\n]*)\n[\s\S]*?(?=^#{1,3} |(?![\s\S]))/gm)].map((match) => {
    const body = match[0].trim();
    return { id: match[1], name: match[2].replace(/\s*\([^)]*\)\s*$/, '').trim(), text: body, digest: digest(body), rules: [...body.matchAll(/^#{4,6} ((?:INV|EX|AC)-\d+)/gm)].map((rule) => rule[1]) };
  });
  // The whole document, without the user's words it quotes: a rule outside the activity may hold the answer to an open point.
  return found.some((item) => item.rules.length) ? Object.assign(found, { document: withoutRuleLinks(text).split(/^## 요청 원문/m)[0].trim() }) : null;
}

export const emptyStorm = () => ({ version: STORM_VERSION, found: {}, activities: {}, gaps: [], discussed: {}, notes: [], confirmed_by: null });
// Every line of the rules and exceptions of an activity as { ref: "INV-01.2", rule, title, line }. The completion conditions only check them.
export function ruleLines(part) {
  return part.text.split(/^(?=#{1,6} )/m).flatMap((block) => {
    const head = block.match(/^#{4,6} ((?:INV|EX)-\d+)[ \t]*([^\n]*)/);
    return head ? block.split('\n').slice(1).map((line) => oneLine(line.replace(/^\s*(?:[-*]|\d+\.)\s+/, ''))).filter(Boolean).map((line, at) => ({ ref: `${head[1]}.${at + 1}`, rule: head[1], title: head[2].trim(), line })) : [];
  });
}
// The lines a command or policy keeps; `INV-01` stands for all lines of that rule.
const keptLines = (part, item) => { const refs = new Set(list(item.rules)); return ruleLines(part).filter((line) => refs.has(line.ref) || refs.has(line.rule)); };
const keepers = (own) => [...list(own?.commands), ...list(own?.events), ...list(own?.policies)];
const known = (storm, activity) => (storm.activities[activity.id]?.method === STORM_METHOD ? storm.activities[activity.id] : null);
export const outdatedMethod = (storm) => Object.values(storm?.activities ?? {}).some((entry) => entry.method !== STORM_METHOD);
// A rule named by its id alone says nothing of what it asks for, so a picture counts only when each line has the entry that keeps it.
export const unplacedLines = (part, own) => { const placed = new Set(keepers(own).flatMap((item) => keptLines(part, item).map((line) => line.ref))); return ruleLines(part).filter((line) => !placed.has(line.ref)); };
const current = (storm, activity) => known(storm, activity)?.digest === activity.digest && !unplacedLines(activity, storm.activities[activity.id].storm).length && !storm.notes.some((note) => note.biz === activity.id);
const timed = (storm, part) => storm.timeline?.digests?.[part.id] === part.digest;
const objects = (entry) => Object.values(entry?.positions ?? {}).some((item) => item.stance !== 'agree');
const unread = (storm, parts, role) => parts.filter((part) => known(storm, part) && !storm.activities[part.id].positions?.[role]);
const toAmend = (storm, parts) => parts.filter((part) => objects(known(storm, part)) && (storm.activities[part.id].amended ?? 0) < AMENDS);
// [{ biz, role, problem, should, about }]: what the roles still object to, numbered per activity.
const objections = (storm, id) => ROLE_IDS.flatMap((role) => list(storm.activities[id]?.positions?.[role]?.points).map((point) => ({ role, ...point }))).map((point, at) => ({ id: `P${at + 1}`, ...point }));
const openGaps = (storm) => storm.gaps.filter((gap) => !gap.decision && gap.kind !== 'design');
// Whoever raises a point looks for it, and often misses the rule that answers it. A reader who only compares checks every point first.
const unchecked = (storm) => openGaps(storm).filter((gap) => !gap.nearest); // the evidence of an open verdict marks it as checked
const undiscussed = (storm) => openGaps(storm).filter((gap) => ROLE_IDS.some((role) => !gap.positions?.[role]));

const ruleBlocks = (part) => Object.fromEntries(part.text.split(/^(?=#{4,6} )/m).flatMap((block) => { const id = block.match(/^#{4,6} ((?:INV|EX|AC)-\d+)/)?.[1]; return id ? [[id, block.trim()]] : []; }));
// [{ biz, rule, before, now }]: the rules that differ from the text the roles looked at; `before` or `now` is null for a new or removed one.
// A state from before that text was kept knows only the rules that decisions of the user went into.
export function changedSinceRead(storm, parts) {
  return parts.flatMap((part) => {
    const known = storm.activities[part.id], now = ruleBlocks(part);
    if (!known) return [];
    if (!known.read) {
      if (storm.confirmed_by) return [];
      const taken = new Set(storm.gaps.filter((gap) => gap.written).flatMap((gap) => [...gap.refs, ...list(gap.also).flatMap((item) => item.refs), ...list(gap.decision?.reaches).map((item) => item.ref)]));
      return Object.keys(now).filter((rule) => taken.has(rule)).map((rule) => ({ biz: part.id, rule, before: null, now: now[rule] }));
    }
    return [...new Set([...Object.keys(known.read), ...Object.keys(now)])].filter((rule) => known.read[rule] !== now[rule]).map((rule) => ({ biz: part.id, rule, before: known.read[rule] ?? null, now: now[rule] ?? null }));
  });
}
// The lines a change added to the rules of one activity. Naming the rule's id does not show that its new content went in.
const addedLines = (changed) => changed.filter((item) => item.now && !item.rule.startsWith('AC-')).flatMap(({ rule, before, now }) => { const known = new Set(String(before ?? '').split('\n').map(quoteText)); return now.split('\n').slice(1).filter((line) => /^\s*[-*] /.test(line) && !known.has(quoteText(line))).map((line) => ({ rule, line: oneLine(line) })); });
const changedOf = (storm, part) => changedSinceRead(storm, [part]);
function shownProblems(storm, part, reply) {
  const problems = [], present = storm.activities[part.id].storm;
  const say = (item, kind) => JSON.stringify(kind === 'events' ? [item.event, item.changes] : kind === 'commands' ? [item.command, item.reads] : [item.then]);
  for (const { rule, line } of addedLines(changedOf(storm, part))) {
    const entry = list(reply.shown).find((item) => item?.rule === rule && quoteText(item.line) === quoteText(line));
    if (!entry) { problems.push(`shown misses ${rule} "${line}": name the entry that now says it`); continue; }
    if (filled(entry.why) && !filled(entry.entry)) continue;
    const kind = Object.keys(PREFIX).find((name) => list(reply[name]).some((item) => item?.key === entry.entry));
    if (!kind) { problems.push(`shown ${rule} "${line}": ${entry.entry ?? 'nothing'} is no key of an event, command or policy`); continue; }
    const now = say(list(reply[kind]).find((item) => item.key === entry.entry), kind), before = list(present[kind]).find((item) => item.id === entry.entry);
    if (before && say(before, kind) === now) problems.push(`shown ${rule} "${line}": ${entry.entry} reads as before the change; put the new line into it or add an entry, or give why instead when nobody acts differently after it`);
  }
  return problems;
}
const probeOf = (changed) => digest(JSON.stringify(changed));

// What the state still needs, first things first.
export function stormStep(storm, parts) {
  const owed = parts.filter((part) => !current(storm, part));
  // An activity that was put together once is brought up to date; only a new one is read by every role.
  const fresh = owed.filter((part) => !known(storm, part));
  if (fresh.some((part) => ROLE_IDS.some((role) => storm.found[role]?.[part.id]?.digest !== part.digest))) return 'find';
  if (fresh.some((part) => !timed(storm, part))) return 'timeline';
  if (fresh.length && ROLE_IDS.some((role) => !storm.timeline.corrections[role])) return 'order';
  if (owed.length) return 'merge';
  if (ROLE_IDS.some((role) => unread(storm, parts, role).length)) return 'read';
  if (toAmend(storm, parts).length) return 'amend';
  // Rules that changed after the roles looked can leave something open that nobody has looked for.
  if (changedSinceRead(storm, parts).length) return 'probe';
  if (unchecked(storm).length) return 'check';
  if (undiscussed(storm).length) return 'discuss';
  if (openGaps(storm).length) return 'ask';
  if (storm.gaps.some((gap) => gap.decision?.rule && !gap.written)) return 'return';
  return storm.confirmed_by ? 'done' : 'confirm';
}

const ruleTexts = (parts, ids) => parts.flatMap((part) => part.text.split(/^(?=#{4,6} )/m).filter((block) => ids.some((id) => new RegExp(`^#{4,6} ${id}(?!\\d)`).test(block))).map((block) => block.trim()));

// [{ name, input }]: every job of the step that has no accepted answer yet.
export function stormJobs(storm, parts, step, cards) {
  const guide = '.harness/internal-skills/event-storming/references/roles.md';
  if (step === 'find') {
    return ROLE_IDS.flatMap((role) => {
      const owed = parts.filter((part) => !known(storm, part) && storm.found[role]?.[part.id]?.digest !== part.digest);
      const batches = [];
      for (let at = 0; at < owed.length; at += FIND_BATCH) batches.push(owed.slice(at, at + FIND_BATCH));
      return batches.map((batch) => ({ name: `find-${role}-${batch[0].id}`, covers: batch.map((part) => part.id), input: { guide, task: 'find', job: `find-${role}-${batch[0].id}`, role: cards[role], activities: batch.map(({ id, text }) => ({ id, text })), other_activities: parts.filter((part) => !batch.includes(part)).map((part) => `${part.id} ${part.name}`) } }));
    });
  }
  const placed = list(storm.timeline?.events), told = (part) => (known(storm, part) ? storm.activities[part.id].storm.events.map((item) => ({ biz: part.id, event: item.event })) : placed.filter((item) => item.biz === part.id).map(({ biz, event }) => ({ biz, event })));
  const fresh = parts.filter((part) => !known(storm, part));
  if (step === 'timeline') return [{ name: 'timeline', input: { guide, task: 'timeline', job: 'timeline', activities: fresh.map((part) => ({ id: part.id, text: part.text, found: Object.fromEntries(ROLE_IDS.map((role) => [role, storm.found[role][part.id].items.events])) })), other_events: parts.filter((part) => known(storm, part)).flatMap(told) } }];
  if (step === 'order') return ROLE_IDS.filter((role) => !storm.timeline.corrections[role]).map((role) => ({ name: `order-${role}`, input: { guide, task: 'order', job: `order-${role}`, role: cards[role], timeline: placed, activities: fresh.map(({ id, text }) => ({ id, text })), other_events: parts.filter((part) => known(storm, part)).flatMap(told) } }));
  if (step === 'read') return ROLE_IDS.flatMap((role) => {
    const owed = unread(storm, parts, role), batches = [];
    for (let at = 0; at < owed.length; at += READ_BATCH) batches.push(owed.slice(at, at + READ_BATCH));
    // Each round has a name of its own: an answer is found by it, and one from the round before must not count again.
    const name = (batch) => `read-${role}-${batch[0].id}-${Math.max(...batch.map((part) => storm.activities[part.id].amended ?? 0)) + 1}`;
    return batches.map((batch) => ({ name: name(batch), covers: batch.map((part) => part.id), input: { guide, task: 'read', job: name(batch), role: cards[role], rejections_left: REJECTIONS - (storm.rejected?.[role] ?? 0),
      activities: batch.map((part) => ({ id: part.id, text: part.text, picture: storm.activities[part.id].storm, ...(storm.activities[part.id].before?.[role] ? { your_points: storm.activities[part.id].before[role] } : {}) })), other_events: parts.filter((part) => !batch.includes(part)).flatMap(told) } }));
  });
  if (step === 'merge' || step === 'amend') {
    return (step === 'amend' ? toAmend(storm, parts) : parts.filter((part) => !current(storm, part))).map((part) => {
      const before = known(storm, part);
      const common = { guide, job: step === 'amend' ? `amend-${part.id}-${(before.amended ?? 0) + 1}` : `merge-${part.id}`, activity: { id: part.id, text: part.text }, lines: Object.fromEntries(ruleLines(part).map(({ ref, line }) => [ref, line])), other_events: parts.filter((other) => other !== part).flatMap(told),
        changes: storm.notes.filter((note) => note.biz === part.id).map((note) => note.text), decided: storm.gaps.filter((gap) => gap.decision && [gap.biz, ...list(gap.also).map((item) => item.biz)].includes(part.id)).map((gap) => ({ case: gap.case, decision: gap.decision.text })) };
      if (step === 'amend') return { name: common.job, input: { ...common, task: 'amend', present: before.storm, points: objections(storm, part.id).map(({ id, role, about, problem, should }) => ({ id, by: roleName(role), about, problem, should })) } };
      return { name: common.job, input: before
        ? { ...common, task: 'update', present: before.storm, changed: changedOf(storm, part).map(({ rule, before: was, now }) => ({ rule, before: was, now })), new_lines: addedLines(changedOf(storm, part)) }
        : { ...common, task: 'merge', timeline: placed.filter((item) => item.biz === part.id).map(({ key, event, by, refs }) => ({ key, event, by, refs })), corrections: ROLE_IDS.flatMap((role) => storm.timeline.corrections[role].filter((item) => item.biz === part.id).map(({ about, text }) => ({ by: role, about, text }))), open: Object.fromEntries(ROLE_IDS.map((role) => [role, storm.found[role][part.id].items.open])) } };
    });
  }
  if (step === 'probe') {
    const changed = changedSinceRead(storm, parts), touched = new Set(changed.map((item) => item.biz));
    return ROLE_IDS.filter((role) => storm.probed?.[role] !== probeOf(changed)).map((role) => ({ name: `probe-${role}`, input: { guide, task: 'probe', job: `probe-${role}`, role: cards[role], changed, activities: parts.filter((part) => touched.has(part.id)).map(({ id, text }) => ({ id, text })),
      other_events: parts.filter((part) => !touched.has(part.id)).flatMap((part) => storm.activities[part.id].storm.events.map((item) => `${part.id} ${part.name}: ${item.event} → ${item.changes}`)),
      decided: storm.gaps.filter((gap) => gap.decision).map((gap) => ({ case: gap.case, decision: gap.decision.text })), answered: list(storm.answered).map((gap) => ({ id: gap.id, case: gap.case, answer: gap.text })) } }));
  }
  if (step === 'check') {
    return [{ name: 'check-gaps', input: { guide, task: 'check', job: 'check-gaps', gaps: unchecked(storm).map(({ id, biz, case: situation, problem, kind, options }) => ({ id, biz, case: situation, problem, kind, options: options.map((option) => ({ id: option.id, rule: option.rule })) })), requirements: parts.document } }];
  }
  if (step === 'discuss') {
    const gaps = undiscussed(storm), refs = [...new Set(gaps.flatMap((gap) => [...gap.refs, ...gap.options.flatMap((option) => list(option.against).map((item) => item.rule))]))];
    return ROLE_IDS.map((role) => ({ name: `discuss-${role}`, input: { guide, task: 'discuss', job: `discuss-${role}`, role: cards[role], gaps: gaps.map(({ id, biz, case: situation, problem, options, raised_by }) => ({ id, biz, case: situation, problem, options, raised_by: raised_by.map((by) => (by === role ? 'you' : roleName(by))) })), rules: ruleTexts(parts, refs) } }))
      .filter((job) => gaps.some((gap) => !gap.positions?.[job.name.slice('discuss-'.length)]));
  }
  return [];
}

export function parseStormReply(raw) {
  if (typeof raw !== 'string') return raw;
  try { return JSON.parse(raw.slice(raw.indexOf('{'), raw.lastIndexOf('}') + 1)); } catch { return null; }
}

const refProblems = (at, refs, known) => (!list(refs).length ? [`${at}: refs is empty; name the rule it comes from, or leave it out and raise it as an open point`] : list(refs).filter((ref) => !known.includes(ref)).map((ref) => `${at}: ${ref} is no rule of this activity`));

function readFound(storm, parts, job, reply, covers) {
  const role = ROLE_IDS.find((id) => job.startsWith(`find-${id}-`)), problems = [];
  // This is raw material for the reader who puts the picture together: only what nobody could use is sent back, activity by activity.
  for (const part of parts.filter((item) => covers.includes(item.id) && storm.found[role]?.[item.id]?.digest !== item.digest)) {
    const items = reply.found?.[part.id], own = [];
    if (!items || !Array.isArray(items.events) || !Array.isArray(items.open)) { problems.push(`found.${part.id} needs events and open`); continue; }
    items.events.forEach((item, at) => { if (!filled(item?.event)) own.push(`${part.id} event ${at + 1} needs event`); });
    items.open.forEach((item, at) => { if (!filled(item?.case) || !filled(item?.why)) own.push(`${part.id} open point ${at + 1} needs case and why`); });
    problems.push(...own);
    const known = (item) => ({ ...item, refs: list(item.refs).filter((ref) => part.rules.includes(ref)) });
    if (!own.length) storm.found[role] = { ...storm.found[role], [part.id]: { digest: part.digest, items: { events: items.events.map(known), open: items.open.slice(0, GAP_LIMIT) } } };
  }
  return problems;
}

// The timeline is the order of the list, all activities together: this is where one happening told by two activities becomes one.
function readTimeline(storm, parts, job, reply) {
  const fresh = parts.filter((part) => !known(storm, part)), events = list(reply.events), keys = events.map((item) => item?.key), problems = [];
  if (!events.length || keys.some((key) => !filled(key)) || new Set(keys).size !== keys.length) problems.push('events must be a list with a key of its own for each');
  for (const item of events) {
    const part = fresh.find((other) => other.id === item?.biz);
    if (!part) problems.push(`${item?.key}: biz must be one of ${fresh.map((other) => other.id).join(', ')}`);
    else if (!filled(item.event) || !filled(item.by)) problems.push(`${item.key} needs event and by`);
    else problems.push(...refProblems(item.key, item.refs, part.rules));
  }
  for (const part of fresh) {
    const named = new Set(events.filter((item) => item?.biz === part.id).flatMap((item) => list(item.refs))), unseen = part.rules.filter((rule) => rule.startsWith('EX-') && !named.has(rule));
    if (!named.size) problems.push(`${part.id} has no event`);
    else if (unseen.length) problems.push(`${part.id}: no event names ${unseen.join(', ')}`);
  }
  if (!problems.length) storm.timeline = { digests: Object.fromEntries(fresh.map((part) => [part.id, part.digest])), events: events.map(({ key, biz, event, by, refs }) => ({ key, biz, event: oneLine(event), by: oneLine(by), refs })), corrections: {} };
  return problems;
}

function readOrder(storm, parts, job, reply) {
  const fresh = parts.filter((part) => !known(storm, part)).map((part) => part.id), keys = new Set(storm.timeline.events.map((item) => item.key));
  if (!Array.isArray(reply.corrections)) return ['corrections must be a list, [] when the timeline is right'];
  const problems = reply.corrections.flatMap((item, at) => [...(fresh.includes(item?.biz) && filled(item?.text) ? [] : [`correction ${at + 1} needs text, and biz, one of ${fresh.join(', ')}`]), ...list(item?.about).filter((key) => !keys.has(key)).map((key) => `correction ${at + 1}: ${key} is no key of the timeline`)]);
  if (!problems.length) storm.timeline.corrections[job.slice('order-'.length)] = reply.corrections.map((item) => ({ biz: item.biz, about: list(item.about), text: oneLine(item.text) }));
  return problems;
}

function readRead(storm, parts, job, reply, covers) {
  const role = ROLE_IDS.find((id) => job.startsWith(`read-${id}-`)), given = new Map(list(reply.positions).map((item) => [item?.biz, item])), problems = [], owed = covers.filter((id) => !storm.activities[id].positions?.[role]);
  for (const id of owed) {
    const item = given.get(id);
    if (!['agree', 'amend', 'reject'].includes(item?.stance)) { problems.push(`${id} needs a position: agree, amend or reject`); continue; }
    if (item.stance === 'agree' ? list(item.points).length : !list(item.points).length) problems.push(`${id}: amend and reject need points, agree has none`);
    if (list(item.points).some((point) => !filled(point?.problem) || !filled(point?.should))) problems.push(`${id}: each point needs problem and should`);
  }
  const rejected = (storm.rejected?.[role] ?? 0) + owed.filter((id) => given.get(id)?.stance === 'reject').length;
  if (rejected > REJECTIONS) problems.push(`at most ${REJECTIONS} rejections in all; amend instead`);
  if (problems.length) return problems;
  storm.rejected = { ...storm.rejected, [role]: rejected };
  for (const id of owed) storm.activities[id].positions = { ...storm.activities[id].positions, [role]: { stance: given.get(id).stance, points: list(given.get(id).points).map((point) => ({ about: list(point.about).map(oneLine), problem: oneLine(point.problem), should: oneLine(point.should) })) } };
  return [];
}

// `rules`: the ids an open point may be compared with.
function gapProblems(gaps, rules) {
  const problems = [];
  for (const gap of list(gaps)) {
    const at = `gap "${short(gap?.case).slice(0, 40)}"`;
    if (!filled(gap?.case) || !filled(gap?.problem) || !KINDS.includes(gap?.kind)) { problems.push(`${at} needs case, problem and kind (${KINDS.join(', ')})`); continue; }
    if (list(gap.refs).some((ref) => !rules.includes(ref)) || !list(gap.refs).length) problems.push(`${at}: refs must name the rules it was compared with, of the activities given`);
    if (gap.kind === 'design') continue;
    const options = list(gap.options);
    if (options.length < 2 || options.length > 3) problems.push(`${at} needs two or three options`);
    for (const option of options) {
      if (!/^O\d$/.test(option?.id ?? '') || !['label', 'rule', 'effect', 'example'].every((field) => filled(option?.[field]))) problems.push(`${at}: each option needs id (O1, O2 …), label, rule, effect and example`);
      for (const field of ['effect', 'example']) if (String(option?.[field] ?? '').length > QUESTION_LINE_LIMIT) problems.push(`${at} ${option?.id}: ${field} must be at most ${QUESTION_LINE_LIMIT} characters`);
      if (options.some((other) => other !== option && ['effect', 'example'].some((field) => oneLine(other?.[field]) === oneLine(option?.[field])))) problems.push(`${at}: two options share an effect or an example`);
    }
    if (list(gap.raised_by).some((role) => !ROLE_IDS.includes(role))) problems.push(`${at}: raised_by holds role ids (${ROLE_IDS.join(', ')})`);
  }
  return problems;
}

const PREFIX = { events: 'EV', commands: 'CMD', policies: 'POL' };
function mergeProblems(storm, parts, part, reply) {
  const problems = [], keys = new Map();
  for (const kind of Object.keys(PREFIX)) {
    if (!Array.isArray(reply[kind])) { problems.push(`${kind} is no list`); continue; }
    for (const item of reply[kind]) {
      if (!filled(item?.key)) problems.push(`an entry of ${kind} has no key`);
      else if (keys.has(item.key)) problems.push(`the key ${item.key} is used twice`);
      else keys.set(item.key, kind);
      problems.push(...refProblems(item?.key ?? kind, item?.refs, part.rules));
    }
  }
  const of = (key, kind) => keys.get(key) === kind;
  for (const item of list(reply.events)) {
    if (!filled(item?.event) || !filled(item?.changes)) problems.push(`${item?.key} needs event and changes`);
    if (!list(item?.commands).every((key) => of(key, 'commands')) || !list(item?.commands).length && !filled(item?.cause)) problems.push(`${item?.key}: commands must name the keys of the commands that cause it, or cause the time or outside happening that does`);
  }
  for (const item of list(reply.commands)) if (!filled(item?.command) || !list(item?.actors).every(filled) || !list(item?.actors).length || !Array.isArray(item?.reads)) problems.push(`${item?.key} needs command, actors and reads`);
  for (const item of list(reply.policies)) if (!filled(item?.then) || ![item?.when].flat().every((when) => of(when, 'events') || /^BIZ-\d+: \S/.test(when ?? '')) || ![item?.when].flat().length) problems.push(`${item?.key} needs then, and when: the key or keys of events here or "BIZ-nn: <event>" of another activity`);
  for (const item of list(reply.policies)) if (!list(item?.rules).length) problems.push(`${item?.key} has no rules: a policy is a reaction the requirements decided. Name the lines that say so, or leave the policy out; an event may end a path or simply be followed by the next one`);
  // The grammar of the method: a policy is a decision that gives a new command, and every command and path reaches its outcome.
  for (const item of list(reply.policies)) if (!of(item?.command, 'commands') && !/^BIZ-\d+: \S/.test(item?.command ?? '')) problems.push(`${item?.key} needs command: the key of the command it gives, or "BIZ-nn: <command>" of another activity`);
  for (const item of list(reply.commands)) {
    if (!list(reply.events).some((event) => list(event?.commands).includes(item?.key))) problems.push(`${item?.key} leads to no event`);
  }
  // An entry of another activity is named in its own words, so a hand-over never points at something nobody tells.
  const elsewhere = (kind, text) => parts.some((other) => other !== part && text.startsWith(`${other.id}: `) && (kind === 'events' && list(storm.timeline?.events).some((item) => item.biz === other.id && `${other.id}: ${item.event}` === text) || list(known(storm, other)?.storm?.[kind]).some((item) => `${other.id}: ${item.event ?? item.command}` === text)));
  const flows = list(reply.flows);
  for (const item of list(reply.policies)) for (const when of [item?.when].flat()) if (/^BIZ-\d+: /.test(when ?? '') && !elsewhere('events', oneLine(when))) problems.push(`${item.key}: "${when}" is no event of other_events; copy its words, or let the other activity do it`);
  if (!known(storm, part)) {
    const own = list(storm.timeline?.events).filter((item) => item.biz === part.id).map((item) => item.key), used = new Set([...list(reply.events).flatMap((item) => list(item?.at)), ...list(reply.dropped).filter((item) => filled(item?.why)).map((item) => item.key)]), lost = own.filter((key) => !used.has(key));
    if (lost.length) problems.push(`The timeline has ${lost.join(', ')}: name each in \`at\` of the event that stands for it, or in \`dropped\` with why`);
  }
  const outcomes = new Set([...list(reply.events), ...list(reply.policies)].flatMap((item) => list(item?.refs))), unseen = part.rules.filter((rule) => rule.startsWith('EX-') && !outcomes.has(rule));
  if (unseen.length) problems.push(`No event or policy shows what happens in ${unseen.join(', ')}: each exception ends in an event of its own or in one that names it in refs`);
  if (!flows.length) problems.push('flows is empty');
  for (const flow of flows) {
    if (!filled(flow?.name) || !list(flow?.steps).length) problems.push('each flow needs name and steps');
    for (const key of list(flow?.steps)) if (!keys.has(key) && !elsewhere('events', oneLine(key))) problems.push(`flow ${flow?.name}: ${key} is no key of an event, command or policy, and no "BIZ-nn: <event>" in the words of other_events`);
    if (list(flow?.steps).length && !of(flow.steps.at(-1), 'events') && !of(flow.steps.at(-1), 'policies') && !elsewhere('events', oneLine(flow.steps.at(-1)))) problems.push(`flow ${flow?.name} stops before its outcome: a path ends with an event, or with a policy that hands over to another activity`);
  }
  const shown = flows.flatMap((flow) => list(flow?.steps));
  for (const key of keys.keys()) if (!shown.includes(key)) problems.push(`${key} is in no flow`);
  if (!Array.isArray(reply.gaps) || !Array.isArray(reply.no_event)) problems.push('gaps and no_event must be lists');
  problems.push(...gapProblems(reply.gaps, part.rules));
  const named = new Set([...Object.keys(PREFIX).flatMap((kind) => list(reply[kind]).flatMap((item) => list(item?.refs))), ...list(reply.no_event).flatMap((item) => list(item?.ids))]);
  if (list(reply.no_event).some((item) => !list(item?.ids).length || !filled(item?.why))) problems.push('each no_event entry needs ids and why');
  const silent = part.rules.filter((rule) => !named.has(rule));
  const refs = new Set(ruleLines(part).flatMap((line) => [line.ref, line.rule])), unknown = keepers(reply).flatMap((item) => list(item?.rules).filter((ref) => !refs.has(ref) && !/^AC-\d+/.test(ref))); // a completion condition named here does no harm: it has no lines to keep
  if (unknown.length) problems.push(`rules: ${unknown.join(', ')} is no key of lines`);
  const loose = unplacedLines(part, reply);
  if (loose.length) problems.push(`No entry keeps ${loose.map((line) => `${line.ref} "${line.line}"`).join('; ')}: add each to the \`rules\` of the event, command or policy it decides`);
  if (silent.length) problems.push(`Nothing names ${silent.join(', ')}: add them to the refs of what they decide, or to no_event with the reason`);
  return problems;
}

// Ids stay with their entries over every update; a new entry gets the next free number of the whole document.
function withIds(storm, part, reply) {
  const map = new Map(), kept = {};
  const present = known(storm, part)?.storm;
  storm.last ??= {};
  if (!Object.values(storm.activities).some((entry) => entry.method === STORM_METHOD)) for (const prefix of Object.values(PREFIX)) delete storm.last[prefix];
  for (const [kind, prefix] of Object.entries(PREFIX)) {
    const own = new Set(list(present?.[kind]).map((item) => item.id));
    for (const item of reply[kind]) map.set(item.key, own.has(item.key) ? item.key : `${prefix}-${String(storm.last[prefix] = (storm.last[prefix] ?? 0) + 1).padStart(2, '0')}`);
  }
  const id = (key) => map.get(key) ?? key;
  const refs = (item) => [...new Set(item.refs)];
  kept.events = reply.events.map((item) => ({ id: id(item.key), event: oneLine(item.event), commands: list(item.commands).map(id), ...(filled(item.cause) ? { cause: oneLine(item.cause) } : {}), changes: oneLine(item.changes), rules: [...new Set(list(item.rules))], refs: refs(item) }));
  kept.commands = reply.commands.map((item) => ({ id: id(item.key), command: oneLine(item.command), actors: item.actors.map(oneLine), reads: item.reads.map(oneLine), rules: [...new Set(list(item.rules))], refs: refs(item) }));
  kept.policies = reply.policies.map((item) => ({ id: id(item.key), when: [item.when].flat().map(id), then: oneLine(item.then), command: id(item.command), rules: [...new Set(list(item.rules))], refs: refs(item) }));
  kept.flows = reply.flows.map((flow) => ({ name: oneLine(flow.name), steps: flow.steps.map(id) }));
  kept.no_event = reply.no_event.map((item) => ({ ids: item.ids, why: oneLine(item.why) }));
  return kept;
}

function readMerged(storm, parts, job, reply) {
  const part = parts.find((item) => item.id === job.match(/BIZ-\d+/)[0]);
  const first = !known(storm, part), entry = storm.activities[part.id], amend = !first && current(storm, part) && objects(entry);
  const points = amend ? objections(storm, part.id) : [], answers = new Map(list(reply.answers).map((item) => [item?.point, item]));
  const problems = [...mergeProblems(storm, parts, part, reply), ...(first || amend ? [] : shownProblems(storm, part, reply)), ...points.filter((point) => !filled(answers.get(point.id)?.answer)).map((point) => `answers misses ${point.id}: say what was changed, or which rule speaks against it`)];
  if (problems.length) return problems;
  if (amend) {
    // Whoever agreed stays with it; whoever objected reads the answer and the new picture.
    const objecting = ROLE_IDS.filter((role) => entry.positions[role] && entry.positions[role].stance !== 'agree');
    entry.before = Object.fromEntries(objecting.map((role) => [role, points.filter((point) => point.role === role).map((point) => ({ problem: point.problem, should: point.should, answer: oneLine(answers.get(point.id).answer) }))]));
    for (const role of objecting) delete entry.positions[role];
    entry.storm = withIds(storm, part, reply);
    entry.amended = (entry.amended ?? 0) + 1;
    addGaps(storm, part.id, reply.gaps);
    storm.confirmed_by = null;
    return [];
  }
  const silentLines = first ? [] : list(reply.shown).filter((item) => filled(item?.why) && !filled(item?.entry)).map((item) => ({ rule: item.rule, line: oneLine(item.line), why: oneLine(item.why) }));
  const read = first ? ruleBlocks(part) : storm.activities[part.id].read;
  storm.activities[part.id] = { name: part.name, method: STORM_METHOD, digest: part.digest, storm: withIds(storm, part, reply), ...(read ? { read } : {}), ...(silentLines.length ? { silent_lines: silentLines } : {}) };
  storm.notes = storm.notes.filter((note) => note.biz !== part.id);
  if (first) for (const role of ROLE_IDS) if (storm.found[role]) delete storm.found[role][part.id];
  for (const gap of storm.gaps) if (gap.biz === part.id && gap.decision?.rule && gap.decision.digest !== part.digest) gap.written = true;
  storm.gaps = storm.gaps.filter((gap) => gap.biz !== part.id || gap.decision);
  // An answered point stays as long as the words it stands on are still in the requirements.
  const document = quoteText(parts.document);
  storm.answered = list(storm.answered).filter((gap) => gap.biz !== part.id || !quoteProblems('', list(gap.by), document).length);
  addGaps(storm, part.id, reply.gaps);
  storm.confirmed_by = null;
  return [];
}

function addGaps(storm, biz, gaps) {
  for (const gap of gaps) {
    if (storm.gaps.some((other) => other.biz === biz && oneLine(other.case) === oneLine(gap.case))) continue;
    storm.last ??= {};
    storm.last.Q = (storm.last.Q ?? 0) + 1;
    storm.gaps.push({ id: `Q-${String(storm.last.Q).padStart(2, '0')}`, biz, case: oneLine(gap.case), problem: oneLine(gap.problem), kind: gap.kind, refs: gap.refs, raised_by: list(gap.raised_by), options: gap.kind === 'design' ? [] : gap.options.map(({ id, label, rule, effect, example, keeps }) => ({ id, label: oneLine(label), rule: oneLine(rule), effect: oneLine(effect), example: oneLine(example), keeps: keeps === true })), positions: {}, decision: null });
  }
}

// Every role looks once at the changed rules; with the last answer the present text counts as looked at.
function readProbed(storm, parts, job, reply) {
  const role = job.slice('probe-'.length), changed = changedSinceRead(storm, parts), touched = parts.filter((part) => changed.some((item) => item.biz === part.id));
  if (!Array.isArray(reply.gaps)) return ['gaps must be a list, [] when the changed rules leave nothing open'];
  // An answer given before the change may no longer be true; its quote alone does not show that.
  const outdated = list(reply.outdated), unknown = outdated.filter((id) => !list(storm.answered).some((gap) => gap.id === id));
  const problems = gapProblems(reply.gaps, touched.flatMap((part) => part.rules));
  if (unknown.length) problems.push(`outdated: ${unknown.join(', ')} is no id of answered`);
  if (reply.gaps.length > PROBE_LIMIT) problems.push(`at most ${PROBE_LIMIT} open points; keep those that change what happens most`);
  if (problems.length) return problems;
  for (const gap of reply.gaps) addGaps(storm, touched.find((part) => part.rules.includes(gap.refs[0])).id, [{ ...gap, raised_by: [role] }]);
  storm.outdated = [...list(storm.outdated), ...outdated];
  storm.probed = { ...storm.probed, [role]: probeOf(changed) };
  if (ROLE_IDS.every((id) => storm.probed[id] === probeOf(changed))) {
    for (const part of parts) storm.activities[part.id].read = ruleBlocks(part);
    storm.answered = list(storm.answered).filter((gap) => !storm.outdated.includes(gap.id));
    delete storm.probed; delete storm.outdated;
  }
  return [];
}

// A verdict stands on words of the requirements: a quote that is not there is sent back.
const quoteText = (value) => oneLine(String(value ?? '').replace(/^\s*(?:[-*]|\d+\.)\s+/gm, ' ').replace(/[*`>]/g, ''));
function quoteProblems(at, items, document) {
  if (!list(items).length) return [`${at} names no rule`];
  return list(items).flatMap((item) => (!filled(item?.rule) || !document.includes(oneLine(item.rule)) ? [`${at}: ${item?.rule} is no id of the requirements`] : !filled(item.quote) || !document.includes(quoteText(item.quote)) ? [`${at}: the quote of ${item.rule} is not in the requirements word for word`] : []));
}
const quotes = (items) => list(items).map((item) => ({ rule: oneLine(item.rule), quote: quoteText(item.quote) }));

function readChecked(storm, parts, job, reply) {
  const owed = unchecked(storm), document = quoteText(parts.document), problems = [], given = new Map(list(reply.checked).map((item) => [item?.gap, item]));
  for (const gap of owed) {
    const item = given.get(gap.id);
    if (!item) { problems.push(`no verdict on ${gap.id}`); continue; }
    if (item.verdict === 'answered') {
      problems.push(...quoteProblems(`${gap.id} answered_by`, item.answered_by, document));
      if (!filled(item.answer)) problems.push(`${gap.id}: answer says what then happens`);
    } else if (item.verdict !== 'open') problems.push(`${gap.id}: verdict must be answered or open`);
    else {
      // An open verdict needs its evidence too: a bare "open" let points through that a rule answers.
      problems.push(...quoteProblems(`${gap.id} nearest`, item.nearest ? [item.nearest] : [], document));
      if (list(item.both).length !== 2 || !item.both.every(filled) || oneLine(item.both[0]) === oneLine(item.both[1])) problems.push(`${gap.id}: both names two different results that fit the present rules; when there is only one, the verdict is answered`);
    }
    for (const other of item.verdict === 'open' ? list(item.against) : []) {
      if (!gap.options.some((option) => option.id === other?.option)) problems.push(`${gap.id} against: option must be one of ${gap.options.map((option) => option.id).join(', ')}`);
      else problems.push(...quoteProblems(`${gap.id} against ${other.option}`, other.rules, document));
    }
  }
  if (problems.length) return problems;
  for (const gap of owed) {
    const item = given.get(gap.id);
    for (const option of gap.options) delete option.against;
    if (item.verdict === 'open') gap.nearest = { ...quotes([item.nearest])[0], both: item.both.map(oneLine) };
    if (item.verdict === 'answered') gap.answered = { text: oneLine(item.answer), by: quotes(item.answered_by) };
    for (const other of item.verdict === 'open' ? list(item.against) : []) {
      gap.options.find((option) => option.id === other.option).against = quotes(other.rules);
      gap.positions = {}; // whoever spoke did not know that the option changes a rule
    }
  }
  storm.answered = [...list(storm.answered), ...storm.gaps.filter((gap) => gap.answered).map(({ id, biz, case: situation, answered }) => ({ id, biz, case: situation, ...answered }))];
  storm.gaps = storm.gaps.filter((gap) => !gap.answered);
  return [];
}

function readPositions(storm, parts, job, reply) {
  const role = job.slice('discuss-'.length), owed = undiscussed(storm), problems = [];
  const given = new Map(list(reply.positions).map((item) => [item?.gap, item]));
  for (const gap of owed) {
    const item = given.get(gap.id);
    if (!item) { problems.push(`no position on ${gap.id}`); continue; }
    if (!Object.hasOwn(STANCES, item.stance ?? '')) problems.push(`${gap.id}: stance must be one of ${Object.keys(STANCES).join(', ')}`);
    if (item.stance !== 'none' && !gap.options.some((option) => option.id === item.option)) problems.push(`${gap.id}: option must be one of ${gap.options.map((option) => option.id).join(', ')}`);
    if (!filled(item.reason)) problems.push(`${gap.id}: reason is empty`);
    if (item.stance === 'amend' && !filled(item.amended)) problems.push(`${gap.id}: amended must be the full changed rule`);
    if (item.stance === 'reject' && !filled(item.release)) problems.push(`${gap.id}: release must say when you would accept it`);
  }
  if (list(reply.positions).filter((item) => item?.stance === 'reject').length > REJECTIONS) problems.push(`at most ${REJECTIONS} rejections`);
  if (problems.length) return problems;
  for (const gap of owed) {
    const { stance, option, reason, amended, release } = given.get(gap.id);
    gap.positions[role] = { stance, option: stance === 'none' ? null : option, reason: oneLine(reason), ...(stance === 'amend' ? { amended: oneLine(amended) } : {}), ...(stance === 'reject' ? { release: oneLine(release) } : {}) };
  }
  storm.same = { ...storm.same, [role]: list(reply.same).filter((pair) => list(pair).length === 2 && pair.every((id) => owed.some((gap) => gap.id === id))).map((pair) => [...pair].sort()) };
  return [];
}

// Two roles that call two open points the same one join them: the user answers once and both activities get the rule.
export function joinSameGaps(storm) {
  const counts = new Map();
  for (const pairs of Object.values(storm.same ?? {})) for (const pair of new Set(pairs.map((item) => item.join(' ')))) counts.set(pair, (counts.get(pair) ?? 0) + 1);
  for (const [pair, count] of counts) {
    if (count < 2) continue;
    const [first, second] = pair.split(' ').map((id) => storm.gaps.find((gap) => gap.id === id));
    if (!first || !second || first.decision || second.decision) continue;
    first.also = [...list(first.also), { biz: second.biz, refs: second.refs }, ...list(second.also)];
    storm.gaps = storm.gaps.filter((gap) => gap !== second);
  }
  delete storm.same;
}

// Records one reply; returns the problems, or [] when it was taken.
export function recordStormReply(storm, parts, { name: job, covers = [] }, raw) {
  const reply = parseStormReply(raw);
  if (!reply || reply.job !== job) return [`the message was not one JSON object with "job": "${job}"`];
  const read = job.startsWith('find-') ? readFound : job === 'timeline' ? readTimeline : job.startsWith('order-') ? readOrder : job.startsWith('read-') ? readRead : /^(?:merge|amend)-/.test(job) ? readMerged : job.startsWith('probe-') ? readProbed : job === 'check-gaps' ? readChecked : readPositions;
  try { return read(storm, parts, job, reply, covers); } catch (error) { return [`the message does not have the described form: ${error.message}`]; }
}

// The option every role with an opinion takes, or null when they differ.
export function agreedOption(gap) {
  const spoken = Object.values(gap.positions ?? {}).filter((item) => item.stance !== 'none');
  const chosen = new Set(spoken.map((item) => item.option));
  return spoken.length && chosen.size === 1 && spoken.every((item) => item.stance !== 'reject') ? gap.options.find((option) => option.id === [...chosen][0]) ?? null : null;
}
const leading = (gap) => {
  const count = (option) => Object.values(gap.positions).reduce((sum, item) => sum + (item.option !== option.id ? 0 : item.stance === 'reject' ? -1 : item.stance === 'none' ? 0 : 1), 0);
  return [...gap.options].sort((a, b) => count(b) - count(a))[0];
};
const opinions = (gap) => ROLE_IDS.map((role) => [role, gap.positions?.[role]]).filter(([, item]) => item && item.stance !== 'none');
const opinionLine = ([role, item]) => `${roleName(role)} ${STANCES[item.stance]}: ${item.reason}${item.amended ? ` (고친 안: ${item.amended})` : ''}${item.release ? ` (받아들일 조건: ${item.release})` : ''}`;

const againstLines = (option) => list(option.against).map((item) => `정해진 규칙이 바뀜: ${item.rule} "${item.quote}"`);

// The questions of the stage: what the roles agree on in one, every other open point on its own; the confirmation when nothing is open.
export function stormQuestions(storm, parts, executionId, documentPath) {
  let count = 0;
  const id = () => `${executionId}:${count += 1}`;
  const shared = { evidence: [], excludes: [] };
  const settled = (gaps) => { const texts = ruleTexts(parts, [...new Set(gaps.flatMap((gap) => gap.refs))]).map((block) => short(block.replace(/^#+\s*/, '').replace(/\n\s*[-*]\s*/g, ' · '))); return texts.slice(0, 3); };
  const open = openGaps(storm);
  if (!open.length) {
    const left = Object.keys(storm.activities).flatMap((biz) => objections(storm, biz).map((item) => ({ biz, ...item })));
    const totals = Object.values(storm.activities).reduce((sum, item) => ({ events: sum.events + item.storm.events.length, commands: sum.commands + item.storm.commands.length, policies: sum.policies + item.storm.policies.length }), { events: 0, commands: 0, policies: 0 });
    return [{ question_id: id(), title: `이벤트 스토밍 결과로 다음 순서를 진행할까요? 문서: ${documentPath}`, context: { settled_rules: [`업무 ${Object.keys(storm.activities).length}개: 이벤트 ${totals.events}개, 커맨드 ${totals.commands}개, 정책 ${totals.policies}개`, ...left.slice(0, 3).map((item) => short(`합의 안 됨 (${item.biz}) ${roleName(item.role)}: ${item.problem}`)), ...(left.length > 3 ? [`합의 안 된 점이 ${left.length - 3}개 더 있습니다. 검토 기록에 모두 있습니다.`] : [])], why_now: '도메인 모델을 이 결과로 만들기 때문에 먼저 확인받습니다.' }, options: [
      { id: 'go_on', label: '이 결과로 도메인 모델 진행', consequence: '이벤트, 커맨드, 정책을 확정하고 도메인 모델부터 설계합니다.', effect: '전술 설계의 다음 순서가 시작됩니다.', example: '커맨드마다 그것을 처리할 모델을 정합니다.', ...shared },
      { id: 'change_first', label: '바꿀 업무를 지정하고 결과를 다시 보기', consequence: '지정한 업무만 고친 뒤 결과를 다시 보여줍니다.', effect: '지정한 업무의 이벤트만 바뀝니다.', example: '빠진 이벤트나 이름을 업무와 함께 적습니다.', ...shared },
    ], recommended_option_id: 'go_on', rationale: '요구사항의 모든 규칙이 이벤트, 커맨드, 정책 중 하나에 연결됐습니다.', decision_kind: null }];
  }
  // What changes a rule the user already approved is never part of the common approval.
  const agreed = open.filter((gap) => agreedOption(gap) && !list(agreedOption(gap).against).length), together = agreed.length > 1 && !storm.individually ? agreed : [];
  const questions = [];
  if (together.length) questions.push({ question_id: id(), title: `역할들의 의견이 같은 빈틈 ${together.length}개를 추천대로 정할까요? ${together.map((gap) => gap.id).join(', ')}`, context: { settled_rules: settled(together), why_now: '요구사항에 답이 없어, 정하지 않으면 일어나는 일이 달라집니다.' }, options: [
    { id: 'approve_all', label: '모두 추천대로 정하기', consequence: together.map((gap) => { const option = agreedOption(gap); return `${gap.id} (${gap.biz}) ${gap.case} → ${option.rule}${opinions(gap).filter(([, item]) => item.amended).map(([role, item]) => ` (${roleName(role)}: ${item.amended})`).join('')}`; }).join('\n'), effect: `빈틈 ${together.length}개의 규칙이 요구사항에 들어갑니다.`, example: short(agreedOption(together[0]).example), ...shared },
    { id: 'ask_individually', label: '하나씩 따로 고르기', consequence: '지금 정하지 않고 빈틈마다 선택지를 따로 고릅니다.', effect: '빈틈마다 다른 선택지를 고를 수 있습니다.', example: `${together[0].id}만 다른 안으로 고릅니다.`, ...shared },
  ], recommended_option_id: 'approve_all', rationale: '네 역할 중 의견을 낸 역할이 모두 같은 안을 골랐습니다.', decision_kind: null });
  for (const gap of open.filter((item) => !together.includes(item))) {
    const best = agreedOption(gap) ?? leading(gap);
    questions.push({ question_id: id(), title: `${gap.id} (${gap.biz}) ${gap.case}`, context: { settled_rules: settled([gap]), why_now: short(gap.problem) }, options: gap.options.map((option) => ({ id: option.id, label: option.label, consequence: [option.rule, ...againstLines(option), ...opinions(gap).filter(([, item]) => item.option === option.id).map(opinionLine)].join('\n'), effect: short(option.effect), example: short(option.example), ...shared })), recommended_option_id: best.id, rationale: short(opinions(gap).filter(([, item]) => item.option === best.id && item.stance !== 'reject').map(([role, item]) => `${roleName(role)}: ${item.reason}`).join(' / ') || best.effect), decision_kind: null });
  }
  return questions;
}

// `input`: { decisions: [{ gap, option | rule, source, refs }], confirm: "<answer id>", changes: [{ biz, text }] }
// Returns the named rule ids that the requirements no longer hold: an earlier answer often removed the very rule it names.
export function recordStormAnswers(storm, parts, input) {
  const problems = [], skipped = [];
  for (const item of list(input?.decisions)) {
    // The user wants something else than what the present rules say: the point becomes a decision that the requirements take up.
    const told = list(storm.answered).find((other) => other.id === item?.gap);
    if (told && filled(item?.rule) && filled(item?.source)) {
      storm.gaps.push({ id: told.id, biz: told.biz, case: told.case, problem: told.text, kind: 'missing', refs: [...new Set(told.by.map((by) => by.rule))], raised_by: [], options: [], positions: {}, decision: null });
      storm.answered = storm.answered.filter((other) => other !== told);
    }
    const gap = storm.gaps.find((other) => other.id === item?.gap), option = gap?.options.find((other) => other.id === item?.option);
    if (!gap) { problems.push(`${item?.gap} is no open point`); continue; }
    if (!option && !filled(item?.rule)) { problems.push(`${gap.id}: name an option (${gap.options.map((other) => other.id).join(', ')}) or write the user's own answer as "rule"`); continue; }
    if (!filled(item?.source)) { problems.push(`${gap.id}: source is the question id of the answer`); continue; }
    // A later execution gets the same answers again. Recorded anew, one the requirements already took up would be handed back once more.
    if (gap.decision?.source === item.source && (gap.written || gap.decision.digest !== (parts.find((part) => part.id === gap.biz)?.digest ?? null))) continue;
    // An answer in the user's own words may reach rules of other activities than the point it answers.
    const named = list(item.refs).map((ref) => ({ ref, part: parts.find((part) => part.rules.includes(ref)) })), owners = named.filter((owner) => owner.part);
    skipped.push(...named.filter((owner) => !owner.part).map((owner) => owner.ref));
    gap.decision = { text: filled(item.rule) ? oneLine(item.rule) : option.rule, option: option?.id ?? null, source: item.source, rule: filled(item.rule) || !option?.keeps, ...(owners.length ? { reaches: owners.map(({ ref, part }) => ({ biz: part.id, ref })) } : {}), digest: parts.find((part) => part.id === gap.biz)?.digest ?? null };
  }
  for (const item of list(input?.changes)) {
    if (!parts.some((part) => part.id === item?.biz) || !filled(item?.text)) problems.push('each change needs biz and text');
    else storm.notes.push({ biz: item.biz, text: oneLine(item.text) });
  }
  if (problems.length) throw new Error(problems.join('; '));
  if (input?.individually === true) storm.individually = true;
  if (filled(input?.confirm)) {
    if (openGaps(storm).length || storm.notes.length) throw new Error('Not confirmed: open points or changes are left');
    storm.confirmed_by = input.confirm;
  }
  return [...new Set(skipped)];
}

// The decisions that the requirements still have to take up, as the stage hands them back.
export function requirementsGap(storm) {
  const owed = storm.gaps.filter((gap) => gap.decision?.rule && !gap.written);
  return owed.length ? ['Event storming found points the approved requirements do not settle. The user decided them; write each decision into the rule or exception it belongs to:',
    ...owed.map((gap) => `- ${[...new Set([gap.biz, ...list(gap.also).map((item) => item.biz), ...list(gap.decision.reaches).map((item) => item.biz)])].join(', ')} (${[...new Set([...gap.refs, ...list(gap.also).flatMap((item) => item.refs), ...list(gap.decision.reaches).map((item) => item.ref)])].join(', ')}): ${gap.case} → ${gap.decision.text} [사용자 답변 ${gap.decision.source}]`)].join('\n') : null;
}

function flowLine(storm, flow) {
  const event = new Map(storm.events.map((item) => [item.id, item])), command = new Map(storm.commands.map((item) => [item.id, item])), policy = new Map(storm.policies.map((item) => [item.id, item]));
  return [`**${flow.name}**`, '', ...flow.steps.map((id) => (event.has(id) ? `> → **${id} ${event.get(id).event}**${event.get(id).cause ? ` (${event.get(id).cause})` : ''}  ` : policy.has(id) ? `> *정책 ${id}: ${policy.get(id).then}*  ` : command.has(id) ? `> ${command.get(id).actors.join(', ')}: ${command.get(id).command}  ` : `> → **${id}**  `)), ''];
}
const table = (header, rows) => (rows.length ? [`| ${header.join(' | ')} |`, `|${header.map(() => '---').join('|')}|`, ...rows.map((row) => `| ${row.map(cell).join(' | ')} |`), ''] : ['없음', '']);

// What a command or policy has to keep, in the words of the requirements: code copies the lines, so none is lost in a summary.
function keptRules(part, item) {
  const lines = keptLines(part, item), rules = [...new Set(lines.map((line) => line.rule))];
  return rules.length ? [`#### ${item.id} ${item.event ?? item.then ?? item.command}`, '', ...rules.flatMap((rule) => { const own = lines.filter((line) => line.rule === rule); return [`- **${rule} ${own[0].title}**`, ...own.map((line) => `  - ${line.line}`)]; }), ''] : [];
}

// The result as the later stages and the user read it: events, commands and policies, nothing about how they were found.
export function stormDocument(storm, parts) {
  const out = ['# 이벤트 스토밍', '', '승인된 요구사항에서 일어나는 이벤트와 그 원인을 찾은 결과다. 규칙의 원문은 `requirements.md`에 있다.', ''];
  for (const part of parts) {
    const entry = storm.activities[part.id];
    if (!entry) continue;
    const { storm: own } = entry, event = new Map(own.events.map((item) => [item.id, item.event]));
    out.push(`## ${part.id} ${part.name}`, '', ...own.flows.flatMap((flow) => flowLine(own, flow)),
      '### 이벤트', '', ...table(['ID', '이벤트', '일으킨 것', '뒤에 달라지는 것', '근거'], own.events.map((item) => [item.id, item.event, [...item.commands, ...(item.cause ? [item.cause] : [])].join(', '), item.changes, item.refs.join(', ')])),
      '### 커맨드', '', ...table(['ID', '커맨드', '액터', '결정에 필요한 정보', '근거'], own.commands.map((item) => [item.id, item.command, item.actors.join(', '), item.reads.join(' / '), item.refs.join(', ')])),
      '### 정책', '', ...table(['ID', '이 이벤트가 일어날 때마다', '하는 일', '내리는 커맨드', '근거'], own.policies.map((item) => [item.id, [item.when].flat().map((when) => (event.has(when) ? `${when} ${event.get(when)}` : when)).join(' / '), item.then, item.command, item.refs.join(', ')])),
      '### 지킬 규칙', '', ...keepers(own).flatMap((item) => keptRules(part, item)));
  }
  return `${out.join('\n').trimEnd()}\n`;
}

// How the result was reached: what is still open, what was taken as answered, what no event shows. It stays in the runtime folder, for the
// questions to the user and the next step, and is no part of the document.
export function stormReview(storm) {
  const out = ['# 이벤트 스토밍 검토 기록', ''];
  const open = openGaps(storm);
  if (open.length) {
    out.push('## 정해야 할 빈틈', '');
    for (const gap of open) {
      const agreed = agreedOption(gap);
      out.push(`### ${gap.id} ${gap.case} (${[gap.biz, ...list(gap.also).map((item) => item.biz)].join(', ')})`, '', `- 문제: ${gap.problem}`, ...(gap.nearest ? [`- 가장 가까운 규칙: ${gap.nearest.rule} "${gap.nearest.quote}" — 지금 규칙으로는 둘 다 가능: ${gap.nearest.both.join(' / ')}`] : []), `- ${opinions(gap).length ? agreed ? `의견 일치: ${agreed.rule}` : '의견이 갈림' : '토의 전'}`, ...gap.options.flatMap((option) => [`- ${option.id} ${option.label}: ${option.rule}`, ...againstLines(option).map((line) => `  - ${line}`)]), ...opinions(gap).map((item) => `  - ${opinionLine(item)} [${item[1].option}]`), '');
    }
  }
  const left = Object.keys(storm.activities).flatMap((biz) => objections(storm, biz).map((item) => `- ${biz} ${roleName(item.role)} (${item.about.join(', ')}): ${item.problem} → ${item.should}`));
  if (left.length) out.push('## 역할들이 합의하지 못한 점', '', ...left, '');
  if (list(storm.answered).length) out.push('## 요구사항에 이미 답이 있어 묻지 않는 점', '', '지금 규칙대로 하면 화살표 뒤처럼 된다. 다르게 하고 싶은 것은 번호로 말하면 바꾼다.', '', ...storm.answered.map((gap) => `- ${gap.id} (${gap.biz}) ${gap.case} → ${gap.text} (${gap.by.map((item) => `${item.rule} "${item.quote}"`).join(', ')})`), '');
  const silent = Object.entries(storm.activities).flatMap(([id, entry]) => entry.storm.no_event.map((item) => `- ${id} ${item.ids.join(', ')}: ${item.why}`));
  if (silent.length) out.push('## 이벤트가 없는 규칙', '', ...silent, '');
  const lines = Object.entries(storm.activities).flatMap(([id, entry]) => list(entry.silent_lines).map((item) => `- ${id} ${item.rule} "${item.line}": ${item.why}`));
  if (lines.length) out.push('## 바뀌었지만 표에 넣지 않은 내용', '', ...lines, '');
  const later = storm.gaps.filter((gap) => gap.kind === 'design');
  if (later.length) out.push('## 뒤 설계에서 정할 것', '', ...later.map((gap) => `- ${gap.biz} (${gap.refs.join(', ')}): ${gap.case} — ${gap.problem}`), '');
  return `${out.join('\n').trimEnd()}\n`;
}
export const designPoints = (storm) => list(storm?.gaps).filter((gap) => gap.kind === 'design').map((gap) => `${gap.biz} (${gap.refs.join(', ')}): ${gap.case} — ${gap.problem}`);
