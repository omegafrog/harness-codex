// Event storming over the approved requirements, one flow at a time. A reader splits each activity into flows with a start and an end, as the
// stakeholders decided them; four roles write down events on their own; one reader per activity puts them on the timeline and marks what the
// requirements leave open. The user decides that first. Then one reader per flow adds commands, actors and policies, the roles read the whole
// once, and each flow is put right once. The checks, the document and the questions are code, so the stage worker carries none of the findings.
import { createHash } from 'node:crypto';
import { withoutRuleLinks, isReaderLayout } from '../workflow/requirements-layout.mjs';
import { QUESTION_LINE_LIMIT } from '../workflow/questions.mjs';
import { ROLES, ROLE_IDS, STANCES } from './discussion.mjs';

export const STORM_VERSION = 1;
export const EVENT_STORMING_DOCUMENT = 'event-storming.md';
export const GAP_LIMIT = 3; // open points a role may raise per activity
export const PROBE_LIMIT = 2; // open points a role may raise about changed rules, all activities together
export const REJECTIONS = 3;
export const STORM_METHOD = 4; // a picture made by an earlier method is made again from the start
const END = '끝';
// What a path that ends before its last step means for whoever ran it: nothing after it happens there either, or it goes on.
export const STOP = '중단', BACK = '돌아감', ENDS = [END, STOP, BACK];
const KINDS = ['missing', 'conflict', 'design'];
const list = (value) => (Array.isArray(value) ? value : []);
const filled = (value) => typeof value === 'string' && value.trim() !== '';
const digest = (text) => createHash('sha256').update(text).digest('hex');
const oneLine = (value) => String(value ?? '').replace(/\s+/g, ' ').trim();
const short = (value) => { const text = oneLine(value); return text.length > QUESTION_LINE_LIMIT ? `${text.slice(0, QUESTION_LINE_LIMIT - 1)}…` : text; };
const roleName = (id) => ROLES[id]?.name ?? id;

// [{ id, name, text, digest, rules }] in document order; null when the document has no rule headings to work from.
// `analysis` is what the stakeholders decided: it tells how the business runs, in which order; the requirements tell the rules.
export function activities(text, analysis = '') {
  if (!isReaderLayout(text)) return null;
  const found = [...withoutRuleLinks(text).matchAll(/^### (BIZ-\d+)[ \t]*([^\n]*)\n[\s\S]*?(?=^#{1,3} |(?![\s\S]))/gm)].map((match) => {
    const body = match[0].trim();
    return { id: match[1], name: match[2].replace(/\s*\([^)]*\)\s*$/, '').trim(), text: body, digest: digest(body), rules: [...body.matchAll(/^#{4,6} ((?:INV|EX|AC)-\d+)/gm)].map((rule) => rule[1]) };
  });
  const decisions = [...String(analysis ?? '').matchAll(/^### (ISS-\d+)[ \t]*([^\n]*)\n+\*\*결정\*\*: ([^\n]*)(?:\n+- 물은 것: ([^\n]*))?/gm)].map((match) => ({ id: match[1], title: match[2].trim(), decision: match[3].trim(), ...(match[4] ? { asked: match[4].trim() } : {}) }));
  // What the user wants, in their sense: a rule written down shorter than they said it does not make a point open again.
  const wanted = [...String(analysis ?? '').matchAll(/^\| *(INT-\d+|\d+) *\| *([^|\n]*?) *\| *([^|\n]*?) *\|(?: *([^|\n]*?) *\|)? *[^|\n]*\|[ \t]*$/gm)].filter((row) => row[1].startsWith('INT-') || row[3] === '바꾼다').map((row) => (row[1].startsWith('INT-') ? `- ${row[1]} ${row[2]}: ${row[3]}` : `- ${row[2]}: ${row[4]}`));
  // The whole document, without the user's words it quotes: a rule outside the activity may hold the answer to an open point.
  const document = [withoutRuleLinks(text).split(/^## 요청 원문/m)[0].trim(), ...(decisions.length ? ['## Decided in the discussion of the stakeholders', ...decisions.map((item) => `### ${item.id} ${item.title}\n${item.asked ? `${item.asked}\n` : ''}${item.decision}`)] : []), ...(wanted.length ? ['## What the user wants', wanted.join('\n')] : [])].join('\n\n');
  return found.some((item) => item.rules.length) ? Object.assign(found, { document, decisions }) : null;
}

export const emptyStorm = () => ({ version: STORM_VERSION, work: {}, activities: {}, gaps: [], notes: [], confirmed_by: null });
// Every line of the rules and exceptions of an activity as { ref: "INV-01.2", rule, title, line }. The completion conditions only check them.
export function ruleLines(part) {
  return part.text.split(/^(?=#{1,6} )/m).flatMap((block) => {
    const head = block.match(/^#{4,6} ((?:INV|EX)-\d+)[ \t]*([^\n]*)/);
    return head ? block.split('\n').slice(1).map((line) => oneLine(line.replace(/^\s*(?:[-*]|\d+\.)\s+/, ''))).filter(Boolean).map((line, at) => ({ ref: `${head[1]}.${at + 1}`, rule: head[1], title: head[2].trim(), line })) : [];
  });
}
const ruled = (part) => part.rules.filter((rule) => !rule.startsWith('AC-'));
const known = (storm, activity) => (storm.activities[activity.id]?.method === STORM_METHOD ? storm.activities[activity.id] : null);
export const outdatedMethod = (storm) => Object.values(storm?.activities ?? {}).some((entry) => entry.method !== STORM_METHOD);
const same = (a, b) => a.rule === b.rule && a.line === b.line;
const stepsOf = (flow) => flow.paths.flatMap((path) => path.steps);
// A line stands at the event it decides, or at the command or policy itself.
const linesIn = (step) => [...list(step.rules), ...list(step.events).flatMap((item) => list(item.rules))];
const eventsOf = (flows) => flows.flatMap(stepsOf).flatMap((step) => list(step.events).map((item) => item.event));
// The lines of `part` that neither a step nor the list of lines without a step holds.
export const unplacedLines = (part, flows) => { const placed = flows.flatMap((flow) => [...stepsOf(flow).flatMap(linesIn), ...flow.left_out]); return ruleLines(part).filter((line) => !placed.some((item) => same(item, line))); };
const current = (storm, part) => known(storm, part)?.digest === part.digest && !storm.notes.some((note) => note.biz === part.id);
const work = (storm, part) => storm.work?.[part.id] ?? null;
const flowless = (storm, part) => ruled(part).filter((rule) => !list(work(storm, part)?.flows).some((flow) => flow.rules.includes(rule)));
const untimed = (storm, part) => list(work(storm, part)?.flows).filter((flow) => !work(storm, part).events[flow.name] && !work(storm, part).built[flow.name]);
const unbuilt = (storm, part) => list(work(storm, part)?.flows).filter((flow) => !work(storm, part).built[flow.name]);
const unread = (storm, parts, role) => parts.filter((part) => known(storm, part) && !storm.activities[part.id].positions?.[role]);
export const openGaps = (storm) => storm.gaps.filter((gap) => !gap.decision && gap.kind !== 'design');
// Whoever raises a point looks for it, and often misses the rule that answers it. A reader who only compares checks every point first.
const unchecked = (storm) => openGaps(storm).filter((gap) => !gap.nearest); // the evidence of an open verdict marks it as checked
const undiscussed = (storm) => openGaps(storm).filter((gap) => ROLE_IDS.some((role) => !gap.positions?.[role]));
const unwritten = (storm) => storm.gaps.filter((gap) => gap.decision?.rule && !gap.written);
// A hotspot whose point is settled: the path can now go on, so it has to.
const settledSpots = (storm, flow) => stepsOf(flow).filter((step) => step.hotspot && !storm.gaps.some((gap) => gap.case === step.hotspot && (!gap.decision || !gap.written && gap.decision.rule)));
// [{ id, by, where, problem, should }]: what a flow still has to be put right for. The roles read once, so each point is dealt with once.
function pointsOf(storm, biz, flow) {
  const entry = storm.activities[biz], told = (step) => { const gap = list(storm.answered).find((item) => item.case === step.hotspot) ?? storm.gaps.find((item) => item.case === step.hotspot); return gap?.text ?? gap?.decision?.text ?? '요구사항대로 한다'; };
  return [...(flow.amended ? [] : ROLE_IDS.flatMap((role) => list(entry.positions?.[role]?.points).filter((point) => point.flow === flow.name).map((point) => ({ by: roleName(role), where: point.where, problem: point.problem, should: point.should })))),
    ...settledSpots(storm, flow).map((step) => ({ by: '정해진 점', where: step.hotspot, problem: '핫스팟의 답이 정해졌다', should: told(step) }))].map((point, at) => ({ id: `P${at + 1}`, ...point }));
}
const toAmend = (storm, parts) => parts.flatMap((part) => (known(storm, part) ? storm.activities[part.id].flows.map((flow, at) => ({ part, flow, at, points: pointsOf(storm, part.id, flow) })) : [])).filter((item) => item.points.length);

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
const changedOf = (storm, part) => changedSinceRead(storm, [part]);
const probeOf = (changed) => digest(JSON.stringify(changed));

// A decision counts as taken up once the requirements of its activity changed; an answered point stays as long as the words it stands on do.
function settle(storm, parts) {
  for (const gap of storm.gaps) { const part = parts.find((item) => item.id === gap.biz); if (gap.decision?.rule && !gap.written && part && gap.decision.digest && gap.decision.digest !== part.digest) gap.written = true; }
  const document = quoteText(parts.document);
  if (list(storm.answered).length) storm.answered = storm.answered.filter((gap) => !quoteProblems('', list(gap.by), document).length);
}

const joins = (storm, parts) => parts.some((part) => known(storm, part));
const TOGETHER = 2; // new activities the roles can look at in one go with the changed ones
const unseen = (storm, parts) => parts.filter((part) => ROLE_IDS.some((role) => unread(storm, parts, role).includes(part)));
const readTogether = (storm, parts) => { const count = unseen(storm, parts).length; return count <= TOGETHER && (changedSinceRead(storm, parts).length > 0 || count > 0 && count < parts.length); };
// [{ part, flows }]: every flow of a new activity, and of the others those that were told anew or show a line that changed.
function shownTogether(storm, parts) {
  const changed = changedSinceRead(storm, parts), fresh = readTogether(storm, parts) ? unseen(storm, parts) : [];
  const lines = (text) => new Set(String(text ?? '').split('\n').map((line) => oneLine(line.replace(/^\s*(?:[-*]|\d+\.)\s+/, ''))));
  const shows = (part, flow) => changed.some((item) => { if (item.biz !== part.id) return false; const before = lines(item.before); return stepsOf(flow).flatMap(linesIn).some((line) => line.rule === item.rule && !before.has(oneLine(line.line))); });
  return parts.filter((part) => fresh.includes(part) || changed.some((item) => item.biz === part.id) || storm.activities[part.id].flows.some((flow) => flow.retold)).map((part) => ({ part, flows: storm.activities[part.id].flows.filter((flow) => fresh.includes(part) || flow.retold || shows(part, flow)) }));
}

// [{ part, flows }]: the flows written since somebody last looked, and those something was asked of.
const retoldFlows = (storm, parts) => parts.filter((part) => known(storm, part)).map((part) => ({ part, flows: storm.activities[part.id].flows.filter((flow) => flow.retold || list(storm.asked).some((item) => item.biz === part.id && item.text.includes(flow.name))) })).filter((item) => item.flows.length);

// The decisions no flow speaks of yet.
const untold = (storm, parts) => parts.decisions.filter((item) => !parts.some((part) => known(storm, part) && storm.activities[part.id].flows.some((flow) => list(flow.decisions).includes(item.id))));

// What the state still needs, first things first. What the requirements leave open is asked before commands and policies are built on it.
export function stormStep(storm, parts) {
  settle(storm, parts);
  const fresh = parts.filter((part) => !known(storm, part));
  if (fresh.some((part) => flowless(storm, part).length || !work(storm, part))) return 'split';
  // An activity that joins a finished result is small: one writer puts it on the timeline, and the roles look at the picture of it.
  if (!joins(storm, parts) && fresh.some((part) => untimed(storm, part).length && ROLE_IDS.some((role) => !work(storm, part).found[role]))) return 'find';
  if (fresh.some((part) => untimed(storm, part).length)) return 'timeline';
  if (parts.some((part) => known(storm, part) && !current(storm, part))) return 'update';
  if (unchecked(storm).length) return 'check';
  if (undiscussed(storm).length) return 'discuss';
  if (openGaps(storm).length) return 'ask';
  if (unwritten(storm).length) return 'return';
  if (fresh.length) return 'build';
  // What changed and what is new are looked at together, as pictures: each role once, and before anything is put right.
  if (readTogether(storm, parts)) return 'probe';
  if (ROLE_IDS.some((role) => unread(storm, parts, role).length)) return 'read';
  if (toAmend(storm, parts).length) return 'amend';
  // Rules that changed after the roles looked can leave something open that nobody has looked for.
  if (changedSinceRead(storm, parts).length) return 'probe';
  if (list(storm.asked).length && retoldFlows(storm, parts).length) return 'recheck';
  return storm.confirmed_by ? 'done' : 'confirm';
}

const ruleTexts = (parts, ids) => parts.flatMap((part) => part.text.split(/^(?=#{4,6} )/m).filter((block) => ids.some((id) => new RegExp(`^#{4,6} ${id}(?!\\d)`).test(block))).map((block) => block.trim()));
// Rules of other activities that something in these flows sets off: nobody who reads one activity sees them.
const meets = (parts, flows) => { const ids = [...new Set(flows.flatMap((flow) => list(flow.meets)))]; return ruleTexts(parts.map((part) => ({ text: keyed(part) })), ids); };
// The rule lines a flow may name: those of its activity, and those of other activities it meets.
const nameable = (parts, part, flow) => [...ruleLines(part), ...parts.filter((other) => other !== part).flatMap((other) => ruleLines(other).filter((line) => list(flow.meets).includes(line.rule)))];
const outline = ({ name, starts, ends }) => ({ name, starts, ends });
// Whoever puts a flow right sees what the flows it runs do already.
const runs = (flow, name) => list(flow.paths).some((path) => path.steps.some((step) => step.run === name));
const flowsOf = (storm, part) => known(storm, part)?.flows ?? list(work(storm, part)?.flows);
const elsewhere = (storm, parts, part) => parts.filter((other) => other !== part).flatMap((other) => (flowsOf(storm, other).length ? flowsOf(storm, other).map((flow) => `${other.id}: ${flow.name}`) : [`${other.id}: ${other.name}`]));
// `flow`: only what rests on its rules, or on no flow's rules. Told to every flow of an activity, each would build the same decision once more.
const forFlow = (storm, part, flow) => { const touches = (other, gap) => [...list(gap.refs), ...list(gap.also).flatMap((item) => list(item.refs)), ...list(gap.decision.reaches).map((item) => item.ref)].some((ref) => other.rules.includes(ref)); return (gap) => !flow || touches(flow, gap) || !flowsOf(storm, part).some((other) => touches(other, gap)); };
const decided = (storm, part, flow = null) => storm.gaps.filter((gap) => gap.decision && [gap.biz, ...list(gap.also).map((item) => item.biz), ...list(gap.decision.reaches).map((item) => item.biz)].includes(part.id)).filter(forFlow(storm, part, flow)).map((gap) => ({ case: gap.case, decision: gap.decision.text }));
// The text with the key of every rule line in front of it, so that a reader who names lines gets them once.
const keyed = (part) => { let rule = null, at = 0; return part.text.split('\n').map((line) => { const head = line.match(/^(#{1,6}) (?:((?:INV|EX)-\d+)(?!\d))?/); if (head) { rule = head[2] ?? null; at = 0; return line; } if (!rule || !line.trim()) return line; return line.replace(/^(\s*(?:[-*]|\d+\.)\s+)?/, (mark) => `${mark}[${rule}.${at += 1}] `); }).join('\n'); };
// What a reader of one flow needs of the activity: what it is for and who takes part, and the rules of this flow only.
const ownText = (part, rules) => keyed(part).split(/^(?=#{4,6} )/m).filter((block, at) => { const id = block.match(/^#{4,6} ((?:INV|EX|AC)-\d+)(?!\d)/)?.[1]; return !at || (id ? rules.includes(id) : /^#### (?:주체|흐름)/.test(block)); }).join('').trim();
// What each role looks at that the others miss.
const LOOK = { 'LENS-DOMAIN': 'what the people using the service ask for, and what makes them act differently', 'LENS-TECH': 'failure, interruption, repetition, and two things at once', 'LENS-SECURITY': 'who may do and see what, and what is kept', 'LENS-FINANCE': 'what uses money or capacity, and what repeats it' };
// Rules stand in the state in their words, and go to a reader by the key they have now.
const shownFlow = (part, flow) => { const refs = (items) => [...new Set(list(items).flatMap((item) => (item.rule && !part.rules.includes(item.rule) ? [item.rule] : ruleLines(part).filter((line) => same(line, item)).map((line) => line.ref))))]; return { ...outline(flow), paths: flow.paths.map((path) => ({ ...path, steps: path.steps.map((step) => ({ ...step, ...(step.rules ? { rules: refs(step.rules) } : {}), ...(step.events ? { events: step.events.map((item) => ({ ...item, ...(item.rules ? { rules: refs(item.rules) } : {}) })) } : {}) })) })), left_out: flow.left_out.flatMap((item) => refs([item]).map((line) => ({ line, why: item.why }))) }; };

// The same flow for someone who only reads it: every word of it, without the marks of a form to fill in.
const walkText = (part, flow) => { const { name, starts, ends, paths, left_out } = shownFlow(part, flow), about = (step) => `${list(step.information).length ? ` {${step.information.join('; ')}}` : ''}${list(step.rules).length ? ` [${step.rules.join(', ')}]` : ''}`;
  const told = (step) => (step.run ? `run: ${step.run}` : step.hotspot ? `hotspot: ${step.hotspot}` : step.policy ? `policy: ${step.policy}` : `${step.actor}: ${step.command}`);
  return [`## ${name}`, `${starts} ~ ${ends}`, ...paths.flatMap((path) => [`# ${path.name}${path.each ? ` (each: ${path.each})` : ''}${path.opens ? ` (begins: ${path.opens})` : ''}`, ...path.steps.flatMap((step, at) => [`${at + 1}. ${told(step)}${about(step)}`, ...list(step.events).map((item) => `- ${item.event}${item.when ? ` (${item.when})` : ''}${list(item.rules).length ? ` [${item.rules.join(', ')}]` : ''}${item.next ? ` → ${item.next}` : ''}`)])]), ...[...new Set(left_out.map((item) => item.why))].map((why) => `left out: ${left_out.filter((item) => item.why === why).map((item) => item.line).join(', ')}: ${why}`)].join('\n'); };

// The sections of the guide a reader needs besides the one of its own task.
const FORMS = { split: ['words'], find: ['words', 'gaps'], check: ['gaps'], timeline: ['words', 'gaps'], build: ['words', 'gaps'], read: ['words'], amend: ['words', 'build', 'edits', 'gaps'], update: ['words', 'build', 'edits', 'gaps'], probe: ['words', 'read', 'gaps'], recheck: ['words', 'read', 'build', 'edits'] };
// [{ name, input }]: every job of the step that has no accepted answer yet. What other calls get too stands before `job` and
// goes out as a message of its own; one role goes through all activities before the next, so that a call that has ended can be reused.
export const stormJobs = (storm, parts, step, cards) => jobsOf(storm, parts, step, cards).map(({ name, input: { guide, task, ...input } }) => ({ name, input: { guide, task, sections: [task, ...list(FORMS[task])], ...input } }));
function jobsOf(storm, parts, step, cards) {
  const guide = '.harness/internal-skills/event-storming/references/roles.md';
  const fresh = parts.filter((part) => !known(storm, part));
  const said = (flows) => parts.decisions.filter((item) => flows.some((flow) => list(flow.decisions).includes(item.id)));
  const others = fresh.length < parts.length ? parts.filter((part) => !fresh.includes(part)).map((part) => ({ id: part.id, name: part.name, rules: ruled(part).map((rule) => `${rule} ${part.text.match(new RegExp(`^#{4,6} ${rule}(?!\\d)[ \\t]*([^\\n]*)`, 'm'))?.[1].trim()}`) })) : [];
  const notes = (part) => storm.notes.filter((note) => note.biz === part.id).map((note) => note.text);
  if (step === 'split') {
    const owed = fresh.filter((part) => !work(storm, part) || flowless(storm, part).length);
    return [{ name: 'split', input: { guide, task: 'split', job: 'split', decisions: untold(storm, parts), activities: owed.map((part) => ({ id: part.id, text: part.text, ...(work(storm, part) ? { present: work(storm, part).flows, without_flow: flowless(storm, part) } : {}) })), ...(others.length ? { other_activities: others, other_flows: parts.filter((part) => known(storm, part)).flatMap((part) => storm.activities[part.id].flows.map((flow) => `${part.id}: ${flow.name} (${flow.starts} ~ ${flow.ends})`)) } : {}) } }];
  }
  if (step === 'find') return ROLE_IDS.flatMap((role) => fresh.filter((part) => untimed(storm, part).length && !work(storm, part).found[role]).map((part) => ({ name: `find-${role}-${part.id}`, input: { guide, task: 'find', activity: { id: part.id, text: part.text }, flows: untimed(storm, part).map(outline), decisions: said(untimed(storm, part)), other_flows: elsewhere(storm, parts, part), job: `find-${role}-${part.id}`, role: cards[role], look: LOOK[role] } })));
  if (step === 'timeline') return fresh.filter((part) => untimed(storm, part).length).map((part) => ({ name: `timeline-${part.id}`, input: { guide, task: 'timeline', job: `timeline-${part.id}`, activity: { id: part.id, text: part.text }, flows: untimed(storm, part).map(outline), decisions: said(untimed(storm, part)), ...(Object.keys(work(storm, part).found).length ? { found: work(storm, part).found } : {}), decided: decided(storm, part), changes: notes(part), ...(list(work(storm, part).into).length ? { told_elsewhere: work(storm, part).into } : {}), other_flows: elsewhere(storm, parts, part) } }));
  const common = (part, flow, task, at, more = '') => ({ guide, task, job: `${task}-${part.id}-${at + 1}`, activity: { id: part.id, text: ownText(part, [...flow.rules, ...(more.match(/(?:INV|EX|AC)-\d+/g) ?? [])]) }, meets: meets(parts, [flow]), flow: outline(flow), flows: flowsOf(storm, part).filter((other) => other.name !== flow.name).map((other) => ({ ...outline(other), ...(runs(flow, other.name) ? { does: stepsOf(other).filter((step) => step.command).map((step) => step.command) } : {}) })), other_flows: elsewhere(storm, parts, part), decisions: said([flow]), ...(list(work(storm, part)?.into).length ? { told_elsewhere: work(storm, part).into } : {}), decided: decided(storm, part, flow), own_rules: flow.rules.filter((rule) => !rule.startsWith('AC-')) });
  if (step === 'build') return fresh.flatMap((part) => unbuilt(storm, part).map((flow) => { const at = work(storm, part).flows.indexOf(flow); return { name: `build-${part.id}-${at + 1}`, input: { ...common(part, flow, 'build', at), events: work(storm, part).events[flow.name] } }; }));
  if (step === 'amend') return toAmend(storm, parts).map(({ part, flow, at, points }) => ({ name: `amend-${part.id}-${at + 1}`, input: { ...common(part, flow, 'amend', at, JSON.stringify(points)), present: numbered(shownFlow(part, flow)), points } }));
  if (step === 'read') return ROLE_IDS.flatMap((role) => unread(storm, parts, role).map((part) => ({ name: `read-${role}-${part.id}`, input: { guide, task: 'read', activity: { id: part.id, text: keyed(part) }, picture: storm.activities[part.id].flows.map((flow) => walkText(part, flow)).join('\n\n'), decisions: said(storm.activities[part.id].flows), meets: meets(parts, storm.activities[part.id].flows), decided: decided(storm, part), other_flows: elsewhere(storm, parts, part), job: `read-${role}-${part.id}`, role: cards[role], rejections_left: REJECTIONS - (storm.rejected?.[role] ?? 0) } })));
  if (step === 'update') return parts.filter((part) => known(storm, part) && !current(storm, part)).map((part) => {
    // Flows nothing of this speaks of come as a line each; with a rule or a wish no flow has yet, any of them may be meant.
    const changed = changedOf(storm, part), flows = storm.activities[part.id].flows, owed = [...new Set([...changed.filter((item) => item.now), ...unplacedLines(part, flows)].map((item) => item.rule))].filter((rule) => !rule.startsWith('AC-')), wishes = notes(part);
    // Activities are written side by side: a note that arrives while this one is being written is still to be done.
    for (const note of storm.notes) if (note.biz === part.id) note.given = true;
    const placed = owed.every((rule) => flows.some((flow) => flow.rules.includes(rule))) && wishes.every((wish) => flows.some((flow) => wish.includes(flow.name)));
    const meant = placed ? flows.filter((flow) => flow.rules.some((rule) => changed.some((item) => item.rule === rule) || owed.includes(rule)) || wishes.some((wish) => wish.includes(flow.name))) : flows, rest = flows.filter((flow) => !meant.includes(flow));
    return { name: `update-${part.id}`, input: { guide, task: 'update', job: `update-${part.id}`, activity: { id: part.id, text: rest.length ? ownText(part, [...new Set([...owed, ...meant.flatMap((flow) => flow.rules)])]) : keyed(part) }, present: meant.map((flow) => numbered(shownFlow(part, flow))), ...(rest.length ? { unchanged: rest.map(outline) } : {}), changed: changed.map(({ rule, before, now }) => ({ rule, before, now })), without_step: unplacedLines(part, flows).map((line) => line.ref), changes: storm.notes.filter((note) => note.biz === part.id).map((note, at) => ({ id: `C${at + 1}`, text: note.text })), decisions: said(meant).map(({ id, title, decision }) => ({ id, title, decision })), decided: decided(storm, part), other_flows: elsewhere(storm, parts, part) } };
  });
  if (step === 'probe') {
    const changed = changedSinceRead(storm, parts), shown = shownTogether(storm, parts), flows = shown.flatMap((item) => item.flows), rules = new Set([...changed.map((item) => item.rule), ...flows.flatMap((flow) => flow.rules)]);
    const near = (gap) => [...list(gap.refs), ...list(gap.by).map((item) => item.rule)].some((rule) => changed.some((item) => item.rule === rule));
    const gone = ({ before, now }) => { const kept = new Set(String(now ?? '').split('\n').map(oneLine)); return before && now ? before.split('\n').map(oneLine).filter((line) => !kept.has(line)) : before; };
    return ROLE_IDS.filter((role) => storm.probed?.[role] !== probeOf(changed)).map((role) => ({ name: `probe-${role}`, input: { guide, task: 'probe', changed: changed.map((item) => ({ biz: item.biz, rule: item.rule, before: gone(item), now: item.now })),
      activities: shown.map(({ part }) => ({ id: part.id, text: ownText(part, [...rules].filter((rule) => !changed.some((item) => item.rule === rule))) })),
      pictures: shown.filter((item) => item.flows.length).map((item) => ({ biz: item.part.id, picture: item.flows.map((flow) => walkText(item.part, flow)).join('\n\n') })), meets: meets(parts, flows),
      decisions: said(flows).map(({ id, title, decision }) => ({ id, title, decision })), other_flows: parts.flatMap((part) => storm.activities[part.id].flows.filter((flow) => !flows.includes(flow)).map((flow) => `${part.id}: ${flow.name} (${flow.starts} ~ ${flow.ends})`)),
      decided: storm.gaps.filter((gap) => gap.decision && near(gap)).map((gap) => ({ case: gap.case, decision: gap.decision.text })), answered: list(storm.answered).filter(near).map((gap) => ({ id: gap.id, case: gap.case, answer: gap.text })), job: `probe-${role}`, role: cards[role], look: LOOK[role] } }));
  }
  if (step === 'recheck') {
    const shown = retoldFlows(storm, parts), flows = shown.flatMap((item) => item.flows), rules = [...new Set(flows.flatMap((flow) => flow.rules))];
    return [{ name: 'recheck-flows', input: { guide, task: 'recheck', job: 'recheck-flows', asked: storm.asked, dropped: list(storm.dropped), activities: shown.map(({ part }) => ({ id: part.id, text: ownText(part, rules) })),
      pictures: shown.map((item) => ({ biz: item.part.id, picture: item.flows.map((flow) => walkText(item.part, flow)).join('\n\n') })), decisions: said(flows).map(({ id, title, decision }) => ({ id, title, decision })), decided: shown.flatMap(({ part }) => decided(storm, part)),
      other_flows: parts.flatMap((part) => storm.activities[part.id].flows.filter((flow) => !flows.includes(flow)).map((flow) => `${part.id}: ${flow.name} (${flow.starts} ~ ${flow.ends})`)) } }];
  }
  if (step === 'check') {
    return [{ name: 'check-gaps', input: { guide, task: 'check', job: 'check-gaps', gaps: unchecked(storm).map(({ id, biz, case: situation, problem, kind, options }) => ({ id, biz, case: situation, problem, kind, options: options.map((option) => ({ id: option.id, rule: option.rule })) })), requirements: parts.document } }];
  }
  if (step === 'discuss') {
    const gaps = undiscussed(storm), refs = [...new Set(gaps.flatMap((gap) => [...gap.refs, ...gap.options.flatMap((option) => list(option.against).map((item) => item.rule))]))];
    return ROLE_IDS.map((role) => ({ name: `discuss-${role}`, input: { guide, task: 'discuss', gaps: gaps.map(({ id, biz, case: situation, problem, options, raised_by }) => ({ id, biz, case: situation, problem, options, raised_by: raised_by.map(roleName) })), rules: ruleTexts(parts, refs), job: `discuss-${role}`, role: cards[role] } }))
      .filter((job) => gaps.some((gap) => !gap.positions?.[job.name.slice('discuss-'.length)]));
  }
  return [];
}

// Sent back for nothing but the kinds of reason it was sent back for before: the names a reply made up ("...") may differ.
const kindOf = (problem) => String(problem).replace(/"[^"]*"/g, '""').trim();
export const sameRefusal = (before, now) => { const kinds = new Set(list(before).map(kindOf)); return kinds.size > 0 && list(now).every((problem) => kinds.has(kindOf(problem))); };

export function parseStormReply(raw) {
  if (typeof raw !== 'string') return raw;
  try { return JSON.parse(raw.slice(raw.indexOf('{'), raw.lastIndexOf('}') + 1)); } catch { return null; }
}

// Flows with a start and an end, taken from what the stakeholders decided. Every rule gets the flow it speaks of.
function readSplit(storm, parts, job, reply) {
  const owed = parts.filter((part) => !known(storm, part) && (!work(storm, part) || flowless(storm, part).length)), flows = list(reply.flows), problems = [];
  for (const flow of flows) if (!owed.some((part) => part.id === flow?.biz)) problems.push(`flow "${flow?.name}": biz must be one of ${owed.map((part) => part.id).join(', ')}`);
  for (const part of owed) {
    const own = flows.filter((flow) => flow?.biz === part.id), names = own.map((flow) => flow.name), rules = new Set(own.flatMap((flow) => list(flow.rules)));
    if (!own.length || own.some((flow) => !['name', 'starts', 'ends'].every((field) => filled(flow[field]))) || new Set(names).size !== names.length) problems.push(`${part.id} needs flows, each with a name of its own, starts and ends`);
    const loose = ruled(part).filter((rule) => !rules.has(rule)), strange = [...rules].filter((rule) => !part.rules.includes(rule)), lost = list(work(storm, part)?.flows).filter((flow) => !names.includes(flow.name));
    if (loose.length) problems.push(`${part.id}: no flow has ${loose.join(', ')}`);
    if (strange.length) problems.push(`${part.id}: ${strange.join(', ')} is no rule of it`);
    if (joins(storm, parts)) for (const flow of own) if (!list(flow.rules).some((rule) => !rule.startsWith('AC-'))) problems.push(`${part.id}: "${flow.name}" has no rule of its own: leave it out, other flows tell it; what they lack goes to into`);
    if (lost.length) problems.push(`${part.id}: keep the present flows by their names: ${lost.map((flow) => flow.name).join(', ')}`);
  }
  const present = parts.filter((part) => known(storm, part)).flatMap((part) => storm.activities[part.id].flows.map((flow) => ({ biz: part.id, full: `${part.id}: ${flow.name}` })));
  // The flow may come with its brackets, and the rules may be of any activity: both say well enough what is meant.
  const into = list(reply.into).map((item) => ({ ...item, full: present.find((flow) => oneLine(item?.flow) === flow.full || oneLine(item?.flow).startsWith(`${flow.full} (`))?.full }));
  for (const item of into) if (!item.full || ![item.what].flat().every(filled) || ![item.what].flat().length) problems.push(`into: "${item.flow}" needs what, and flow as one of other_flows: ${present.map((flow) => flow.full).join(', ')}`);
  const named = new Set([...flows, ...into].flatMap((flow) => list(flow?.decisions))), ids = parts.decisions.map((item) => item.id), silent = untold(storm, parts).map((item) => item.id).filter((id) => !named.has(id) && !list(reply.without_flow).some((item) => item?.id === id && filled(item.why)));
  if (silent.length && owed.every((part) => !work(storm, part))) problems.push(`${silent.join(', ')}: name the decision in the flows (or into) it speaks of, or in without_flow with why`);
  if (problems.length) return problems;
  storm.work ??= {};
  delete storm.found; delete storm.timeline;
  for (const part of owed) {
    const before = work(storm, part), own = flows.filter((flow) => flow.biz === part.id).map((flow) => ({ name: oneLine(flow.name), starts: oneLine(flow.starts), ends: oneLine(flow.ends), decisions: list(flow.decisions).filter((id) => ids.includes(id)), meets: list(flow.meets).filter((id) => /^(?:INV|EX)-\d+$/.test(id) && !part.rules.includes(id) && parts.some((other) => other.rules.includes(id))), rules: [...new Set(flow.rules)] }));
    const kept = Object.fromEntries(own.filter((flow) => before?.built[flow.name] && flow.rules.every((rule) => rule.startsWith('AC-') || before.flows.find((item) => item.name === flow.name).rules.includes(rule))).map((flow) => [flow.name, before.built[flow.name]]));
    const given = into.filter((item) => part === (owed.find((other) => list(item.rules).some((rule) => other.rules.includes(rule))) ?? owed[0])).map((item) => ({ flow: item.full, what: [item.what].flat().map(oneLine), rules: list(item.rules), decisions: list(item.decisions).filter((id) => ids.includes(id)) }));
    storm.work[part.id] = { flows: own, found: {}, events: before?.events ?? {}, built: kept, ...(given.length || before?.into ? { into: [...list(before?.into), ...given] } : {}) };
    // The activity that has the flow takes it up as a change of its own.
    for (const item of given) { const flow = storm.activities[present.find((other) => other.full === item.flow).biz].flows.find((other) => item.flow.endsWith(`: ${other.name}`)); flow.decisions = [...new Set([...list(flow.decisions), ...item.decisions])]; }
    // No rule ids: a step takes only lines of its own activity.
    for (const item of given) for (const what of item.what) storm.notes.push({ biz: present.find((flow) => flow.full === item.flow).biz, text: `${item.flow.slice(item.flow.indexOf(': ') + 2)}: ${what} (${part.id})` });
    if (before) continue;
    delete storm.activities[part.id];
    storm.gaps = storm.gaps.filter((gap) => gap.biz !== part.id || gap.decision);
  }
  storm.confirmed_by = null;
  return [];
}

function readFound(storm, parts, job, reply) {
  // This is raw material for the reader who puts it on the timeline: only what nobody could use is sent back.
  const part = partOf(parts, job), role = ROLE_IDS.find((id) => job.startsWith(`find-${id}-`));
  if (!list(reply.events).length || !Array.isArray(reply.open)) return ['events and open must be lists, events not empty'];
  const problems = [...reply.events.filter((item) => !filled(item?.event)).map(() => 'every entry of events needs event'), ...reply.open.filter((item) => !filled(item?.case) || !filled(item?.why)).map(() => 'every entry of open needs case and why')];
  if (!problems.length) work(storm, part).found[role] = { events: reply.events.map(({ flow, event, by, refs }) => ({ flow, event: oneLine(event), by: oneLine(by), refs: list(refs) })), open: reply.open.slice(0, GAP_LIMIT) };
  return problems;
}
const partOf = (parts, job) => parts.find((part) => part.id === job.match(/BIZ-\d+/)[0]);

function readTimeline(storm, parts, job, reply) {
  const part = partOf(parts, job), own = work(storm, part), flows = untimed(storm, part), events = list(reply.events), keys = events.map((item) => item?.key), problems = [];
  if (keys.some((key) => !filled(key)) || new Set(keys).size !== keys.length) problems.push('every event needs a key of its own');
  for (const item of events) if (!filled(item?.event) || !flows.some((flow) => flow.name === item?.flow)) problems.push(`${item?.key} needs event, and flow, one of ${flows.map((flow) => flow.name).join(', ')}`);
  for (const flow of flows) if (!events.some((item) => item?.flow === flow.name)) problems.push(`${flow.name} has no event`);
  problems.push(...(Array.isArray(reply.gaps) ? gapProblems(reply.gaps, part.rules) : ['gaps must be a list, [] when nothing is open']));
  if (problems.length) return problems;
  for (const flow of flows) own.events[flow.name] = events.filter((item) => item.flow === flow.name).map(({ key, event, by, after, when, refs }) => ({ key, event: oneLine(event), by: oneLine(by), after: list(after), when: oneLine(when), refs: list(refs) }));
  own.found = {};
  addGaps(storm, part.id, reply.gaps);
  return [];
}

function readRead(storm, parts, job, reply) {
  const part = partOf(parts, job), role = ROLE_IDS.find((id) => job.startsWith(`read-${id}-`)), names = storm.activities[part.id].flows.map((flow) => flow.name), points = list(reply.points), problems = [];
  if (!['agree', 'amend', 'reject'].includes(reply.stance)) problems.push('stance must be agree, amend or reject');
  else if (reply.stance === 'agree' ? points.length : !points.length) problems.push('amend and reject need points, agree has none');
  for (const point of points) if (!names.includes(point?.flow) || !filled(point?.problem) || !filled(point?.should)) problems.push(`each point needs problem, should, and flow, one of ${names.join(', ')}`);
  const rejected = (storm.rejected?.[role] ?? 0) + (reply.stance === 'reject' ? 1 : 0);
  if (rejected > REJECTIONS) problems.push(`at most ${REJECTIONS} rejections in all; amend instead`);
  if (problems.length) return [...new Set(problems)];
  storm.rejected = { ...storm.rejected, [role]: rejected };
  storm.activities[part.id].positions = { ...storm.activities[part.id].positions, [role]: { stance: reply.stance, points: points.map(({ flow, where, problem, should }) => ({ flow, where: oneLine(where), problem: oneLine(problem), should: oneLine(should) })) } };
  return [];
}

// Readers see the key of a line (INV-01.2); an open point is kept by its rule.
const ruleOf = (ref) => String(ref).replace(/^((?:INV|EX)-\d+)\.\d+$/, '$1');
// `rules`: the ids an open point may be compared with.
function gapProblems(gaps, rules) {
  const problems = [];
  for (const gap of list(gaps)) {
    const at = `gap "${short(gap?.case).slice(0, 40)}"`;
    if (!filled(gap?.case) || !filled(gap?.problem) || !KINDS.includes(gap?.kind)) { problems.push(`${at} needs case, problem and kind (${KINDS.join(', ')})`); continue; }
    if (list(gap.refs).some((ref) => !rules.includes(ruleOf(ref))) || !list(gap.refs).length) problems.push(`${at}: refs must name the rules it was compared with, of the activities given`);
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

// The grammar of the method for one flow, and that a reader can walk it: `names` are the flows of the activity a step may lead to.
// Each flow is told by itself, and one that is still to be put right does not count yet. Walked together they must come to an end: the way back into this flow through another one, or null.
function roundTrip(storm, part, name, paths) {
  const all = new Map([...flowsOf(storm, part).filter((flow) => flow.name !== name).map((flow) => (known(storm, part) ? !pointsOf(storm, part.id, flow).length && flow : work(storm, part)?.built[flow.name])).filter(Boolean).map((flow) => [flow.name, flow.paths]), [name, paths]]);
  const targets = (path) => list(path?.steps).flatMap((step) => [step?.run, ...list(step?.events).map((item) => item?.next)]).filter((next) => filled(next) && !ENDS.includes(next));
  const seen = new Set();
  const walk = (flow, path, way) => {
    for (const next of targets(path)) {
      const own = all.get(flow).find((item) => item?.name === next), to = own ? flow : next;
      if (!own && next === name) return [...way, next];
      const target = own ?? all.get(next)?.[0], key = `${to}/${target?.name}`;
      if (!target || seen.has(key)) continue;
      seen.add(key);
      const found = walk(to, target, own ? way : [...way, next]);
      if (found) return found;
    }
    return null;
  };
  for (const path of paths) { const found = walk(name, path, [name]); if (found && found.length > 2) return found; }
  return null;
}
function flowProblems(storm, parts, part, name, reply, names) {
  const paths = list(reply.paths), own = paths.map((path) => path?.name), problems = [], lines = nameable(parts, part, flowsOf(storm, part).find((flow) => flow.name === name) ?? {}), refs = new Set(lines.flatMap((line) => [line.ref, line.rule]));
  if (own[0] !== name) problems.push(`the first of paths must be named "${name}"`);
  if (own.some((item) => !filled(item)) || new Set(own).size !== own.length || own.slice(1).some((item) => names.includes(item))) problems.push('each path needs a name of its own');
  // A reaction the user asked for in so many words stands on no rule line yet.
  const wished = new Set(list(storm.wished));
  const outside = elsewhere(storm, parts, part), reaches = (target) => own.includes(target) || names.includes(target) || outside.includes(target), led = new Set(), given = new Map();
  const known = (at, items) => list(items).filter((ref) => !refs.has(ref) && !/^AC-\d+/.test(ref)).map((ref) => `${at}: ${ref} is no key of a rule line`); // a completion condition named here does no harm
  for (const path of paths) {
    const steps = list(path?.steps);
    if (!steps.length) problems.push(`${path?.name} has no steps`);
    steps.forEach((step, at) => {
      const here = `${path.name} ${at + 1}`, kinds = ['command', 'policy', 'run', 'hotspot'].filter((kind) => filled(step?.[kind]));
      if (kinds.length !== 1) { problems.push(`${here} must be one of command, policy, run or hotspot`); return; }
      const before = steps[at - 1];
      if (before?.command && list(before.events).length && list(before.events).every((item) => filled(item?.next))) problems.push(`${here} is never reached: every event of the step before leads elsewhere`);
      problems.push(...known(here, linesIn(step)));
      if (step.run) { led.add(step.run); if (!reaches(step.run)) problems.push(`${here}: "${step.run}" is no path here, no flow of flows and none of other_flows`); }
      if (step.policy) {
        if (!list(step.rules).length && !wished.has(oneLine(step.policy))) problems.push(`${here}: a policy is a reaction the business decided. Name the lines that say so, or leave it out`);
        if (!steps[at + 1]?.command && !steps[at + 1]?.run) problems.push(`${here}: the command the policy gives has to follow it, or a run of the path that begins with it`);
      }
      if (step.hotspot && ![...list(reply.gaps), ...storm.gaps.filter((gap) => !gap.decision)].some((gap) => oneLine(gap?.case) === oneLine(step.hotspot))) problems.push(`${here}: a hotspot is the case of a gap in gaps, in the same words; what is settled is told as steps`);
      if (!step.command) return;
      const key = `${oneLine(step.actor)}: ${oneLine(step.command)}`;
      if (given.has(key)) problems.push(`${here} gives the same command as ${given.get(key)}: give it once with all its events, and use next or run to come to it`); else given.set(key, here);
      if (!filled(step.actor) || !list(step.events).length) problems.push(`${here} needs actor and events`);
      for (const item of list(step.events)) {
        if (!filled(item?.event)) problems.push(`${here}: an event is empty`);
        if (list(step.events).length > 1 && !filled(item?.when)) problems.push(`${here} "${item?.event}": say in when under which condition this one of the outcomes happens`);
        if (item?.next === name) problems.push(`${here} "${item.event}" leads back to the start of its own flow: a later request is a run of its own, so the path ends here`);
        if (item?.next === END && steps[at + 1]) problems.push(`${here} "${item.event}" ends before the last step. Write ${STOP} when whoever ran this path must not go on either (refused, not allowed, nothing to go on with), ${BACK} when they go on`);
        if (list(step.events).filter((other) => oneLine(other?.event) === oneLine(item?.event)).length > 1) problems.push(`${here}: "${item?.event}" stands there twice. Name what is different, or make it one event`);
        if (filled(item?.next) && !ENDS.includes(item.next)) { led.add(item.next); if (!reaches(item.next)) problems.push(`${here}: "${item.next}" is no path here, no flow of flows and none of other_flows`); }
      }
    });
    if (path !== paths[0] && !paths.some((other) => list(other?.steps).some((step) => step?.run === path?.name || list(step?.events).some((item) => item?.next === path?.name))) && !filled(steps[0]?.policy) && !filled(path?.opens)) problems.push(`nothing leads to the path "${path?.name}": let a step lead to it, begin it with the policy that reacts when it is set off from outside, say in opens when its actor begins it unasked, or leave it out when no rule of this flow asks for it`);
  }
  const round = roundTrip(storm, part, name, paths);
  if (round) problems.push(`Never comes to an end: ${round.map((flow) => `"${flow}"`).join(' → ')}. One of them runs the other; the other ends and leaves the rest to it. Who can change only one of them says in other what the other has to change`);
  for (const item of list(reply.left_out)) if (!filled(item?.line) || !filled(item?.why)) problems.push('each of left_out needs line and why'); else problems.push(...known('left_out', [item.line]));
  problems.push(...(Array.isArray(reply.gaps) ? gapProblems(reply.gaps, part.rules) : ['gaps must be a list, [] when nothing new is open']));
  return problems;
}

// What the state keeps of one flow. Rules are kept in their words: their keys move when the requirements change.
function keptFlow(parts, part, flow, reply) {
  const words = (items) => { const refs = new Set(list(items)); return nameable(parts, part, flow).filter((line) => refs.has(line.ref) || refs.has(line.rule)).map(({ rule, title, line }) => ({ rule, title, line })); };
  const step = (item) => (item.run ? { run: item.run, ...(list(item.rules).length ? { rules: words(item.rules) } : {}) } : item.hotspot ? { hotspot: oneLine(item.hotspot) } : item.policy ? { policy: oneLine(item.policy), rules: words(item.rules) }
    : { actor: oneLine(item.actor), command: oneLine(item.command), information: list(item.information).filter(filled).map(oneLine), rules: words(item.rules), events: item.events.map((event) => ({ event: oneLine(event.event), when: oneLine(event.when), next: oneLine(event.next), rules: words(event.rules) })) });
  return { ...flow, paths: reply.paths.map((path) => ({ name: path.name, each: oneLine(path.each), ...(filled(path.opens) ? { opens: oneLine(path.opens) } : {}), steps: path.steps.map(step) })), left_out: list(reply.left_out).flatMap((item) => words([item.line]).map((line) => ({ ...line, why: oneLine(item.why) }))) };
}
// `before`: the flow as it stood. A line it did not hold then stands in another flow, and is not asked of this one.
const missing = (part, flow, rules, before = null) => { const absent = before ? unplacedLines(part, [before]) : [], loose = unplacedLines(part, [flow]).filter((line) => (!rules || rules.includes(line.rule)) && !absent.some((other) => other.ref === line.ref)); return loose.length ? [`No step has ${loose.map((line) => `${line.ref} "${line.line}"`).join('; ')}: put each in the rules of the step it decides, or in left_out with why no step of this flow shows it`] : []; };

function readBuilt(storm, parts, job, reply) {
  const part = partOf(parts, job), own = work(storm, part), flow = own.flows[Number(job.split('-').at(-1)) - 1], problems = flowProblems(storm, parts, part, flow.name, reply, own.flows.map((item) => item.name));
  if (problems.length) return problems;
  const kept = keptFlow(parts, part, flow, reply), loose = missing(part, kept, flow.rules);
  if (loose.length) return loose;
  own.built[flow.name] = kept;
  addGaps(storm, part.id, reply.gaps);
  if (unbuilt(storm, part).length) return [];
  // What the user asked of the activity as a whole stays noted: one reader who sees all its flows does it next (`update`).
  storm.activities[part.id] = { name: part.name, method: STORM_METHOD, digest: part.digest, read: ruleBlocks(part), flows: own.flows.map((item) => own.built[item.name]) };
  delete storm.work[part.id];
  storm.confirmed_by = null;
  return [];
}

// `present` with the steps numbered, so that a reader can say which of them change.
const numbered = (flow) => ({ ...flow, paths: flow.paths.map((path) => ({ ...path, steps: path.steps.map((step, at) => ({ no: at + 1, ...step })) })) });
// A reader returns what changes: new paths whole, steps of a present path as `edits`, and `removed`. Gives the whole flow, and what is wrong with the edits.
function changedFlow(present, reply) {
  const given = list(reply.paths), gone = new Set(list(reply.removed)), edits = list(reply.edits), problems = [], names = new Set([...given.map((path) => path?.name), ...edits.map((edit) => edit?.path)]);
  const edited = (path) => {
    const own = edits.filter((edit) => edit?.path === path.name).sort((one, other) => one.from - other.from), steps = [];
    let next = 1;
    for (const { from, remove, steps: put } of own) {
      if (!Number.isInteger(from) || !Number.isInteger(remove) || remove < 0 || from < next || from + remove > path.steps.length + 1 || !Array.isArray(put)) { problems.push(`edits of "${path.name}": from ${from}, remove ${remove} does not fit its ${path.steps.length} steps. Number them as in present, from + remove at most one past the last, no two edits over each other, and steps a list`); return path; }
      steps.push(...path.steps.slice(next - 1, from - 1), ...put);
      next = from + remove;
    }
    return { ...path, steps: [...steps, ...path.steps.slice(next - 1)] };
  };
  for (const edit of edits) {
    if (!present.paths.some((path) => path.name === edit?.path) || gone.has(edit.path)) problems.push(`edits: "${edit?.path}" is no present path that stays`);
    else if (given.some((path) => path?.name === edit.path)) problems.push(`"${edit.path}" stands in paths and in edits: name it in one of them`);
  }
  const kept = present.paths.filter((path) => !gone.has(path.name)).map((path) => given.find((item) => item?.name === path.name) ?? edited(path));
  return { problems, touched: (path) => gone.has(path.name) || names.has(path.name), changes: given.length + gone.size + edits.length > 0,
    paths: [...kept, ...given.filter((path) => !present.paths.some((item) => item.name === path?.name))], left_out: [...present.left_out, ...list(reply.left_out)] };
}
// The other flows that the paths run or lead to.
const leads = (paths) => { const own = new Set(paths.map((path) => path?.name)); return [...new Set(paths.flatMap((path) => list(path?.steps)).flatMap((step) => [step?.run, ...list(step?.events).map((item) => item?.next)]).filter((name) => filled(name) && !ENDS.includes(name) && !own.has(name)))]; };
// A line that a step shows is not left out as well, and stands there once.
const tidyLeftOut = (flow) => { const placed = stepsOf(flow).flatMap(linesIn); return flow.left_out.filter((item, index, all) => !placed.some((other) => same(other, item)) && all.findIndex((other) => same(other, item)) === index); };

// Only what changes comes back; the rest of the flow stays as it is, and nothing goes away without the point that asks for it.
function readAmended(storm, parts, job, reply) {
  const part = partOf(parts, job), entry = storm.activities[part.id], at = Number(job.split('-').at(-1)) - 1, flow = entry.flows[at], points = pointsOf(storm, part.id, flow), answers = new Map(list(reply.answers).map((item) => [item?.point, item])), done = (point) => answers.get(point?.id)?.done === true;
  const present = shownFlow(part, flow), next = changedFlow(present, reply);
  const whole = { ...reply, paths: next.paths, left_out: next.left_out };
  if (next.problems.length) return next.problems;
  const problems = flowProblems(storm, parts, part, flow.name, whole, entry.flows.map((item) => item.name));
  problems.push(...points.filter((point) => !filled(answers.get(point.id)?.answer) || typeof answers.get(point.id)?.done !== 'boolean').map((point) => `answers misses ${point.id}: done true with what was changed, or false with the rule that speaks against it`));
  const now = new Set(whole.paths.flatMap((path) => list(path?.steps)).flatMap((step) => list(step?.events).map((item) => oneLine(item?.event)))), dropped = new Map(list(reply.dropped).map((item) => [oneLine(item?.event), item?.point]));
  const lost = present.paths.filter(next.touched).flatMap((path) => path.steps).flatMap((step) => list(step.events).map((item) => item.event)).filter((event) => !now.has(event) && !points.some((point) => point.id === dropped.get(event) && done(point)));
  const cut = leads(present.paths).filter((name) => !whole.paths.some((path) => path?.name === name) && !leads(whole.paths).includes(name) && !points.some((point) => point.id === dropped.get(name) && done(point)));
  if (cut.length) problems.push(`This flow no longer leads to ${cut.map((name) => `"${name}"`).join(', ')}. Keep the step, or name the flow as event in dropped with the point that asks for it`);
  if (lost.length) problems.push(`These events are gone: ${lost.map((event) => `"${event}"`).join(', ')}. Keep each where it stood, or name it in dropped with the point that asks for it`);
  if (points.some(done) && !next.changes) problems.push('edits, paths and removed are empty: return what the done points change');
  if (problems.length) return problems;
  const kept = keptFlow(parts, part, flow, whole), loose = missing(part, kept, flow.rules, flow);
  if (loose.length) return loose;
  const apart = (point) => !done(point) && filled(answers.get(point.id).other), refused = [...list(flow.refused), ...points.filter((point) => !done(point) && !apart(point)).map(({ id, by, problem, should }) => ({ by, problem, should, answer: oneLine(answers.get(id).answer) }))];
  entry.flows[at] = { ...kept, left_out: tidyLeftOut(kept), amended: true, ...(refused.length ? { refused } : {}) };
  // What takes a change of two flows goes to the reader who sees all flows of the activity (`update`).
  // Another activity gets its share itself: its writer sees only its own flows and notes.
  for (const point of points) {
    const other = oneLine(answers.get(point.id).other ?? ''), named = parts.filter((item) => item !== part && known(storm, item) && storm.activities[item.id].flows.some((own) => other.includes(`${item.id}: ${own.name}`)));
    for (const item of named) storm.notes.push({ biz: item.id, text: `${other} (${part.id} ${flow.name}: ${point.should})` });
    if (done(point) && other && !named.length) storm.notes.push({ biz: part.id, text: other });
  }
  for (const point of points.filter(apart)) storm.notes.push({ biz: part.id, text: oneLine(`${flow.name}: ${point.problem} → ${point.should} (${answers.get(point.id).other})`) });
  addGaps(storm, part.id, reply.gaps);
  storm.confirmed_by = null;
  return [];
}

// A flow of an `update` reply as it will stand: a present one with its changes, a new one as it came.
function shownWhole(part, entry, flow) {
  const before = entry.flows.find((item) => item.name === flow?.name);
  if (!before) return { flow, problems: [] };
  const present = shownFlow(part, before), next = changedFlow(present, flow);
  // Left early means stopped: no reason to have the whole written again. Whoever looks at it next sees it so.
  const ended = (path) => ({ ...path, steps: list(path?.steps).map((step, at, all) => (all[at + 1] && step?.events ? { ...step, events: list(step.events).map((item) => (item?.next === END ? { ...item, next: STOP } : item)) } : step)) });
  return { flow: { ...outline(present), ...flow, paths: next.paths.map(ended), left_out: next.left_out }, problems: next.problems };
}

function readUpdated(storm, parts, job, reply) {
  const part = partOf(parts, job), entry = storm.activities[part.id], made = list(reply.flows).map((flow) => shownWhole(part, entry, flow)), flows = made.map((item) => item.flow), names = [...new Set([...entry.flows.map((flow) => flow.name), ...flows.map((flow) => flow?.name)])].filter((name) => !list(reply.gone).some((item) => item?.flow === name)), problems = made.flatMap((item) => item.problems.map((text) => `${item.flow.name}: ${text}`));
  // Flows that change together are walked together, as they will stand.
  const gone = new Set(list(reply.gone).map((item) => item?.flow));
  for (const item of list(reply.gone)) if (!entry.flows.some((flow) => flow.name === item?.flow) || flows.some((flow) => flow?.name === item.flow) || !filled(item.why)) problems.push('gone: each names a present flow that flows does not change, with why');
  // What a flow told does not vanish with it: whoever tells it from now on is handed it, or the reply says that nothing of it is business.
  const abroad = parts.filter((other) => other !== part && known(storm, other)).flatMap((other) => storm.activities[other.id].flows.map((flow) => ({ biz: other.id, full: `${other.id}: ${flow.name}`, name: flow.name }))), handed = [];
  for (const item of list(reply.gone)) {
    if (!Array.isArray(item?.into)) { problems.push(`gone "${item?.flow}": into must be a list: each flow that tells from now on what this one told, with what it has to tell; [] only when it told nothing of the business`); continue; }
    for (const { flow, what: given } of item.into) {
      const what = (Array.isArray(given) ? given : [given]).map(oneLine);
      const own = entry.flows.some((other) => other.name === flow && other.name !== item.flow), target = abroad.find((other) => oneLine(flow).startsWith(other.full));
      if (!what.length || !what.every(filled) || !own && !target) problems.push(`gone "${item.flow}": into needs what, and flow as one of other_flows or of the flows here that stay`);
      else if (target) handed.push(...what.map((one) => ({ biz: target.biz, text: `${target.name}: ${one} (${part.id} ${item.flow})` })));
    }
  }
  const stay = entry.flows.filter((flow) => !gone.has(flow.name)), wished = [...new Set([...list(storm.wished), ...list(reply.done).flatMap((item) => list(item?.at)).map(oneLine)])];
  for (const name of gone) for (const flow of stay) if (stepsOf({ ...flow, ...(flows.find((item) => item?.name === flow.name) ?? {}) }).some((step) => step.run === name || list(step.events).some((item) => item.next === name))) problems.push(`gone: ${flow.name} still leads to ${name}`);
  const together = { ...storm, wished, activities: { ...storm.activities, [part.id]: { ...entry, flows: [...stay.map((flow) => ({ ...flow, ...flows.find((item) => item?.name === flow.name) })), ...flows.filter((flow) => !entry.flows.some((item) => item.name === flow?.name))] } } };
  for (const flow of flows) {
    if (!['name', 'starts', 'ends'].every((field) => filled(flow?.[field]))) problems.push('each of flows needs name, starts and ends');
    else problems.push(...flowProblems(together, parts, part, flow.name, { ...flow, gaps: list(reply.gaps) }, names).map((text) => `${flow.name}: ${text}`));
  }
  // What nobody asked to take away stays: an event that stands nowhere in the activity any more, and a flow that is no longer run.
  const told = new Set(together.activities[part.id].flows.flatMap((flow) => list(flow.paths)).flatMap((path) => list(path?.steps)).flatMap((step) => list(step?.events).map((item) => oneLine(item?.event)))), dropped = list(reply.dropped).filter((item) => filled(item?.what) && filled(item?.why));
  const absent = flows.flatMap((flow) => {
    const before = entry.flows.find((item) => item.name === flow?.name), named = new Set(list(flow?.paths).map((path) => path?.name));
    return before ? [...eventsOf([before]).filter((event) => !told.has(event)), ...leads(before.paths).filter((name) => !gone.has(name) && !named.has(name) && !leads(list(flow.paths)).includes(name))].map((what) => ({ flow: flow.name, what })) : [];
  }).filter(({ what }) => !dropped.some((item) => oneLine(item.what) === what));
  // What a reader who puts right did not name is shown to the next one, not sent back.
  if (filled(reply.because)) dropped.push(...absent.map(({ what }) => ({ what, why: reply.because })));
  const lost = filled(reply.because) ? [] : absent;
  if (lost.length) problems.push(`Gone without a word: ${lost.map((item) => `${item.flow}: "${item.what}"`).join('; ')}. Keep the step that had it, or name it in dropped with why changes or changed asks for that`);
  if (!Array.isArray(reply.gaps)) problems.push('gaps must be a list, [] when nothing new is open');
  // Each thing asked is shown in the words of a step: a list done in part looked like one that was done.
  const taken = storm.notes.filter((note) => note.biz === part.id && note.given), words = together.activities[part.id].flows.flatMap((flow) => [flow.name, flow.starts, flow.ends, ...list(flow.paths).flatMap((path) => [path?.name, path?.each, path?.opens, ...list(path?.steps).flatMap((step) => [step?.command, step?.policy, step?.run, step?.hotspot, ...list(step?.events).flatMap((item) => [item?.event, item?.when, ENDS.includes(item?.next) ? '' : item?.next])])])]).filter(filled).map(oneLine);
  const shown = new Map(list(reply.done).map((item) => [item?.change, item])), stands = (text) => filled(text) && words.some((word) => word === oneLine(text) || oneLine(text).includes(word) && word.length > 8 || word.includes(oneLine(text)) && oneLine(text).length > 8);
  taken.forEach((note, at) => {
    const item = shown.get(`C${at + 1}`), places = list(item?.at);
    if (!item || !places.length && !filled(item.why)) problems.push(`done misses C${at + 1} "${note.text}": at with the words of each step that does it, or why no step has to`);
    else for (const place of places) if (!stands(place)) problems.push(`done C${at + 1}: "${place}" stands in no command, policy, event, when or next of this activity as it is now`);
  });
  if (problems.length) return problems;
  const kept = flows.map((flow) => { const before = entry.flows.find((item) => item.name === flow.name); return keptFlow(parts, part, { ...(before ?? { decisions: [] }), name: flow.name, starts: oneLine(flow.starts), ends: oneLine(flow.ends) }, flow); }).map((flow) => ({ ...flow, left_out: tidyLeftOut(flow), retold: true }));
  const still = (items) => items.filter((item) => !part.rules.includes(item.rule) || ruleLines(part).some((line) => same(line, item)));
  const next = [...stay.map((flow) => kept.find((item) => item.name === flow.name) ?? { ...flow, paths: flow.paths.map((path) => ({ ...path, steps: path.steps.map((step) => ({ ...step, ...(step.rules ? { rules: still(step.rules) } : {}), ...(step.events ? { events: step.events.map((item) => ({ ...item, ...(item.rules ? { rules: still(item.rules) } : {}) })) } : {}) })) })), left_out: flow.left_out.filter((item) => ruleLines(part).some((line) => same(line, item))) }), ...kept.filter((flow) => !entry.flows.some((item) => item.name === flow.name))];
  const untouched = list(reply.untouched).filter((item) => filled(item?.rule) && filled(item?.why)), loose = unplacedLines(part, next).filter((line) => !untouched.some((item) => [line.ref, line.rule].includes(item.rule)));
  const silent = changedOf(storm, part).filter((item) => item.now && !item.rule.startsWith('AC-') && !untouched.some((other) => other.rule.split('.')[0] === item.rule) && !kept.some((flow) => [...stepsOf(flow).flatMap(linesIn), ...flow.left_out].some((line) => line.rule === item.rule)));
  if (silent.length) return [`${silent.map((item) => item.rule).join(', ')} changed: return the flow it changes, or name it in untouched with why nobody acts differently`];
  // The roles look at a change again only for what it brings beyond the user's answers. Asked about the answers too, they would find
  // something new in each, and the questions would never come to an end.
  const changed = changedOf(storm, part), beyond = list(reply.beyond).map(ruleOf);
  if (changed.length && decided(storm, part).length) {
    if (!Array.isArray(reply.beyond)) return ['beyond must be a list: the rules of changed that say more than decided does, [] when there are none'];
    const unknown = beyond.filter((rule) => !changed.some((item) => item.rule === rule));
    if (unknown.length) return [`beyond: ${unknown.join(', ')} is no rule of changed`];
  }
  const looked = { ...entry.read };
  if (Array.isArray(reply.beyond) && decided(storm, part).length) for (const { rule, now } of changed) if (!beyond.includes(rule)) { if (now) looked[rule] = now; else delete looked[rule]; }
  if (loose.length) return [`No step has ${loose.map((line) => `${line.ref} "${line.line}"`).join('; ')}: return the flow it belongs to with it, or name it in untouched with why`];
  const rulesOf = (flow) => ruled(part).filter((rule) => [...stepsOf(flow).flatMap(linesIn), ...flow.left_out].some((line) => line.rule === rule));
  const bare = next.flatMap(stepsOf).filter((step) => step.policy && !list(step.rules).length).map((step) => step.policy);
  if (bare.length || list(storm.wished).length) storm.wished = [...new Set([...list(storm.wished), ...bare])];
  storm.activities[part.id] = { ...entry, name: part.name, digest: part.digest, flows: next.map((flow) => ({ ...flow, rules: rulesOf(flow) })), untouched: [...list(entry.untouched).filter((item) => !untouched.some((other) => other.rule === item.rule)), ...untouched.map((item) => ({ rule: item.rule.split('.')[0], why: oneLine(item.why) }))],
    ...(!entry.positions ? { read: ruleBlocks(part) } : entry.read ? { read: looked } : {}) }; // the roles still read the whole, so nothing has to be looked at apart
  // What was asked is compared once with what came of it; what that comparison asks for is not compared again.
  const again = taken.length > 0 && taken.every((note) => note.checked);
  if (!again) delete storm.unlooked;
  storm.asked = [...list(storm.asked), ...taken.flatMap((note, at) => (note.checked ? [] : [{ biz: note.biz, text: note.text, at: list(shown.get(`C${at + 1}`)?.at), ...(filled(shown.get(`C${at + 1}`)?.why) ? { why: oneLine(shown.get(`C${at + 1}`).why) } : {}) }]))];
  if (!again) storm.dropped = [...list(storm.dropped), ...dropped.map((item) => ({ biz: part.id, what: oneLine(item.what), why: oneLine(item.why) })), ...list(reply.gone).map((item) => ({ biz: part.id, what: item.flow, why: oneLine(item.why) }))];
  storm.notes = [...storm.notes.filter((note) => !taken.includes(note)), ...handed.map((note) => (again ? { ...note, checked: true } : note))];
  addGaps(storm, part.id, reply.gaps);
  storm.confirmed_by = null;
  return [];
}

function addGaps(storm, biz, gaps) {
  for (const gap of gaps) {
    if (storm.gaps.some((other) => other.biz === biz && oneLine(other.case) === oneLine(gap.case))) continue;
    storm.last ??= {};
    storm.last.Q = (storm.last.Q ?? 0) + 1;
    storm.gaps.push({ id: `Q-${String(storm.last.Q).padStart(2, '0')}`, biz, case: oneLine(gap.case), problem: oneLine(gap.problem), kind: gap.kind, refs: [...new Set(gap.refs.map(ruleOf))], raised_by: list(gap.raised_by), options: gap.kind === 'design' ? [] : gap.options.map(({ id, label, rule, effect, example, keeps }) => ({ id, label: oneLine(label), rule: oneLine(rule), effect: oneLine(effect), example: oneLine(example), keeps: keeps === true })), positions: {}, decision: null });
  }
}

// Every role looks once at the changed rules; with the last answer the present text counts as looked at.
function readProbed(storm, parts, job, reply) {
  const role = job.slice('probe-'.length), changed = changedSinceRead(storm, parts), shown = shownTogether(storm, parts), touched = shown.map((item) => item.part);
  // A name that stands in one picture only says which activity is meant.
  const points = list(reply.points).map((point) => { const name = oneLine(point?.flow).replace(/^BIZ-\d+: /, ''), own = shown.filter((item) => item.flows.some((flow) => flow.name === name)); return { ...point, flow: name, biz: own.length === 1 ? own[0].part.id : point?.biz }; });
  if (!Array.isArray(reply.gaps)) return ['gaps must be a list, [] when the changed rules leave nothing open'];
  if (!Array.isArray(reply.points)) return ['points must be a list: what the pictures have to be put right for, [] when nothing'];
  // An answer given before the change may no longer be true; its quote alone does not show that.
  const outdated = list(reply.outdated), unknown = outdated.filter((id) => !list(storm.answered).some((gap) => gap.id === id));
  const problems = gapProblems(reply.gaps, touched.flatMap((part) => part.rules));
  if (unknown.length) problems.push(`outdated: ${unknown.join(', ')} is no id of answered`);
  if (reply.gaps.length > PROBE_LIMIT) problems.push(`at most ${PROBE_LIMIT} open points; keep those that change what happens most`);
  for (const point of points) { const flows = list(shown.find((item) => item.part.id === point?.biz)?.flows).map((flow) => flow.name); if (!flows.includes(point?.flow) || !filled(point.problem) || !filled(point.should)) problems.push(`each of points needs problem, should, biz (${touched.map((part) => part.id).join(', ')}) and flow, one of the pictures of that activity${flows.length ? `: ${flows.join(', ')}` : ''}`); }
  const rejected = (storm.rejected?.[role] ?? 0) + (reply.stance === 'reject' ? 1 : 0);
  if (rejected > REJECTIONS) problems.push(`at most ${REJECTIONS} rejections in all; amend instead`);
  if (problems.length) return [...new Set(problems)];
  storm.rejected = { ...storm.rejected, [role]: rejected };
  for (const { part, flows } of shown) {
    const entry = storm.activities[part.id], own = points.filter((point) => point.biz === part.id);
    entry.positions = { ...entry.positions, [role]: { stance: !own.length ? 'agree' : reply.stance === 'reject' ? 'reject' : 'amend', points: own.map(({ flow, where, problem, should }) => ({ flow, where: oneLine(where), problem: oneLine(problem), should: oneLine(should) })) } };
    // A flow put right before is open again for what is said about it now, and only for that.
    for (const flow of flows) if (own.some((point) => point.flow === flow.name)) delete flow.amended;
  }
  for (const gap of reply.gaps) addGaps(storm, touched.find((part) => part.rules.includes(ruleOf(gap.refs[0]))).id, [{ ...gap, raised_by: [role] }]);
  storm.outdated = [...list(storm.outdated), ...outdated];
  storm.probed = { ...storm.probed, [role]: probeOf(changed) };
  if (ROLE_IDS.every((id) => storm.probed[id] === probeOf(changed))) {
    for (const part of parts.filter((item) => known(storm, item))) storm.activities[part.id].read = ruleBlocks(part);
    storm.answered = list(storm.answered).filter((gap) => !storm.outdated.includes(gap.id));
    for (const entry of Object.values(storm.activities)) for (const flow of list(entry.flows)) delete flow.retold;
    delete storm.probed; delete storm.outdated; delete storm.asked; delete storm.dropped;
  }
  return [];
}

// One reader compares what was asked with what came of it and puts right itself what is missing. A fresh one then looks at
// only that, so that what was written last has been read by someone else. What the last look changes is told to the user.
const LOOKS = 3;
function readRechecked(storm, parts, job, reply) {
  if (!Array.isArray(reply.points) || !Array.isArray(reply.fixes ?? [])) return ['points and fixes must be lists, [] when everything asked came out and nothing else was lost'];
  const shown = retoldFlows(storm, parts), points = reply.points.map((point) => ({ ...point, biz: shown.find(({ flows }) => flows.some((flow) => flow.name === oneLine(point?.flow).replace(/^BIZ-\d+: /, '')))?.part.id ?? point?.biz }));
  const has = (biz) => parts.some((part) => part.id === biz && known(storm, part)), fixes = list(reply.fixes).filter((fix) => list(fix?.flows).length);
  if (points.some((point) => !has(point.biz) || !['flow', 'problem', 'should'].every((field) => filled(point[field])))) return [`each of points needs biz, one of ${parts.map((part) => part.id).join(', ')}, flow, problem and should`];
  const loose = fixes.filter((fix) => !points.some((point) => point.biz === fix.biz));
  if (loose.length || new Set(fixes.map((fix) => fix.biz)).size !== fixes.length) return ['fixes: one per activity, each for an activity one of points names'];
  const next = structuredClone(storm), looks = (storm.looks ?? 0) + 1, notes = points.map(({ biz, flow, problem, should }) => ({ biz, text: oneLine(`${flow}: ${problem} → ${should}`) }));
  for (const { flows } of retoldFlows(next, parts)) for (const flow of flows) delete flow.retold;
  for (const key of ['asked', 'dropped', 'looks', 'unlooked']) delete next[key];
  const problems = [];
  for (const fix of fixes) {
    const own = notes.filter((note) => note.biz === fix.biz);
    next.notes = [...next.notes.filter((note) => !note.given), ...own.map((note) => ({ ...note, given: true }))];
    problems.push(...readUpdated(next, parts, `update-${fix.biz}`, { flows: fix.flows, dropped: fix.dropped, because: own.map((note) => note.text).join(' / '), done: own.map((note, at) => ({ change: `C${at + 1}`, why: note.text })), untouched: [], beyond: [], gaps: [] }));
  }
  if (problems.length) return problems;
  const fixed = (note) => fixes.some((fix) => fix.biz === note.biz);
  next.notes = [...next.notes, ...notes.filter((note) => !fixed(note))];
  next.asked = notes.filter(fixed);
  if (notes.length) next.looks = looks;
  if (looks >= LOOKS) {
    next.unlooked = notes;
    for (const entry of Object.values(next.activities)) for (const flow of entry.flows) delete flow.retold;
    for (const key of ['asked', 'dropped', 'looks']) delete next[key];
    next.notes = next.notes.map((note) => (notes.some((item) => item.text === note.text) ? { ...note, checked: true } : note));
  }
  for (const key of Object.keys(storm)) delete storm[key];
  Object.assign(storm, next);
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
const READERS = { split: readSplit, find: readFound, timeline: readTimeline, build: readBuilt, read: readRead, amend: readAmended, update: readUpdated, probe: readProbed, check: readChecked, recheck: readRechecked, discuss: readPositions };
export function recordStormReply(storm, parts, { name: job }, raw) {
  const reply = parseStormReply(raw);
  if (!reply || reply.job !== job) return [`the message was not one JSON object with "job": "${job}"`];
  try { return READERS[job.split('-')[0]](storm, parts, job, reply); } catch (error) { return [`the message does not have the described form: ${error.message}`]; }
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

// The rule the user approves with the common answer: what the roles agree on, with what each of them added to it. The question shows it and the answer records it.
const agreedRule = (gap, option = agreedOption(gap)) => `${option.rule}${opinions(gap).filter(([, item]) => item.amended).map(([role, item]) => ` (${roleName(role)}: ${item.amended})`).join('')}`;
const inCommon = (gap) => { const option = agreedOption(gap); return option && !list(option.against).length ? option : null; };

const refusals = (storm) => Object.entries(storm.activities).flatMap(([biz, entry]) => list(entry.flows).flatMap((flow) => list(flow.refused).map((item) => ({ biz, flow: flow.name, ...item }))));
const againstLines = (option) => list(option.against).map((item) => `정해진 규칙이 바뀜: ${item.rule} "${item.quote}"`);

// The questions of the stage: what the roles agree on in one, every other open point on its own; the confirmation when nothing is open.
export function stormQuestions(storm, parts, executionId, documentPath, boardPath = null) {
  let count = 0;
  const id = () => `${executionId}:${count += 1}`;
  const shared = { evidence: [], excludes: [] };
  const settled = (gaps) => { const texts = ruleTexts(parts, [...new Set(gaps.flatMap((gap) => gap.refs))]).map((block) => short(block.replace(/^#+\s*/, '').replace(/\n\s*[-*]\s*/g, ' · '))); return texts.slice(0, 3); };
  const open = openGaps(storm);
  if (!open.length) {
    const left = refusals(storm), flows = parts.flatMap((part) => known(storm, part)?.flows ?? []), steps = flows.flatMap(stepsOf);
    const totals = { events: new Set(eventsOf(flows)).size, commands: steps.filter((step) => step.command).length, policies: steps.filter((step) => step.policy).length };
    return [{ question_id: id(), title: `이벤트 스토밍 결과로 다음 순서를 진행할까요? 문서: ${documentPath}${boardPath ? ` 포스트잇 보드: ${boardPath}` : ''}`, context: { settled_rules: [`업무 ${Object.keys(storm.activities).length}개, 흐름 ${flows.length}개: 이벤트 ${totals.events}개, 커맨드 ${totals.commands}개, 정책 ${totals.policies}개`, ...(list(storm.unlooked).length ? [short(`마지막에 고쳐 다시 확인하지 않은 흐름: ${[...new Set(storm.unlooked.map((note) => `${note.biz} ${note.text.split(': ')[0]}`))].join(', ')}`)] : []), ...left.slice(0, left.length > 2 ? 1 : 2).map((item) => short(`따르지 않은 지적 (${item.biz}) ${item.by}: ${item.problem} → ${item.answer}`)), ...(left.length > 2 ? [`따르지 않은 지적이 ${left.length - 1}개 더 있습니다. 검토 기록에 모두 있습니다.`] : [])], why_now: '도메인 모델을 이 결과로 만들기 때문에 먼저 확인받습니다.' }, options: [
      { id: 'go_on', label: '이 결과로 도메인 모델 진행', consequence: '이벤트, 커맨드, 정책을 확정하고 도메인 모델부터 설계합니다.', effect: '전술 설계의 다음 순서가 시작됩니다.', example: '커맨드마다 그것을 처리할 모델을 정합니다.', ...shared },
      { id: 'change_first', label: '바꿀 업무를 지정하고 결과를 다시 보기', consequence: '지정한 업무만 고친 뒤 결과를 다시 보여줍니다.', effect: '지정한 업무의 이벤트만 바뀝니다.', example: '빠진 이벤트나 이름을 업무와 함께 적습니다.', ...shared },
    ], recommended_option_id: 'go_on', rationale: '요구사항의 모든 규칙이 흐름의 단계에 붙었거나, 붙지 않은 이유가 문서에 있습니다.', decision_kind: null }];
  }
  // What changes a rule the user already approved is never part of the common approval.
  const agreed = open.filter(inCommon), together = agreed.length > 1 && !storm.individually ? agreed : [];
  const questions = [];
  if (together.length) questions.push({ question_id: id(), title: `역할들의 의견이 같은 빈틈 ${together.length}개를 추천대로 정할까요? ${together.map((gap) => gap.id).join(', ')}`, context: { settled_rules: settled(together), why_now: '요구사항에 답이 없어, 정하지 않으면 일어나는 일이 달라집니다.' }, options: [
    { id: 'approve_all', label: '모두 추천대로 정하기', consequence: together.map((gap) => `${gap.id} (${gap.biz}) ${gap.case} → ${agreedRule(gap)}`).join('\n'), effect: `빈틈 ${together.length}개의 규칙이 요구사항에 들어갑니다.`, example: short(agreedOption(together[0]).example), ...shared },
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
    // A worker that names the agreed option, or copies its rule, would drop what the roles added and the user approved with it.
    const common = !storm.individually && inCommon(gap), taken = common && (option === common || (filled(item.rule) && oneLine(item.rule) === oneLine(common.rule)));
    gap.decision = { text: taken ? agreedRule(gap, common) : filled(item.rule) ? oneLine(item.rule) : option.rule, option: option?.id ?? null, source: item.source, rule: filled(item.rule) || !option?.keeps, ...(owners.length ? { reaches: owners.map(({ ref, part }) => ({ biz: part.id, ref })) } : {}), digest: parts.find((part) => part.id === gap.biz)?.digest ?? null };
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

// Which paths of a flow are told where they are used, and which have a place of their own (`apart`).
export function placesOf(flow) {
  const named = new Map(flow.paths.map((path) => [path.name, path])), uses = new Map();
  for (const step of stepsOf(flow)) for (const next of [step.run, ...list(step.events).map((item) => item.next)]) if (named.has(next)) uses.set(next, (uses.get(next) ?? 0) + 1);
  const apart = flow.paths.filter((path, index) => index && uses.get(path.name) !== 1);
  return { named, uses, apart, inside: (name) => named.has(name) && !apart.includes(named.get(name)) };
}

// One flow from its start to its end, one line each: command, event, policy, next command. What happens after an event stands under it, so
// that nobody has to look for the rest elsewhere; only a path several events lead to has a place of its own.
function toldInOrder(flow, linkTo, needs) {
  const { named, uses, apart, inside } = placesOf(flow);
  const place = (name) => (named.has(name) ? `아래 "${name}"` : linkTo(name)), each = (path) => (path.each ? ` (반복: ${path.each})` : '');
  const tell = (path, end, trail) => {
    const items = [], under = (name, close) => (trail.includes(name) ? [] : tell(named.get(name), close, [...trail, name]).map((line) => `   ${line}`));
    for (const step of path.steps) {
      if (step.policy) items.push([`**정책** ${step.policy}`, ...needs(step)]);
      else if (step.hotspot) items.push([`**핫스팟** ${step.hotspot}`]);
      else if (step.run) items.push(inside(step.run) ? [`**${step.run}**${each(named.get(step.run))}`, ...needs(step), ...under(step.run, '이 부분 끝')] : [`→ ${place(step.run)} 거친 뒤 다음 번호`, ...needs(step)]);
      else {
        items.push([`**커맨드** ${step.actor}: ${step.command}`, ...needs(step)]);
        const several = step.events.length > 1, last = step === path.steps.at(-1);
        const event = (item) => { const goes = !item.next ? (several && !last ? ' → 다음 번호' : last && several ? ` → ${end}` : '') : item.next === STOP ? ' → **모두 중단**' : ENDS.includes(item.next) ? ` → ${end}` : inside(item.next) ? '' : ` → ${place(item.next)}`;
          return [`**이벤트** ${item.event}${item.when && several ? ` — ${item.when}` : ''}${goes}`, ...needs(item), ...(inside(item.next) ? under(item.next, end) : [])]; };
        items.push(several ? ['이 중 하나가 일어난다', ...step.events.flatMap((item) => { const [head, ...rest] = event(item); return [`   - ${head}`, ...rest.map((line) => `  ${line}`)]; })] : event(step.events[0]));
      }
    }
    return items.flatMap(([head, ...rest], at) => [`${at + 1}. ${head}`, ...rest.map((line) => (at >= 9 ? ` ${line}` : line))]);
  };
  return [...tell(flow.paths[0], '끝', [flow.name]), '', ...apart.flatMap((path) => [`#### ${path.name}${each(path)}`, '', ...(path.opens ? [`- 시작: ${path.opens}`, ''] : []), ...tell(path, uses.get(path.name) ? '이 부분 끝' : '끝', [path.name]), ''])];
}

// A flow stands before those it leads to or runs.
function inOrder(flows) {
  const after = [], seen = new Set();
  const visit = (flow) => { if (seen.has(flow.name)) return; seen.add(flow.name); const next = new Set(stepsOf(flow).flatMap((step) => [step.run, ...list(step.events).map((item) => item.next)])); [...flows].reverse().filter((other) => next.has(other.name)).forEach(visit); after.unshift(flow); };
  [...flows].reverse().forEach(visit);
  return after;
}

// The flows of every activity in the order they are told, with the rules no step shows: what the document and the board are both made of.
export const toldFlows = (storm, parts) => parts.map((part) => {
  const flows = inOrder(known(storm, part)?.flows ?? Object.values(work(storm, part)?.built ?? {})), placed = flows.flatMap(stepsOf).flatMap(linesIn);
  // A rule may stand in one flow and be of no use to another: only what no step of the activity shows is listed.
  return { part, flows, loose: flows.flatMap((flow) => list(flow.left_out)).filter((item, at, all) => !placed.some((other) => same(other, item)) && all.findIndex((other) => same(other, item)) === at) };
}).filter(({ flows }) => flows.length);

// The result as the later stages and the user read it: flows in the order things happen, nothing about how they were found.
export function stormDocument(storm, parts) {
  const out = ['# 이벤트 스토밍', ''];
  const told = toldFlows(storm, parts);
  const slug = (name) => name.toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, '').trim().replace(/\s/g, '-'), seen = new Map(), anchors = new Map();
  for (const { part, flows } of told) for (const flow of flows) { const base = slug(flow.name), count = seen.get(base) ?? 0; seen.set(base, count + 1); anchors.set(`${part.id}: ${flow.name}`, count ? `${base}-${count}` : base); }
  // Right under the command, event or policy that needs them, each with the way to its full text.
  const needs = (item) => [...(list(item.information).length ? [`   - 볼 정보: ${item.information.join(', ')}`] : []), ...[...new Set(list(item.rules).map((line) => line.rule))].map((rule) => { const own = item.rules.filter((line) => line.rule === rule); return `   - 규칙 [${rule} ${own[0].title}](requirements.md#${slug(`${rule} ${own[0].title}`)}): ${own.map((line) => line.line).join(' / ')}`; })];
  for (const { part, flows, loose } of told) {
    out.push(`## ${part.id} ${part.name}`, '');
    const linkTo = (name) => { const anchor = anchors.get(name) ?? anchors.get(`${part.id}: ${name}`); return anchor ? `[${name}](#${anchor})` : `"${name}"`; };
    for (const flow of flows) {
      out.push(`### ${flow.name}`, '', `- 시작: ${flow.starts}`, `- 끝: ${flow.ends}`, '', ...toldInOrder(flow, linkTo, needs), '');
    }
    if (loose.length) out.push('### 단계에 붙지 않은 규칙', '', ...loose.map((item) => `- ${item.rule} ${item.title}: ${item.line} (${item.why})`), '');
  }
  return `${out.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd()}\n`;
}

// How the result was reached: what is still open, what was taken as answered, what was not followed.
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
  const left = refusals(storm).map((item) => `- ${item.biz} ${item.flow}, ${item.by}: ${item.problem} → ${item.answer}`);
  if (left.length) out.push('## 역할이 지적했지만 따르지 않은 점', '', ...left, '');
  if (list(storm.answered).length) out.push('## 요구사항에 이미 답이 있어 묻지 않는 점', '', '지금 규칙대로 하면 화살표 뒤처럼 된다. 다르게 하고 싶은 것은 번호로 말하면 바꾼다.', '', ...storm.answered.map((gap) => `- ${gap.id} (${gap.biz}) ${gap.case} → ${gap.text} (${gap.by.map((item) => `${item.rule} "${item.quote}"`).join(', ')})`), '');
  const silent = Object.entries(storm.activities).flatMap(([id, entry]) => list(entry.untouched).map((item) => `- ${id} ${item.rule}: ${item.why}`));
  if (silent.length) out.push('## 바뀌었지만 흐름에 넣지 않은 규칙', '', ...silent, '');
  const later = storm.gaps.filter((gap) => gap.kind === 'design');
  if (later.length) out.push('## 뒤 설계에서 정할 것', '', ...later.map((gap) => `- ${gap.biz} (${gap.refs.join(', ')}): ${gap.case} — ${gap.problem}`), '');
  return `${out.join('\n').trimEnd()}\n`;
}
export const designPoints = (storm) => list(storm?.gaps).filter((gap) => gap.kind === 'design').map((gap) => `${gap.biz} (${gap.refs.join(', ')}): ${gap.case} — ${gap.problem}`);
