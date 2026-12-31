// Stakeholder discussion: four fixed roles propose, take positions and use a limited number of rejections; the user decides.
// The ledger is the only record. Code validates every reply, counts rejections, classifies issues and writes the document
// sections, so nobody retypes a position. Stances and references are declared by the role; nothing reads meaning out of free text.
import { createHash } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

export const LEDGER_VERSION = 3;
export const ROLES = Object.freeze({
  'LENS-DOMAIN': { name: '비즈니스 도메인 전문가', card: 'domain.md' },
  'LENS-TECH': { name: '리드 개발자', card: 'tech-lead.md' },
  'LENS-SECURITY': { name: '보안 전문가', card: 'security.md' },
  'LENS-FINANCE': { name: '재무 담당', card: 'finance.md' },
});
export const ROLE_IDS = Object.freeze(Object.keys(ROLES));
export const LIMITS = Object.freeze({ proposals: 5, issues: 10, rejections: 3, objections: 2 });
export const INTENT_KINDS = Object.freeze({ goal: '목표', must: '꼭 지킬 것', wont: '하지 않을 것', priority: '우선순위', budget: '운영 비용 상한', decided: '이미 결정한 것' });
const REQUIRED_KINDS = ['goal', 'must', 'wont', 'priority', 'budget'];
export const STANCES = Object.freeze({ agree: '동의', amend: '수정', reject: '거부', none: '의견 없음' });
export const OPINIONS = Object.freeze({ support: '찬성', concern: '우려', change: '바꿀 점', none: '의견 없음' });
export const CLASSES = Object.freeze({
  agreed: '합의', amended: '수정 의견', split: '선택 갈림', rejected: '거부 있음', mandatory: '필수 표준 위반', single: '단독 의견', none: '의견 없음', absent: '일부 불참',
});
export const CHECK_RESULTS = Object.freeze({ reflected: '반영', missing: '빠짐', weakened: '약화', widened: '범위 확대', conflict: '충돌' });
export const SECTIONS = Object.freeze(['사용자 결정', '역할별 최종 입장', '사용자 의도', '의도 대조', '추가 제안']);
export const INTENT_QUESTION = '의도 확인';
// Where the interview stands on one moment of what the person using the service goes through (interview.mjs).
export const MOMENT_STATES = Object.freeze({ open: '아직 모름', change: '바꾼다', keep: '지금대로', out: '이번에 다루지 않음' });
export const interviewOpen = (ledger) => Boolean(ledger?.interview && !ledger.interview.confirmed_by);

const squash = (value) => String(value ?? '').replace(/\s+/g, ' ').trim();
const optional = (value) => { const text = squash(value); return text && text !== '-' && text !== 'null' ? text : null; };
const cell = (value) => (squash(value) || '-').replace(/\|/g, '/');
const list = (value) => (Array.isArray(value) ? value : []);
const official = (value) => /^https:\/\/\S+$/.test(squash(value));
const issueOf = (ledger, id) => list(ledger.issues).find((issue) => issue.issue_id === id);
const roleName = (id) => ROLES[id]?.name ?? id;
const RULE_REF = /^[A-Z]{2,}(?:-[A-Z]+)*-\d+$/;
const refs = (value) => (Array.isArray(value) ? value : String(value ?? '').split(/[\s,]+/)).map(squash).filter(Boolean);
const proposalOf = (ledger, id) => ROLE_IDS.flatMap((role) => list(ledger.proposals[role])).find((item) => item.proposal_id === id);
// The decisions an issue may change: what its proposals name in `changes`.
const changesOf = (ledger, issue) => [...new Set(list(issue?.proposals).flatMap((id) => list(proposalOf(ledger, id)?.changes)))];

export function parseReply(raw) {
  if (typeof raw !== 'string') return raw;
  try { return JSON.parse(raw.slice(raw.indexOf('{'), raw.lastIndexOf('}') + 1)); } catch { return null; }
}

// ---- intent ----------------------------------------------------------------------------------------------------------------

export function validateIntent(intent) {
  const problems = [];
  const items = list(intent?.items);
  const seen = new Set();
  for (const item of items) {
    if (!/^INT-\d{2,}$/.test(item?.id ?? '') || seen.has(item.id)) problems.push(`${item?.id}: id must be a unique INT-nn`);
    seen.add(item?.id);
    if (!INTENT_KINDS[item?.kind]) problems.push(`${item?.id}: kind must be one of ${Object.keys(INTENT_KINDS).join(', ')}`);
    if (!optional(item?.text)) problems.push(`${item?.id}: text is required (for an unknown item, say what is not known)`);
    if (!item?.unknown && !optional(item?.source)) problems.push(`${item?.id}: source is required`);
    if (item?.kind === 'goal' && !item.unknown && !optional(item.measure)) problems.push(`${item.id}: a goal says what gets better for whom, and measure says how the user sees it is reached; a list of topics to cover is not a goal. When the user has not said it, set "unknown": true and ask`);
  }
  for (const kind of REQUIRED_KINDS) if (!items.some((item) => item?.kind === kind)) problems.push(`no ${kind} (${INTENT_KINDS[kind]}) item; when the user has not said it, add one with "unknown": true`);
  if (intent?.confirmed_by && items.some((item) => item?.unknown)) problems.push(`${items.filter((item) => item?.unknown).map((item) => item.id).join(', ')}: still unknown; write the user's answer before confirming`);
  return problems;
}

const sameItems = (a, b) => JSON.stringify(list(a?.items).map(({ id, kind, text, measure }) => [id, kind, squash(text), squash(measure)])) === JSON.stringify(list(b?.items).map(({ id, kind, text, measure }) => [id, kind, squash(text), squash(measure)]));

// The contents of the user's idea, one by one: what the request asks for, and what the attached material offers (`offered`: the user has
// not said whether to take it). `settled` holds the rules the service already has for it. The roles discuss each of these.
export function validateIdeas(ideas) {
  const problems = list(ideas).length ? [] : ['ideas is required: [{name, quote, source, excerpt, offered, settled}]'];
  const seen = new Set();
  for (const item of list(ideas)) {
    if (!optional(item?.name) || seen.has(item.name)) problems.push(`idea ${item?.name}: a distinct name is required`);
    seen.add(item?.name);
    if (typeof item?.offered !== 'boolean') problems.push(`idea ${item?.name}: offered must be true (the material offers it, the user has not said whether to take it) or false (the user asks for it)`);
    if (!Array.isArray(item?.settled) || item.settled.some((rule) => !optional(rule?.rule) || !optional(rule?.text))) problems.push(`idea ${item?.name}: settled must list the rules the service has for it as [{rule: <id>, text}], or [] when it has none`);
  }
  return problems;
}

// What the user confirmed once stays confirmed when the discussion starts anew; only a new, changed or unknown item is asked.
const confirmedBefore = (ledger) => ledger?.confirmed ?? (optional(ledger?.intent?.confirmed_by) ? { by: ledger.intent.confirmed_by, items: ledger.intent.items } : null);
export function toConfirm(ledger) {
  if (intentConfirmed(ledger)) return [];
  const before = list(confirmedBefore(ledger)?.items);
  return ledger.intent.items.filter((item) => item.unknown || !before.some((entry) => sameItems({ items: [entry] }, { items: [item] }))).map((item) => item.id);
}

const opinionLine = (ledger, issue) => `${CLASSES[classifyIssue(ledger, issue)]} (${ROLE_IDS.map((id) => { const p = finalPosition(ledger, id, issue.issue_id); return `${roleName(id)} ${p ? stanceLine(p) : '불참'}`; }).join(', ')})`;
// After a restart the roles discuss only the parts no carried decision settles; the decided ones they read under `decided`.
export function openIdeas(ledger) {
  const decided = new Set(carriedDecisions(ledger).map((issue) => issue.issue_id));
  const open = list(ledger.ideas).filter((idea) => !idea.discussed && (idea.moment || idea.again || !list(idea.settled).some((rule) => decided.has(rule.rule))));
  if (open.length) return open;
  // Everything is decided and the user wants it discussed again: the question is what still lacks to reach the goals.
  const goals = list(ledger.ideas).filter((idea) => idea.goal);
  return goals.length ? goals : list(ledger.ideas);
}
const nextIntentId = (ledger) => `INT-${String(Math.max(0, ...ledger.intent.items.map((item) => Number(item.id.slice(4)) || 0)) + 1).padStart(2, '0')}`;
export const intentLines = (ledger) => [...ledger.intent.items.map((item) => `- ${item.id} ${INTENT_KINDS[item.kind]}: ${item.text}`), `- next free id: ${nextIntentId(ledger)}`];
// The user's decisions outlive a restart: a new discussion builds on them. One is dropped only when the user decides an issue that changes it.
export function carriedDecisions(ledger) {
  const replaced = new Set(list(ledger?.issues).filter((issue) => issue.decision && !issue.options.find((o) => o.option_id === issue.decision.option_id)?.keeps).flatMap((issue) => list(issue.changes)));
  return list(ledger?.carried).filter((issue) => !replaced.has(issue.issue_id));
}
const carry = (ledger) => [...carriedDecisions(ledger), ...list(ledger?.issues).filter((issue) => issue.decision).map((issue) => ({ ...issue, by: opinionLine(ledger, issue) }))];
const carriedRules = (ledger) => carriedDecisions(ledger).map((issue) => ({ rule: issue.issue_id, name: issue.name, text: decisionText(issue) }));

// What an earlier discussion already read whole: the base documents, and the attached material with that text (the parts hold its excerpts).
// A ledger without the list, but with decisions, had read all of its own base documents.
const readKey = ({ path, sha }) => (sha ? `${path}@${sha}` : path);
const discussedOnce = (ledger) => Object.keys(ledger?.proposals ?? {}).length > 0 || !ledger?.read_before && carriedDecisions(ledger).length > 0;
const readBefore = (ledger) => [...new Set([...list(ledger?.read_before), ...(discussedOnce(ledger) ? [...list(ledger?.sources?.documents), ...list(ledger?.sources?.attachments).filter((item) => item.sha)].map(readKey) : [])])];
const rulesOnly = (ledger) => new Set(ledger.read_before ?? readBefore({ ...ledger, proposals: {} }));

// `request` and `ideas` are what every role reads. A changed intent after proposals exist restarts only on `restart`.
export function startDiscussion(previous, { request, ideas, intent, topics_left_out = null, sources = null }, { restart = false } = {}) {
  const confirmed = confirmedBefore(previous);
  if (confirmed) intent = { ...intent, items: [...confirmed.items.filter((item) => !list(intent?.items).some((entry) => entry?.id === item.id)), ...list(intent?.items)] };
  const problems = validateIntent(intent);
  if (!optional(request)) problems.push('request is required, verbatim');
  problems.push(...validateIdeas(ideas));
  if (!Array.isArray(topics_left_out) || topics_left_out.some((item) => !optional(item?.topic) || !optional(item?.why))) problems.push('topics_left_out is required: every topic of the attached material that is no idea to discuss, as [{topic, source, why}], or []');
  if (problems.length) throw new Error(problems.join('; '));
  const begun = previous?.version === LEDGER_VERSION && Object.keys(previous.proposals).length > 0; // a record of an earlier format starts anew
  if (begun && !restart) {
    if (!sameItems(previous.intent, intent)) throw new Error('The intent differs from the one the roles discussed. Pass --restart true only when the user changed it; the discussion then starts again.');
    return previous;
  }
  return { version: LEDGER_VERSION, request, ideas: ideas.map((item, index) => ({ ...item, id: `IDEA-${String(index + 1).padStart(2, '0')}` })), topics_left_out, ...(sources ? { sources } : {}), ...(readBefore(previous).length ? { read_before: readBefore(previous) } : {}), ...(confirmed ? { confirmed } : {}), intent, ...EMPTY(), carried: carry(previous), checked: checkedIntent(previous) };
}
// Intent items an earlier check found kept by the decisions it saw, with their wording then.
const checkedIntent = (ledger) => ({ ...(ledger?.checked ?? {}), ...Object.fromEntries(list(ledger?.checks).filter((check) => !differs(check)).map((check) => [check.intent_id, list(ledger.intent?.items).find((item) => item.id === check.intent_id)?.text])) });
const EMPTY = () => ({ proposals: {}, extras: [], issues: [], not_discussed: [], replies: [], absent: [], failures: {}, checks: [], opinions: {}, final_round: false, seen: [] });

// The decisions of this discussion on a part are rules it is discussed with from then on.
const PART_CHANGED = '사용자가 이 부분에서 원하는 것을 바꿨다. 앞서 정한 규칙 가운데 바뀐 말과 어긋나는 것은 새 말에 맞게 바꾸도록 제안한다.';
const withDecided = (ledger, idea) => {
  const rules = list(ledger.issues).filter((issue) => issue.decision && list(issue.ideas).includes(idea.id)).map((issue) => ({ rule: issue.issue_id, text: `사용자 결정: ${issue.name}` }));
  return rules.length ? { ...idea, settled: [...list(idea.settled), ...rules] } : idea;
};

// The user wants parts discussed that the roles passed over: the decisions stay, and only these parts are open again.
export function discussAgain(ledger, again) {
  const problems = [], wanted = new Map(list(again).map((item) => [item?.idea, optional(item?.why)]));
  for (const [id, why] of wanted) {
    if (!list(ledger.ideas).some((idea) => idea.id === id)) problems.push(`again: unknown idea ${id}; the parts are ${list(ledger.ideas).map((idea) => `${idea.id} ${idea.name}`).join(', ')}`);
    if (!why) problems.push(`again: ${id} needs why, what the user wants discussed about it`);
  }
  // An open issue on nothing but these parts is what the user sends back; any other one would be lost.
  const waiting = list(ledger.issues).filter((issue) => !issue.decision && !(list(issue.ideas).length && issue.ideas.every((id) => wanted.has(id)))).map((issue) => issue.issue_id);
  if (waiting.length) problems.push(`again starts a new discussion, and ${waiting.join(', ')} would be lost without the user's decision: ask for it first`);
  if (problems.length) throw new Error(problems.join('; '));
  const ideas = ledger.ideas.map((known) => { const { again: _, ...idea } = withDecided(ledger, known); return wanted.has(idea.id) ? { ...idea, discussed: false, again: wanted.get(idea.id) } : { ...idea, discussed: true }; });
  return { ...ledger, ...EMPTY(), read_before: readBefore(ledger), seen: list(ledger.seen), carried: carry(ledger), checked: checkedIntent(ledger), ideas };
}

// The user's answer to the intent question: items they corrected or filled in, and the answered question that confirms the whole.
// `inputs` are the user's words this execution received: [{input, words}]. Each must be written into an item or explained, so none is lost.
// `sources`: the answered questions and the instruction this execution received; the confirmation must point at one of them.
export function confirmIntent(ledger, { source, changes = [], handled = [], ideas = [], no_new_part: noNewPart = null } = {}, { restart = false, inputs = [], sources = null } = {}) {
  if (Object.keys(ledger.proposals).length && !restart && list(changes).length) throw new Error('The roles already discussed this intent; pass --restart true when the user corrected it, and the discussion starts again');
  if (list(ideas).length && !restart) throw new Error('ideas adds parts to the discussion, which then starts again: pass --restart true');
  const earlier = source === 'earlier';
  if (earlier) {
    const open = toConfirm(ledger);
    if (!confirmedBefore(ledger) || open.length || list(changes).length) throw new Error(`source "earlier" is only for an intent the user confirmed before, unchanged${open.length ? `; ask about ${open.join(', ')}` : ''}`);
    source = confirmedBefore(ledger).by;
  }
  const changed = new Set(list(changes).map((change) => change?.id));
  const open = inputs.filter(({ input }) => { const entry = list(handled).find((item) => item?.input === input); return !entry || !(list(entry.items).length ? entry.items.every((id) => changed.has(id)) : optional(entry.why)); });
  if (open.length) throw new Error(`These words of the user are not placed. Add to handled {"input", "items": [ids that are in changes]}, or {"input", "why"} when an item already says it or it is not about the intent:\n${open.map(({ input, words }) => `- ${input}: ${words}`).join('\n')}`);
  if (!earlier && (!/^[A-Za-z][A-Za-z0-9_-]*:(?:\d+|feedback)$/.test(optional(source) ?? '') || sources && !sources.includes(source) && source !== ledger.intent.confirmed_by)) throw new Error(`source must be what the user said to this execution: the answered intent question <execution-id>:<n>, or feedback when they only sent an instruction${sources ? `. Here: ${sources.join(', ') || 'nothing; ask the intent questions'}` : ''}`);
  // What the user confirmed is not written over by something they said later: that is a new item, unless they took the old words back.
  const before = list(confirmedBefore(ledger)?.items);
  const over = list(changes).filter((change) => { const old = before.find((item) => item.id === change?.id && !item.unknown); return old && squash(old.text) !== squash(change.text) && !optional(change.withdrawn); });
  if (over.length) throw new Error(`${over.map((change) => `${change.id} is confirmed: "${before.find((item) => item.id === change.id).text}"`).join('; ')}. Something new the user wants is a new item, ${nextIntentId(ledger)}, with its kind (there may be several goals; say in the text which comes first). Change a confirmed item only when the user took it back, with "withdrawn": "<their words>"`);
  // A new goal is discussed as the question how to reach it: what it covers and how it is measured is the user's word, and leaves the roles nothing to propose.
  const goals = !restart ? [] : list(changes).filter((change) => change?.kind === 'goal' && optional(change.text) && !ledger.intent.items.some((item) => item.id === change.id) && !list(ideas).some((idea) => idea?.goal === change.id));
  if (restart && !goals.length && list(changes).length && (list(ledger.issues).some((issue) => issue.decision) || carriedDecisions(ledger).length) && !list(ideas).length && !optional(noNewPart)) throw new Error('The decisions already settle the parts of the idea, so the roles would have nothing to discuss about the change. Add the part it brings to ideas [{name, quote, source, excerpt, offered: false, settled}], or no_new_part with why there is none');
  const items = ledger.intent.items.map((item) => ({ ...item }));
  // How a goal is seen to be reached is the user's to say: a measure without their words is a guess, and the roles would discuss past the goal.
  const said = [ledger.request, ...list(ledger.intent.answers).map((entry) => entry.words), ...inputs.map((entry) => entry.words)].map(squash);
  const unmeasured = new Set(!inputs.length ? [] : list(changes).filter((change) => {
    const old = items.find((entry) => entry.id === change?.id);
    if ((old?.kind ?? change?.kind) !== 'goal' || old && !old.unknown && !optional(change.measure)) return false;
    // A measure that is the user's words needs no separate quote.
    if (optional(change.measure) && [change.measure_quote, change.measure].some((quote) => optional(quote) && said.some((words) => words.includes(squash(quote))))) return false;
    // The user answered a question about this goal: the record is incomplete, not the answer, so it is corrected here and never asked again.
    const answer = inputs.find(({ input }) => input !== 'feedback' && list(list(handled).find((item) => item?.input === input)?.items).includes(change.id));
    if (answer) throw new Error(`${change.id}: the user answered this ("${answer.words}"). Give measure, and measure_quote copied from that answer; do not ask again`);
    return true;
  }).map((change) => change.id));
  for (const change of list(changes)) {
    const text = optional(change?.text);
    if (!text) throw new Error(`${change?.id}: text is required`);
    const item = items.find((entry) => entry.id === change.id);
    const asked = item?.missing === 'measure' && !optional(change.withdrawn); // only the measure was asked for: the goal itself stays as it was said
    if (!item && !change.kind) throw new Error(`${change.id} is not an intent item; give a kind to add it`);
    const measure = optional(change.measure);
    if (item) { Object.assign(item, { text: asked ? item.text : text, ...(measure ? { measure } : {}), source: optional(change.source) ?? `${source} 사용자 답변` }); delete item.unknown; delete item.missing; }
    else items.push({ id: change.id, kind: change.kind, text, ...(measure ? { measure } : {}), source: optional(change.source) ?? `${source} 사용자 답변` });
  }
  for (const item of items) if (unmeasured.has(item.id)) { item.unknown = true; item.missing = 'measure'; delete item.measure; }
  const waiting = items.some((item) => item.unknown) && unmeasured.size > 0;
  const { confirmed_by: _, answers: earlierWords, ...rest } = ledger.intent;
  const kept = ledger.intent.confirmed_by ? [] : list(earlierWords).filter((entry) => !inputs.some(({ input, words }) => input === entry.input && words === entry.words));
  const intent = { ...rest, items, ...(waiting ? {} : { confirmed_by: source }), ...(!inputs.length && earlierWords ? { answers: earlierWords } : {}), ...(inputs.length ? { answers: [...kept, ...inputs.map((entry) => { const put = list(handled).find((item) => item?.input === entry.input); return { ...entry, placed: list(put?.items).length ? put.items : optional(put?.why) }; })] } : {}) };
  // The parts a carried decision settles are no open question any more; new parts are discussed in full.
  const finished = list(ledger.issues).length > 0 && ledger.issues.every((issue) => issue.decision);
  // What the user changed about a part the roles already know opens that part again; it is no second one of the same name.
  const changedPart = (known) => list(ideas).find((idea) => idea?.moment && idea.moment === known.moment);
  const fresh = list(ideas).filter((idea) => !ledger.ideas.some((known) => changedPart(known) === idea));
  const parts = !restart ? ledger.ideas : [
    ...ledger.ideas.map((known) => { const now = changedPart(known); return withDecided(ledger, now ? { ...known, ...now, id: known.id, discussed: false, again: PART_CHANGED } : finished ? { ...known, discussed: true } : known); }),
    ...[...goals.map((goal) => ({ name: `달성 방법: ${squash(goal.text)}`, quote: squash(goal.text), source, excerpt: squash(goal.text), offered: false, settled: [], goal: goal.id })), ...fresh].map((idea, index) => ({ ...idea, id: `IDEA-${String(ledger.ideas.length + index + 1).padStart(2, '0')}` })),
  ];
  const problems = [...validateIntent(intent), ...validateIdeas(parts).map((item) => `${item} (run start --restart true with the ideas first)`)];
  if (problems.length) throw new Error(problems.join('; '));
  return { ...ledger, ...(restart ? { ...EMPTY(), seen: list(ledger.seen), carried: carry(ledger), checked: checkedIntent(ledger) } : {}), ideas: parts, intent, ...(waiting ? { confirmed: confirmedBefore(ledger) } : { confirmed: { by: source, items } }) };
}

export const intentConfirmed = (ledger) => Boolean(optional(ledger?.intent?.confirmed_by));

export const CONFIRM_FIRST = 'The user\'s confirmation of the intent is not recorded. With answers in your assignment: run `confirm --input <file>` with {"source": "<execution-id>:<n> of the intent question, or feedback when the user only sent an instruction", "changes": [{"id", "text"}], "handled": [{"input", "items"}]} and --execution-id <id>; it lists the user words you have not placed. Without answers: ask the intent questions.';

// ---- round 1: opinions on the idea, and proposals ----------------------------------------------------------------------------------------------------

export function validateProposals(ledger, persona, raw) {
  const reply = parseReply(raw);
  if (!reply || !Array.isArray(reply.proposals)) return { ok: false, problems: ['reply must be one JSON object with a proposals array'] };
  const problems = [];
  const known = new Set(ledger.intent.items.map((item) => item.id));
  const kept = [];
  const extras = [];
  const sound = [];
  const ideas = new Set(openIdeas(ledger).map((item) => item.id));
  const decided = new Set([...ledger.ideas.flatMap((item) => list(item.settled).map((rule) => rule.rule)), ...ledger.intent.items.filter((item) => item.kind !== 'goal').map((item) => item.id), ...list(ledger.sources?.rules), ...carriedDecisions(ledger).map((issue) => issue.issue_id)]);
  reply.proposals.forEach((item, index) => {
    const before = problems.length;
    const at = `proposal ${index + 1}`;
    const statement = optional(item?.statement);
    const reason = optional(item?.reason);
    if (!statement || !reason) { problems.push(`${at}: statement and reason are required`); return; }
    const intent = optional(item.intent_id)?.toUpperCase() ?? null;
    if (intent && !known.has(intent)) { problems.push(`${at}: unknown intent_id ${item.intent_id}`); return; }
    const standard = item.standard && optional(item.standard.name) ? { name: squash(item.standard.name), level: optional(item.standard.level), url: squash(item.standard.url) } : null;
    if (standard && !official(standard.url)) problems.push(`${at}: a standard needs the https link of its official source`);
    const entry = { statement, reason, intent_id: intent, options: list(item.options).map(squash).filter(Boolean), cost: optional(item.cost), risk: optional(item.risk), ...(standard ? { standard } : {}) };
    if (!intent || item.addition === true) { extras.push({ persona_id: persona, statement, reason }); return; }
    const about = list(item.ideas).map(squash);
    if (!about.length || about.some((id) => !ideas.has(id))) problems.push(`${at}: ideas must name the IDEA-nn it is about: ${[...ideas].join(', ')}`);
    const changes = refs(item.changes);
    const strange = changes.filter((id) => !decided.has(id));
    if (strange.length) problems.push(`${at}: changes must name decided rules (settled rules, INT items except the goal, rules of the documents in read), not ${strange.join(', ')}`);
    if (changes.length && (!entry.cost || !entry.risk)) problems.push(`${at}: a change of a decided rule needs risk (what the goal loses when it stays) and cost (what is lost or redone by changing it)`);
    kept.push({ ...entry, ideas: about, ...(changes.length ? { changes } : {}) });
    if (problems.length === before) sound.push(kept.at(-1));
  });
  // Every role speaks to every part of the idea, so no part goes undiscussed.
  const opinions = list(reply.opinions).map((item) => ({ idea: squash(item?.idea), stance: squash(item?.stance).toLowerCase(), opinion: optional(item?.opinion) }));
  for (const item of opinions) if (!ideas.has(item.idea) || !OPINIONS[item.stance] || !item.opinion) problems.push(`opinion on ${item.idea}: name one IDEA-nn, a stance (${Object.keys(OPINIONS).join(', ')}) and the opinion`);
  const silent = [...ideas].filter((id) => opinions.filter((item) => item.idea === id).length !== 1);
  if (silent.length) problems.push(`opinions: give exactly one for each of ${silent.join(', ')}; "none" with the reason when your role has nothing to say`);
  for (const item of opinions) if (item.stance === 'change' && !kept.some((entry) => entry.ideas.includes(item.idea))) problems.push(`${item.idea}: change needs a proposal that names it and says what it becomes; otherwise say concern`);
  for (const idea of openIdeas(ledger).filter((item) => item.goal)) {
    const own = opinions.find((item) => item.idea === idea.id);
    if (own && own.stance !== 'none' && !kept.some((entry) => entry.ideas.includes(idea.id))) problems.push(`${idea.id}: this part asks how to reach ${idea.goal}. Propose at least one concrete way from your role that names it, or answer none with the reason`);
  }
  if (kept.length > LIMITS.proposals) problems.push(`at most ${LIMITS.proposals} proposals; keep the ones that change the outcome most`);
  const readable = opinions.filter((item, index) => ideas.has(item.idea) && OPINIONS[item.stance] && item.opinion && opinions.findIndex((entry) => entry.idea === item.idea) === index);
  return problems.length ? { ok: false, problems, ...(readable.length ? { partial: { kept: sound.slice(0, LIMITS.proposals), extras, opinions: readable } } : {}) } : { ok: true, problems, kept, extras, opinions };
}

// ---- issues ----------------------------------------------------------------------------------------------------------------

export const proposalIds = (ledger) => ROLE_IDS.flatMap((id) => list(ledger.proposals[id]).map((item) => item.proposal_id));

// A proposal leaves the discussion only because the user already decided it, or because ten more important issues exist.
export function setIssues(ledger, { issues, not_discussed = [], concerns_settled = [] }) {
  if (ledger.replies.length) throw new Error('Positions are already recorded; add an objected proposal with --add true');
  const missingRole = ROLE_IDS.filter((id) => !ledger.proposals[id] && !isAbsent(ledger, id, 1));
  const problems = missingRole.length ? [`${missingRole.join(', ')}: round 1 is missing`] : [];
  const known = new Set(ledger.intent.items.map((item) => item.id));
  const all = new Set(proposalIds(ledger));
  const placed = new Set();
  const place = (id, at) => { if (!all.has(id)) problems.push(`${at}: unknown proposal ${id}`); placed.add(id); };
  const seen = new Set(list(ledger.carried).map((issue) => issue.issue_id)); // a carried decision keeps its id
  if (list(issues).length > LIMITS.issues) problems.push(`at most ${LIMITS.issues} issues; put the rest in not_discussed with why`);
  const built = buildIssues(issues, { seen, known, place, problems, ledger });
  const rest = list(not_discussed).map((item) => {
    const id = item?.proposal_id;
    place(id, 'not_discussed');
    if (!optional(item?.why)) problems.push(`${id}: why is required`);
    const settled = optional(item?.settled_by);
    const changing = list(proposalOf(ledger, id)?.changes);
    const worry = concernsOf(ledger).find((concern) => concern.role === id?.replace(/-\d+$/, '') && list(proposalOf(ledger, id)?.ideas).includes(concern.idea));
    if (settled && changing.length) problems.push(`${id}: it proposes to change ${changing.join(', ')}, so a decided rule does not answer it; make it an issue`);
    if (settled && worry && !list(ideaOf(ledger, worry.idea)?.settled).some((rule) => refs(settled).includes(rule.rule))) problems.push(`${id}: the role proposes it because of its concern ${worry.id}. That the user asked for the idea does not answer how it is done; make it an issue`);
    if (settled) for (const ref of settled.split(/[\s,]+/)) if (!RULE_REF.test(ref) || ref.startsWith('INT-') && !known.has(ref)) problems.push(`${id}: settled_by must name confirmed INT items or decided rules, not ${ref}`);
    if (!settled && !(item?.over_limit === true && list(issues).length >= LIMITS.issues)) problems.push(`${id}: make it an issue. A proposal is left out only with settled_by (the rule by which the user already decided exactly this) or, with ${LIMITS.issues} issues made, over_limit: true. A new detail, permission, record or safeguard inside the intent is what the roles discuss`);
    return { proposal_id: id, why: squash(item?.why), settled_by: settled };
  });
  const lost = [...all].filter((id) => !placed.has(id));
  if (lost.length) problems.push(`${lost.join(', ')}: put each proposal in an issue or in not_discussed`);
  const concerns = concernsOf(ledger);
  const closed = list(concerns_settled).map((item) => ({ concern: squash(item?.concern), settled_by: squash(item?.settled_by), why: squash(item?.why) }));
  for (const item of closed) {
    const rules = list(ideaOf(ledger, item.concern.split(':')[1])?.settled).map((rule) => rule.rule);
    if (!item.why || !rules.includes(item.settled_by)) problems.push(`concerns_settled ${item.concern}: settled_by must name a rule the service already has for that idea (${rules.join(', ') || 'it has none, so make it an issue'}) and why must answer the concern`);
  }
  for (const concern of concerns) if (!built.some((issue) => issue.concerns.includes(concern.id)) && !closed.some((item) => item.concern === concern.id)) problems.push(`${concern.id}: no issue answers this ${concern.stance} — "${concern.opinion}". Name it in concerns of the issue whose options answer it, and make one when none does`);
  for (const idea of list(ledger.ideas).filter(undecided)) {
    const about = built.filter((issue) => issue.ideas.includes(idea.id));
    if (!about.length) problems.push(`${idea.id} ${idea.name}: no issue discusses it. The user has not said whether to take it; name it in ideas of an issue (ideas taken or left together share one)`);
    else if (!about.some((issue) => issue.options.some((o) => list(o.takes).includes(idea.id)) && issue.options.some((o) => !list(o.takes).includes(idea.id)))) problems.push(`${idea.id} ${idea.name}: its issue must let the user take it or not: one option has it in takes, another does not. A rule about measuring or limits does not answer whether it is taken`);
  }
  if (problems.length) throw new Error(problems.join('; '));
  return { ...ledger, issues: built, not_discussed: rest, concerns_settled: closed };
}

const ideaOf = (ledger, id) => list(ledger.ideas).find((item) => item.id === id);
// The material offers it and the service has no rule for it: only the user can say whether it is taken.
const undecided = (idea) => idea.offered && !idea.settled.length;
export const opinionsOn = (ledger, id) => ROLE_IDS.flatMap((role) => list(ledger.opinions?.[role]).filter((item) => item.idea === id && item.stance !== 'none').map((item) => ({ role, ...item })));
// Every concern and every wish for a change is answered one by one, so none disappears inside an issue about something else.
// What the roles said in round 1, from the record: a call that ran only one role again shows them all.
export const roundOne = (ledger) => ({
  results: Object.fromEntries(Object.entries(ledger.proposals).map(([id, items]) => [id, { status: 'recorded', proposals: list(items).map(({ proposal_id, statement, ideas, changes }) => ({ proposal_id, statement, ideas, ...(list(changes).length ? { changes } : {}) })) }])),
  concerns: concernsOf(ledger).map(({ id, stance, opinion }) => ({ id, stance, opinion })),
});
export const concernsOf = (ledger) => list(ledger.ideas).flatMap((idea) => opinionsOn(ledger, idea.id)).filter((item) => item.stance !== 'support').map((item) => ({ id: `${item.role}:${item.idea}`, ...item }));

function buildIssues(issues, { seen, known, place, problems, ledger }) {
  return list(issues).map((issue) => {
    const id = issue?.issue_id;
    if (!/^ISS-\d{2,}$/.test(id ?? '') || seen.has(id)) problems.push(`${id}: issue_id must be a unique ISS-nn`);
    seen.add(id);
    for (const field of ['name', 'question']) if (!optional(issue?.[field])) problems.push(`${id}: ${field} is required`);
    const intents = list(issue?.intent_ids);
    if (!intents.length || intents.some((item) => !known.has(item))) problems.push(`${id}: intent_ids must name confirmed INT items`);
    for (const proposal of list(issue?.proposals)) place(proposal, id);
    // A role that supports a part has no concern to answer, and a concern brings its part of the idea with it.
    const raised = concernsOf(ledger);
    const concerns = list(issue?.concerns).map(squash).filter((item) => raised.some((concern) => concern.id === item));
    const ideas = [...new Set([...list(issue?.ideas).map(squash), ...concerns.map((item) => item.split(':')[1])])];
    const open = openIdeas(ledger).map((item) => item.id);
    if (!ideas.length || ideas.some((item) => !open.includes(item))) problems.push(`${id}: ideas must name the IDEA-nn it decides, of those not decided yet: ${open.join(', ')}`);
    const options = list(issue?.options);
    if (options.length < 2 || options.length > 3 || new Set(options.map((o) => o?.option_id)).size !== options.length) problems.push(`${id}: needs 2-3 options with distinct option_id`);
    for (const option of options) {
      for (const field of ['label', 'statement', 'gain', 'cost', 'risk', 'example']) if (!optional(option?.[field])) problems.push(`${id} ${option?.option_id}: ${field} is required`);
      if (list(option?.takes).some((item) => !ideas.includes(item))) problems.push(`${id} ${option?.option_id}: takes may name only ideas of this issue`);
    }
    const changes = changesOf(ledger, issue);
    if (changes.length && options.filter((o) => o?.keeps === true).length !== 1) problems.push(`${id}: it may change ${changes.join(', ')}; exactly one option keeps the current rule, with "keeps": true`);
    return { issue_id: id, name: squash(issue?.name), question: squash(issue?.question), intent_ids: intents, ideas, concerns, proposals: list(issue?.proposals), ...(changes.length ? { changes } : {}), options: options.map((o) => ({ option_id: o?.option_id, ...(o?.keeps === true ? { keeps: true } : {}), ...(list(o?.takes).length ? { takes: o.takes } : {}), label: squash(o?.label), statement: squash(o?.statement), example: squash(o?.example), gain: squash(o?.gain), cost: squash(o?.cost), risk: squash(o?.risk) })) };
  });
}

// A role sees in round 2 why its own proposal was left out and may object; the proposal then becomes an issue for the final round.
const leftOut = (ledger, persona) => ledger.not_discussed.filter((item) => list(ledger.proposals[persona]).some((entry) => entry.proposal_id === item.proposal_id));
export const objected = (ledger) => ledger.issues.length >= LIMITS.issues ? [] : ledger.replies.filter((reply) => reply.round === 2).flatMap((reply) => list(reply.objections)).filter((item) => !ledger.issues.some((issue) => issue.added && issue.proposals.includes(item.proposal_id)));
export function addIssues(ledger, { issues }) {
  if (!round2Done(ledger) || ledger.final_round) throw new Error('Issues are added after round 2 and before round 3');
  const raised = new Set(objected(ledger).map((item) => item.proposal_id));
  const problems = [];
  const placed = new Set();
  const place = (id, at) => { if (!raised.has(id)) problems.push(`${at}: ${id} was not objected to`); placed.add(id); };
  if (ledger.issues.length + list(issues).length > LIMITS.issues) problems.push(`at most ${LIMITS.issues} issues in all`);
  const built = buildIssues(issues, { seen: new Set([...list(ledger.carried), ...ledger.issues].map((issue) => issue.issue_id)), known: new Set(ledger.intent.items.map((item) => item.id)), place, problems, ledger });
  if (problems.length) throw new Error(problems.join('; '));
  return { ...ledger, issues: [...ledger.issues, ...built.map((issue) => ({ ...issue, added: true }))], not_discussed: ledger.not_discussed.filter((item) => !placed.has(item.proposal_id)) };
}

// ---- rounds 2 and 3 --------------------------------------------------------------------------------------------------------

const isAbsent = (ledger, persona, round) => list(ledger.absent).some((entry) => entry.persona_id === persona && entry.round === round);
const positionIn = (ledger, persona, issueId, round) => ledger.replies.find((r) => r.persona_id === persona && r.round === round)?.positions.find((p) => p.issue_id === issueId) ?? null;
export const finalPosition = (ledger, persona, issueId, upTo = 3) => (upTo >= 3 ? positionIn(ledger, persona, issueId, 3) : null) ?? positionIn(ledger, persona, issueId, 2);

// One rejection covers one issue for the whole discussion. Withdrawing it later does not give it back.
export function rejectionsUsed(ledger, persona) {
  return [...new Set(ledger.replies.filter((r) => r.persona_id === persona).flatMap((r) => r.positions).filter((p) => p.stance === 'reject' && !p.mandatory).map((p) => p.issue_id))];
}

export function classifyIssue(ledger, issue, upTo = 3) {
  const positions = ROLE_IDS.map((id) => finalPosition(ledger, id, issue.issue_id, upTo));
  const given = positions.filter(Boolean);
  const voiced = given.filter((p) => p.stance !== 'none');
  const has = (stance) => voiced.some((p) => p.stance === stance);
  if (voiced.some((p) => p.stance === 'reject' && p.mandatory)) return 'mandatory';
  if (has('reject')) return 'rejected';
  if (has('amend')) return 'amended';
  if (new Set(voiced.map((p) => p.option_id)).size > 1) return 'split';
  if (given.length < ROLE_IDS.length) return 'absent';
  if (!voiced.length) return 'none';
  return voiced.length === 1 ? 'single' : 'agreed';
}

const runsRound2 = (ledger, id) => ledger.issues.length > 0 || leftOut(ledger, id).length > 0;
const round2Done = (ledger) => ROLE_IDS.every((id) => !runsRound2(ledger, id) || ledger.replies.some((r) => r.persona_id === id && r.round === 2) || isAbsent(ledger, id, 2));
export const unsettledIssues = (ledger) => ledger.issues.filter((issue) => !issue.added && ['mandatory', 'rejected', 'amended', 'split'].includes(classifyIssue(ledger, issue, 2)));
const finalIssues = (ledger, persona) => [...unsettledIssues(ledger).filter((issue) => { const p = positionIn(ledger, persona, issue.issue_id, 2); return p && p.stance !== 'none'; }), ...ledger.issues.filter((issue) => issue.added)];

// Every amendment of round 2 becomes an option as its author wrote it.
export function openFinalRound(ledger) {
  if (!round2Done(ledger)) throw new Error('Round 3 starts after every role answered round 2');
  if (ledger.final_round) return ledger;
  if (objected(ledger).length) throw new Error(`Make an issue of each objected proposal first (issues --add true): ${objected(ledger).map((item) => `${item.proposal_id} — ${item.reason}`).join('; ')}`);
  for (const issue of unsettledIssues(ledger)) {
    for (const id of ROLE_IDS) {
      const position = positionIn(ledger, id, issue.issue_id, 2);
      if (position?.stance !== 'amend') continue;
      issue.options.push({ option_id: `O${issue.options.length + 1}`, ...(list(issue.options.find((o) => o.option_id === position.option_id)?.takes).length ? { takes: issue.options.find((o) => o.option_id === position.option_id).takes } : {}), label: `${roleName(id)} 수정안`, statement: position.amended_statement, example: `이 안대로면 ${position.amended_statement}`, gain: position.gain ?? '-', cost: position.concession ?? '-', risk: '-', amended_by: id });
    }
  }
  return Object.assign(ledger, { final_round: true });
}

export function roundInput(ledger, persona, round, card = null) {
  if (!ROLES[persona]) throw new Error(`${persona} is not a participant: ${ROLE_IDS.join(', ')}`);
  if (![1, 2, 3].includes(round)) throw new Error('Rounds are 1, 2 and 3');
  if (!intentConfirmed(ledger)) throw new Error(CONFIRM_FIRST);
  if (interviewOpen(ledger)) throw new Error('The interview with the user is not finished: go on with `interview`, or record the answer to its confirming question with `confirm`');
  const base = { round, persona_id: persona, ...(card ? { persona_card: card } : {}), intent: ledger.intent.items.map(({ id, kind, text, measure }) => ({ id, kind: INTENT_KINDS[kind], text, ...(measure ? { measure } : {}) })), ...(list(ledger.interview?.moments).length ? { experience: ledger.interview.moments.map(({ name, state, text }) => ({ moment: name, now: MOMENT_STATES[state], ...(text ? { text } : {}) })) } : {}), ...(carriedDecisions(ledger).length ? { decided: carriedRules(ledger) } : {}) };
  if (round === 1) return { ...base, request: ledger.request, ...(list(ledger.interview?.answers).length ? { user_said: ledger.interview.answers.map(({ asked, words }) => ({ ...(asked ? { asked } : {}), words })) } : {}), ...(ledger.sources ? { read: [...ledger.sources.documents, ...ledger.sources.attachments].map(({ path, file, sha }) => ({ path, file, ...(rulesOnly(ledger).has(readKey({ path, sha })) ? { part: 'rules' } : {}) })) } : {}), ideas: openIdeas(ledger), limits: { proposals: LIMITS.proposals } };
  const out = round === 2 ? leftOut(ledger, persona).map((item) => ({ proposal_id: item.proposal_id, statement: ledger.proposals[persona].find((entry) => entry.proposal_id === item.proposal_id).statement, why: item.why, settled_by: item.settled_by })) : [];
  if (!ledger.issues.length) return { ...base, issues: [], ...(out.length ? { left_out: out } : {}) };
  const issues = round === 2 ? ledger.issues : finalIssues(ledger, persona);
  return {
    ...base, ...(out.length ? { left_out: out } : {}), rejections_left: LIMITS.rejections - rejectionsUsed(ledger, persona).length,
    issues: issues.map(({ issue_id, name, question, intent_ids, ideas, proposals, changes, options }) => ({ issue_id, name, question, intent_ids, ...(changes ? { changes } : {}), options,
      // What the others said on this part of the idea: the role answers them, not an empty question.
      ...(round === 2 ? {
        said: list(ideas).flatMap((id) => opinionsOn(ledger, id).map((item) => ({ role: roleName(item.role), you: item.role === persona, about: ideaOf(ledger, id).name, stance: OPINIONS[item.stance], opinion: item.opinion }))),
        proposed: proposals.map((id) => [id, proposalOf(ledger, id)]).filter(([, item]) => item).map(([id, item]) => ({ ...(id.startsWith(`${persona}-`) ? { proposal_id: id } : {}), role: roleName(id.replace(/-\d+$/, '')), you: id.startsWith(`${persona}-`), statement: item.statement, reason: item.reason, ...(item.cost ? { cost: item.cost } : {}), ...(item.risk ? { risk: item.risk } : {}) })),
      } : {}),
      ...(round === 3 ? { round2: ROLE_IDS.map((id) => [id, positionIn(ledger, id, issue_id, 2)]).filter(([, p]) => p && p.stance !== 'none').map(([id, p]) => ({ role: roleName(id), you: id === persona, stance: p.stance, option_id: p.option_id, reason: p.reason, ...(p.release ? { release: p.release } : {}) })) } : {}) })),
  };
}

// Every problem at once.
export function validatePositions(ledger, persona, round, raw) {
  const reply = parseReply(raw);
  if (!reply || !Array.isArray(reply.positions)) return { ok: false, problems: ['reply must be one JSON object with a positions array'] };
  const asked = round === 2 ? ledger.issues : finalIssues(ledger, persona);
  const problems = [];
  const positions = [];
  const seen = new Set();
  for (const item of reply.positions) {
    const issue = asked.find((entry) => entry.issue_id === squash(item?.issue_id).toUpperCase());
    if (!issue) { problems.push(`unknown issue_id ${item?.issue_id}`); continue; }
    const id = issue.issue_id;
    if (seen.has(id)) { problems.push(`${id}: exactly one position per issue`); continue; }
    seen.add(id);
    const stance = squash(item.stance).toLowerCase();
    if (!STANCES[stance]) { problems.push(`${id}: stance must be one of ${Object.keys(STANCES).join(', ')}`); continue; }
    const wanted = optional(item.option_id)?.toUpperCase() ?? null;
    const option = issue.options.find((o) => o.option_id.toUpperCase() === wanted);
    if (wanted && !option) problems.push(`${id}: unknown option_id ${item.option_id}`);
    if (stance === 'agree' && !option) problems.push(`${id}: agree needs an option_id`);
    const position = { issue_id: id, stance, option_id: stance === 'none' ? null : option?.option_id ?? null };
    const need = (field, why) => { const value = optional(item[field]); if (!value) problems.push(`${id}: ${why} needs ${field}`); else position[field] = value; };
    need('reason', STANCES[stance]);
    if (stance === 'amend') need('amended_statement', 'amend');
    if (stance === 'reject') { need('harm', 'reject'); need('release', 'reject'); }
    if (round === 3 && ['agree', 'amend'].includes(stance)) { need('gain', 'the final round'); need('concession', 'the final round'); }
    if (stance === 'reject' && item.mandatory) {
      const { name, clause, url } = item.mandatory;
      if (persona !== 'LENS-SECURITY') problems.push(`${id}: only LENS-SECURITY may report a mandatory standard`);
      else if (!optional(name) || !optional(clause) || !official(url)) problems.push(`${id}: mandatory needs name, clause and the https link of the official text; without them use an ordinary rejection`);
      else position.mandatory = { name: squash(name), clause: squash(clause), url: squash(url) };
    }
    positions.push(position);
  }
  for (const issue of asked) if (!seen.has(issue.issue_id)) problems.push(`${issue.issue_id}: position is missing`);
  const used = new Set(rejectionsUsed(ledger, persona));
  const fresh = positions.filter((p) => p.stance === 'reject' && !p.mandatory && !used.has(p.issue_id));
  const left = LIMITS.rejections - used.size;
  if (fresh.length > left) problems.push(`${fresh.map((p) => p.issue_id).join(', ')}: ${fresh.length} new rejections but ${left} left; keep the most important and use amend or none for the rest`);
  // An objection is an addition: one that cannot become an issue is kept as words of the summary.
  const objections = [], words = [];
  for (const item of list(reply.objections)) {
    const reason = squash(item?.reason);
    const number = squash(item?.proposal_id).match(new RegExp(`${persona}-0*(\\d+)$`))?.[1];
    const own = round === 2 && list(ledger.proposals[persona]).find((entry) => entry.proposal_id === `${persona}-${number}`);
    if (own && reason && objections.length < LIMITS.objections && !objections.some((entry) => entry.proposal_id === own.proposal_id)) objections.push({ proposal_id: own.proposal_id, reason });
    else if (reason) words.push(reason);
  }
  if (!optional(reply.summary)) problems.push('summary is required: your overall position in one or two sentences');
  const result = (kept) => ({ persona_id: persona, round, summary: [squash(reply.summary), ...words].filter(Boolean).join(' '), positions: kept, ...(objections.length ? { objections } : {}) });
  const readable = positions.filter((p) => !problems.some((text) => text.split(':')[0].split(', ').includes(p.issue_id)));
  return problems.length ? { ok: false, problems, ...(readable.length ? { partial: { reply: result(readable) } } : {}) } : { ok: true, problems, reply: result(positions) };
}

// First failure: every problem goes back to the same agent. Second failure: what can be read is kept; only a role with nothing readable is absent.
export function recordReply(ledger, persona, round, raw) {
  if (!ROLES[persona]) throw new Error(`${persona} is not a participant`);
  let result = round === 1 ? validateProposals(ledger, persona, raw) : validatePositions(ledger, persona, round, raw);
  if (!result.ok) {
    const key = `${persona}:${round}`;
    ledger.failures[key] = (ledger.failures[key] || 0) + 1;
    if (ledger.failures[key] < 2) return { status: 'retry', problems: result.problems };
    if (!result.partial) {
      if (!isAbsent(ledger, persona, round)) ledger.absent.push({ persona_id: persona, round });
      return { status: 'absent', problems: result.problems };
    }
    result = { ...result.partial, problems: result.problems };
  }
  const unread = result.problems.length ? { not_read: result.problems } : {};
  ledger.absent = ledger.absent.filter((entry) => entry.persona_id !== persona || entry.round !== round);
  if (round === 1) {
    if (ledger.issues.length) throw new Error('The issue list is already made; round 1 is closed');
    ledger.proposals[persona] = result.kept.map((item, index) => ({ proposal_id: `${persona}-${index + 1}`, ...item }));
    ledger.opinions = { ...ledger.opinions, [persona]: result.opinions };
    ledger.extras = [...ledger.extras.filter((item) => item.persona_id !== persona), ...result.extras];
    return { status: 'recorded', proposals: ledger.proposals[persona].map(({ proposal_id, statement }) => ({ proposal_id, statement })), extras: result.extras.length, ...unread };
  }
  if (round === 2 && ledger.final_round) throw new Error('Round 3 has started; round 2 is closed');
  ledger.replies = [...ledger.replies.filter((r) => r.persona_id !== persona || r.round !== round), result.reply];
  return { status: 'recorded', rejections_used: rejectionsUsed(ledger, persona).length, ...unread };
}

// How many roles still owe a message this round, and how many unread messages have arrived. Used to wait once for all of them.
export function owes(ledger, id, round) {
  const done = () => isAbsent(ledger, id, round) || (round === 1 ? Boolean(ledger.proposals[id]) : ledger.replies.some((r) => r.persona_id === id && r.round === round));
  const asked = () => round === 1 || (round === 2 ? runsRound2(ledger, id) : finalIssues(ledger, id).length > 0);
  return asked() && !done();
}
export function awaited(ledger, round, stops) {
  const seen = new Set(list(ledger.seen));
  const owing = ROLE_IDS.filter((id) => owes(ledger, id, round)).length;
  return { owing, arrived: new Set(stops.filter((stop) => !seen.has(keyOf(stop.result))).map((stop) => stop.agent_id)).size };
}

// Reads the roles' own final messages from the execution's subagent record, so nobody copies them. `stops`: [{agent_id, result}], oldest first.
export function collectReplies(ledger, round, stops) {
  const field = round === 1 ? 'proposals' : 'positions';
  const seen = new Set(list(ledger.seen));
  const latest = new Map();
  const unreadable = [];
  for (const stop of stops) {
    const reply = parseReply(stop.result);
    if (!reply) { if (!seen.has(keyOf(stop.result))) unreadable.push(stop.agent_id); continue; }
    if (ROLES[reply.persona_id] && Array.isArray(reply[field]) && (round === 1 || Number(reply.round) === round)) latest.set(reply.persona_id, stop);
  }
  const results = {};
  for (const [persona, stop] of latest) {
    const key = keyOf(stop.result);
    if (seen.has(key)) continue;
    results[persona] = { agent_id: stop.agent_id, ...recordReply(ledger, persona, round, stop.result) };
    seen.add(key);
  }
  ledger.seen = [...seen];
  return { round, results, missing: openRounds(ledger), ...(unreadable.length ? { unreadable } : {}) };
}
const keyOf = (text) => createHash('sha256').update(String(text)).digest('hex').slice(0, 16);

// What is still missing before the user can decide.
export function openRounds(ledger) {
  const missing = [];
  for (const id of ROLE_IDS) {
    if (!ledger.proposals[id] && !isAbsent(ledger, id, 1)) missing.push(`${id}: 1라운드`);
    if (!runsRound2(ledger, id)) continue;
    if (!ledger.replies.some((r) => r.persona_id === id && r.round === 2) && !isAbsent(ledger, id, 2)) missing.push(`${id}: 2라운드`);
    else if (round2Done(ledger) && finalIssues(ledger, id).length && !ledger.replies.some((r) => r.persona_id === id && r.round === 3) && !isAbsent(ledger, id, 3)) missing.push(`${id}: 3라운드`);
  }
  if (!ledger.final_round && round2Done(ledger) && objected(ledger).length) missing.push(`이의가 있어 쟁점으로 올려야 하는 제안 ${objected(ledger).map((item) => item.proposal_id).join(', ')}`);
  const placed = new Set([...ledger.issues.flatMap((issue) => issue.proposals), ...ledger.not_discussed.map((item) => item.proposal_id)]);
  const lost = proposalIds(ledger).filter((id) => !placed.has(id));
  if (lost.length) missing.push(`쟁점으로 정리하지 않은 제안 ${lost.join(', ')}`);
  return missing;
}

// ---- decisions and the intent check ----------------------------------------------------------------------------------------

const USER_RULE = 'USER';
export function recordDecisions(ledger, decisions) {
  const problems = [];
  if (!list(decisions).length) throw new Error('decisions is empty: give {"decisions": [{"issue_id", …}]}');
  for (const item of list(decisions)) {
    // A decision of an earlier discussion is decided already: the user may detail or change it, without a new discussion.
    const issue = issueOf(ledger, item?.issue_id) ?? carriedDecisions(ledger).find((entry) => entry.issue_id === item?.issue_id);
    if (!issue) { problems.push(`unknown issue_id ${item?.issue_id}`); continue; }
    // A later answer that only details a decision is kept beside it: the choice and its source stay.
    if (item.adds === true) {
      // Put beside an old decision, a new wish would look decided, and no role would discuss how to meet it.
      if (interviewOpen(ledger)) { problems.push(`${item.issue_id}: the interview is open, so what the user says goes into its moments and items with \`interview\`, not into a decision`); continue; }
      if (!issue.decision) problems.push(`${item.issue_id}: adds needs a recorded decision`);
      if (!optional(item.text)) problems.push(`${item.issue_id}: text (the chosen option's label and effect, or the user's own words) is required`);
      if (!optional(item.source)) problems.push(`${item.issue_id}: source (the answer's <execution-id>:<n>) is required`);
      if (issue.decision) issue.decision.details = [...list(issue.decision.details).filter((entry) => entry.source !== squash(item.source)), { text: optional(item.text), source: squash(item.source) }];
      continue;
    }
    // Words that were put beside a decision they do not belong to are taken out by the source they were recorded with.
    if (item.drops !== undefined) {
      const kept = list(issue.decision?.details).filter((entry) => entry.source !== squash(item.drops));
      if (kept.length === list(issue.decision?.details).length) problems.push(`${item.issue_id}: drops names no added words of this decision; they are from ${list(issue.decision?.details).map((entry) => entry.source).join(', ') || 'nowhere'}`);
      else issue.decision.details = kept;
      continue;
    }
    // The user changed the decided rule in their own words: the rule as it now reads takes the place of the old one, so no text says both.
    if (item.rule !== undefined) {
      if (!issue.decision) problems.push(`${item.issue_id}: rule needs a recorded decision`);
      for (const field of ['rule', 'text']) if (!optional(item[field])) problems.push(`${item.issue_id}: ${field} is required (rule: the whole decided rule as it now reads; text: the user's own words)`);
      if (!optional(item.source)) problems.push(`${item.issue_id}: source (the answer's <execution-id>:<n>, or <execution-id>:feedback for an instruction) is required`);
      if (issue.decision && optional(item.rule)) {
        issue.options = [...issue.options.filter((o) => o.option_id !== USER_RULE), { option_id: USER_RULE, label: '사용자가 바꾼 규칙', statement: squash(item.rule), example: '-', gain: '-', cost: '-', risk: '-' }];
        issue.decision = { option_id: USER_RULE, text: optional(item.text), source: squash(item.source) };
      }
      continue;
    }
    const option = issue.options.find((o) => o.option_id === item.option_id);
    if (item.option_id && !option) problems.push(`${item.issue_id}: unknown option_id ${item.option_id}`);
    if (!option && !optional(item.text)) problems.push(`${item.issue_id}: give option_id, or text with the user's own words`);
    if (!optional(item.source)) problems.push(`${item.issue_id}: source (the answer's <execution-id>:<n>) is required`);
    issue.decision = { option_id: option?.option_id ?? null, text: optional(item.text), source: squash(item.source) };
  }
  if (problems.length) throw new Error(problems.join('; '));
  ledger.checks = []; // a check judges one set of decisions
  return ledger;
}

export const decisionText = (issue) => {
  if (!issue.decision) return '대기';
  const option = issue.options.find((o) => o.option_id === issue.decision.option_id);
  return [option ? `${option.option_id} ${option.statement}` : null, issue.decision.text ? `사용자 문구: "${issue.decision.text}"` : null, ...list(issue.decision.details).map((entry) => `이어서 정한 것: ${entry.text}`)].filter(Boolean).join(' — ');
};

// One line for each thing the user decided, for showing the result without opening the document.
export const decisionLines = (ledger) => [...carriedDecisions(ledger), ...ledger.issues].filter((issue) => issue.decision).map((issue) => {
  const option = issue.options.find((o) => o.option_id === issue.decision.option_id);
  return `- ${issue.issue_id} ${issue.name}: ${[squash(option?.statement ?? issue.decision.text).split(/(?<=[.다])\s/)[0], ...list(issue.decision.details).map((entry) => `이어서 정한 것: ${entry.text}`)].join(' — ')}`;
});

export const checkInput = (ledger) => ({
  mode: 'intent-check', request: ledger.request, ...(ledger.intent.answers ? { user_answers: ledger.intent.answers } : {}), intent: ledger.intent.items.map(({ id, kind, text, measure }) => ({ id, kind: INTENT_KINDS[kind], text, ...(measure ? { measure } : {}) })),
  decisions: [...carriedDecisions(ledger), ...ledger.issues].map((issue) => ({ issue_id: issue.issue_id, name: issue.name, ...(issue.changes && !issue.options.find((o) => o.option_id === issue.decision?.option_id)?.keeps ? { changes: issue.changes } : {}), decision: decisionText(issue) })),
});

// The user decided after confirming the intent, so a decision that details or limits an intent item is the user's newer word.
// Only words that arrived nowhere, or a decision that says the opposite, go back to the user.
const differs = (check) => ['missing', 'conflict'].includes(check.result) && !check.accepted_by;

export function recordCheck(ledger, raw) {
  const reply = parseReply(raw);
  if (!reply || !Array.isArray(reply.checks)) return { status: 'retry', problems: ['reply must be one JSON object with a checks array'] };
  const problems = [];
  const ids = ledger.intent.items.map((item) => item.id);
  const checks = reply.checks.map((item) => ({ intent_id: squash(item?.intent_id).toUpperCase(), result: squash(item?.result).toLowerCase(), by: list(item?.by).map(squash).filter(Boolean), what: optional(item?.what) }));
  for (const item of checks) {
    if (!ids.includes(item.intent_id)) problems.push(`unknown intent_id ${item.intent_id}`);
    else if (!CHECK_RESULTS[item.result]) problems.push(`${item.intent_id}: result must be one of ${Object.keys(CHECK_RESULTS).join(', ')}`);
    else if (item.result !== 'reflected' && !item.what) problems.push(`${item.intent_id}: what is required`);
  }
  for (const id of ids) if (checks.filter((item) => item.intent_id === id).length !== 1) problems.push(`${id}: exactly one check is required`);
  if (problems.length) return { status: 'retry', problems };
  // The user made these decisions knowing this item, and an earlier check compared the same two: a checker who reads them otherwise now is no new question.
  const carried = new Map(carriedDecisions(ledger).map((issue) => [issue.issue_id, issue]));
  for (const check of checks) {
    const text = ledger.intent.items.find((item) => item.id === check.intent_id).text;
    if (check.result === 'conflict' && check.by.length && check.by.every((id) => carried.has(id)) && ledger.checked?.[check.intent_id] === text) {
      const { decision } = carried.get(check.by.at(-1));
      check.accepted_by = list(decision.details).at(-1)?.source ?? decision.source;
    }
  }
  ledger.checks = checks;
  return { status: 'recorded', open: checks.filter(differs) };
}

// The user keeps a difference on purpose: `accepted` maps INT ids to the answer that said so.
export function acceptDifferences(ledger, accepted) {
  for (const [id, source] of Object.entries(accepted ?? {})) {
    const check = ledger.checks.find((item) => item.intent_id === id);
    if (!check || !optional(source)) throw new Error(`${id}: no recorded check, or no answer id`);
    check.accepted_by = squash(source);
  }
  return ledger;
}

// ---- document --------------------------------------------------------------------------------------------------------------

const stanceLine = (position) => `${STANCES[position.stance]}${position.option_id ? ` ${position.option_id}` : ''}`;

function decisionSection(ledger) {
  const shown = [...carriedDecisions(ledger), ...ledger.issues];
  if (!shown.length) return '없음 — 토의할 쟁점이 없다.';
  return shown.map((issue) => {
    const chosen = issue.decision?.option_id;
    // A decided issue keeps what was decided; the options not taken are named, not explained again.
    const rejected = issue.options.filter((o) => o.option_id !== chosen && !(o.amended_by && chosen)).map((o) => `${o.option_id} ${o.label}`);
    const rows = issue.options.map((o) => `| ${[o.option_id, `${o.keeps ? '지금 그대로: ' : ''}${o.statement}${o.amended_by ? ` (${roleName(o.amended_by)}의 수정안)` : ''}`, o.gain, o.cost, o.risk].map(cell).join(' | ')} |`);
    return [`### ${issue.issue_id} ${issue.name}`, '', `**결정**: ${decisionText(issue)}`, '', `- 물은 것: ${issue.question}`, `- 의견: ${issue.by ?? opinionLine(ledger, issue)}`, `- 관련 의도: ${issue.intent_ids.join(', ')}`,
      ...(issue.changes ? [`- 바꿀 수 있는 기존 결정: ${issue.changes.join(', ')}`] : []), ...(issue.decision ? [`- 출처: ${[issue.decision.source, ...list(issue.decision.details).map((entry) => entry.source)].join(', ')}`] : []), ...(issue.decision ? (rejected.length ? [`- 고르지 않은 안: ${rejected.join(' / ')}`] : []) : ['', '| 선택지 | 제안 | 얻는 것 | 비용 | 위험 |', '|---|---|---|---|---|', ...rows])].join('\n');
  }).join('\n\n');
}

function positionSection(ledger) {
  return ROLE_IDS.map((id) => {
    const replies = ledger.replies.filter((r) => r.persona_id === id).sort((a, b) => b.round - a.round);
    const lines = [`### ${roleName(id)}`, '', `**최종 입장**: ${replies[0]?.summary ?? (ledger.issues.length ? '불참 — 두 번 연속 형식에 맞는 답을 내지 못했다.' : '쟁점으로 다툰 의견이 없다.')}`, ''];
    const outside = [];
    if (replies.length) lines.push(`- 거부 사용: ${rejectionsUsed(ledger, id).length}/${LIMITS.rejections}회`);
    for (const issue of ledger.issues) {
      const p = finalPosition(ledger, id, issue.issue_id);
      if (!p) { lines.push(`- ${issue.issue_id} ${issue.name}: 불참`); continue; }
      if (p.stance === 'none') { outside.push(issue.issue_id); continue; }
      lines.push(`- ${issue.issue_id} ${issue.name}: **${stanceLine(p)}** — ${p.reason}`);
      if (p.amended_statement) lines.push(`  - 수정안: ${p.amended_statement}`);
      if (p.harm) lines.push(`  - 예상 피해: ${p.harm}`);
      if (p.release) lines.push(`  - 거부를 푸는 조건: ${p.release}`);
      if (p.mandatory) lines.push(`  - 필수 표준: [${p.mandatory.name} ${p.mandatory.clause}](${p.mandatory.url})`);
      if (p.gain) lines.push(`  - 얻는 것: ${p.gain}`);
      if (p.concession) lines.push(`  - 양보하는 것: ${p.concession}`);
      lines.push(`  - 사용자 결정: ${issue.decision ? issue.decision.option_id ?? '사용자가 직접 정함' : '대기'}`);
    }
    if (outside.length) lines.push(`- 이 역할과 관계없는 쟁점: ${outside.join(', ')}`);
    const standards = list(ledger.proposals[id]).filter((item) => item.standard);
    if (standards.length) lines.push('', '**제시한 표준**', '', ...standards.map((item) => `- [${item.standard.name}](${item.standard.url})${item.standard.level ? `, 적용 강도 ${item.standard.level}` : ''}: ${item.statement}`));
    return lines.join('\n');
  }).join('\n\n');
}

function intentSection(ledger) {
  return ['| INT | 구분 | 내용 | 근거 |', '|---|---|---|---|', ...ledger.intent.items.map((item) => `| ${[item.id, INTENT_KINDS[item.kind], item.measure ? `${item.text} (확인: ${item.measure})` : item.text, item.unknown ? '사용자에게 확인' : item.source].map(cell).join(' | ')} |`), '',
    `- 사용자 확인: ${ledger.intent.confirmed_by ?? '대기'}`].join('\n') + momentTable(ledger) + ideaTable(ledger);
}

// The walk of the interview, so that a moment left out of this work is seen as left out.
function momentTable(ledger) {
  const moments = list(ledger.interview?.moments);
  return moments.length ? ['', '', '### 쓰는 사람이 겪는 일', '', '| 순서 | 자리 | 이번 작업 | 내용 | 근거 |', '|---|---|---|---|---|', ...moments.map((item, index) => `| ${[index + 1, item.name, MOMENT_STATES[item.state], item.text, item.source ?? list(item.settled).map((rule) => rule.rule).join(', ')].map(cell).join(' | ')} |`)].join('\n') : '';
}

function checkSection(ledger) {
  if (!ledger.checks.length) return '대기 — 사용자 결정 뒤에 확인한다.';
  return ['| INT | 결과 | 반영한 곳 | 달라진 점 |', '|---|---|---|---|', ...ledger.checks.map((item) => `| ${[item.intent_id, CHECK_RESULTS[item.result], item.by.join(', '), item.what && item.accepted_by ? `${item.what} (사용자 수용: ${item.accepted_by})` : item.what].map(cell).join(' | ')} |`)].join('\n');
}

function extraSection(ledger) {
  const lines = ledger.extras.map((item) => `- ${roleName(item.persona_id)}: ${item.statement} — ${item.reason}`);
  const statement = (id) => ROLE_IDS.flatMap((role) => list(ledger.proposals[role])).find((item) => item.proposal_id === id)?.statement ?? id;
  const rest = ledger.not_discussed.map((item) => `- ${roleName(item.proposal_id.replace(/-\d+$/, ''))}: ${statement(item.proposal_id)} — ${item.why}${item.settled_by ? ` (이미 결정: ${item.settled_by})` : ''}`);
  return [lines.length ? `요청 범위 밖이라 제외했다. 넣으려면 새로 요청한다.\n\n${lines.join('\n')}` : '없음 — 요청 범위를 넓히는 제안이 없다.', ...(rest.length ? [`### 토의하지 않은 제안\n\n${rest.join('\n')}`] : [])].join('\n\n');
}

// Every part of the idea, what each role said on it and where it is decided, so a part nobody looked at is visible.
function ideaTable(ledger) {
  if (!list(ledger.ideas).length) return '';
  const lines = (items) => (items.length ? items.join('<br>').replace(/\|/g, '\\|') : '없음');
  const where = (id) => [...ledger.issues.filter((issue) => list(issue.ideas).includes(id)).map((issue) => issue.issue_id), ...list(ledger.concerns_settled).filter((item) => item.concern.endsWith(`:${id}`)).map((item) => `이미 결정: ${item.settled_by} — ${item.why}`)];
  const carried = new Set(carriedDecisions(ledger).map((issue) => issue.issue_id));
  const rules = (item) => list(item.settled).filter((rule) => !carried.has(rule.rule));
  const earlier = (item) => list(item.settled).filter((rule) => carried.has(rule.rule)).map((rule) => rule.rule);
  const rows = ledger.ideas.map((item) => `| ${item.id} ${cell(item.name)}${item.offered ? ' (자료의 제안)' : ''} | ${lines(rules(item).map((rule) => `${rule.rule} ${squash(rule.text)}`))} | ${lines(opinionsOn(ledger, item.id).map((view) => `${roleName(view.role)}: **${OPINIONS[view.stance]}** — ${view.opinion}`).concat(!opinionsOn(ledger, item.id).length && (item.discussed || earlier(item).length) ? ['앞선 토의에서 다룸'] : []))} | ${lines([...where(item.id), ...earlier(item)])} |`);
  const left = list(ledger.topics_left_out).map((item) => `- ${item.topic}${item.source ? ` (${item.source})` : ''} — ${item.why}`);
  return `\n\n### 아이디어별 의견\n\n| 아이디어 | 지금 있는 규칙 | 역할의 의견 | 결정하는 곳 |\n|---|---|---|---|\n${rows.join('\n')}\n\n### 첨부 자료에서 토의하지 않은 주제\n\n${left.join('\n') || '없음'}`;
}

export function renderSections(ledger) {
  const body = { '사용자 결정': decisionSection, '역할별 최종 입장': positionSection, '사용자 의도': intentSection, '의도 대조': checkSection, '추가 제안': extraSection };
  return SECTIONS.map((name) => `## ${name}\n\n${body[name](ledger)}`).join('\n\n');
}

const STATE_LINE = /^(- 상태:[ \t]*).*$/m;
const settledLedger = (ledger) => intentConfirmed(ledger) && !openRounds(ledger).length && ledger.issues.every((issue) => issue.decision) && ledger.checks.length > 0 && !ledger.checks.some(differs);

// A document of the earlier format has numbered sections of its own. What the user settled there stays (requested features, open facts, adopted
// rules); its participants, dropped candidates, conflicts and notes describe a discussion that this one replaced.
function requestSection(parts, ledger) {
  const text = parts.join('');
  const tables = text.split(/\n(?!\|)/).map((block) => block.trim()).filter((block) => block.startsWith('|')).map((block) => block.split('\n'));
  const table = (...columns) => tables.find((rows) => columns.every((column) => rows[0].split('|').some((entry) => entry.trim() === column)));
  const adopted = table('CAND', '내용', '결정');
  const at = adopted ? adopted[0].split('|').findIndex((entry) => entry.trim() === '결정') : -1;
  const rules = adopted ? adopted.filter((row, index) => index < 2 || /^채택/.test((row.match(/(?:\\\||[^|])*(?:\||$)/g)?.[at] ?? '').replace(/\|$/, '').trim())) : [];
  const verdict = text.match(/^- (?:판정|사유|근거):.*$/gm) ?? [];
  const scenario = settledLedger(ledger) && !/\|\s*미정\s*\|/.test(text) ? null : text.match(/^\s*[-*]\s*추천 조합 시나리오\s*:.*$/m)?.[0]; // it belongs to questions still open
  const section = (title, rows) => (rows?.length > 2 ? [`### ${title}`, '', ...rows, ''] : []);
  return ['## 요청과 범위', '', ...(text.match(/^>.*$/gm) ?? String(ledger.request).trim().split('\n').map((line) => `> ${line}`)), '', ...verdict, '', '### 참여자', '', '| ID | 구분 | 역할 | 실행 | 선택 근거 |', '|---|---|---|---|---|',
    '| REQUESTER | 요청자 | 요청자 | 최종 결정 | 모든 결정을 내린다 |', ...ROLE_IDS.map((id) => `| ${id} | 토의 역할 | ${roleName(id)} | 실행 | 고정 역할 |`), '',
    ...section('요청 기능', table('요청 기능', '요청 문구')), ...section('미확정 사실', table('ID', '사실', '처리')), ...section('앞서 채택한 규칙', rules), ...(scenario ? [scenario.trim()] : [])].join('\n').trim();
}

// Replaces the sections this file owns and leaves the rest of the document as it is.
export function writeSections(document, ledger) {
  const kept = String(document ?? '').split(/^(?=## )/m).filter((part) => !SECTIONS.some((name) => part.split('\n', 1)[0].trim() === `## ${name}`));
  const head = kept.length && !kept[0].startsWith('## ') ? kept.shift() : '# Stakeholder 토의 결과\n\n';
  const own = kept.some((part) => /^## \d+\. /.test(part)) ? requestSection(kept, ledger) : kept.join('').trim();
  return `${head.trimEnd().replace(STATE_LINE, `$1${settledLedger(ledger) ? '확정' : '결정 대기'}`)}\n\n${renderSections(ledger)}\n\n${own}`.trimEnd() + '\n';
}

export const hasSections = (text) => SECTIONS.every((name) => new RegExp(`^## ${name}[ \\t]*$`, 'm').test(String(text ?? '')));

// ---- questions and the gate ------------------------------------------------------------------------------------------------

export function questionPlan(ledger) {
  const item = (issue) => ({ issue_id: issue.issue_id, name: issue.name, question: issue.question, class: CLASSES[classifyIssue(ledger, issue)], intent_ids: issue.intent_ids, ...(issue.changes ? { changes: issue.changes } : {}), options: issue.options.map(({ option_id, label, statement, keeps }) => ({ option_id, label, statement, ...(keeps ? { keeps } : {}) })),
    positions: ROLE_IDS.map((id) => { const p = finalPosition(ledger, id, issue.issue_id); return p && p.stance !== 'none' ? `${roleName(id)}(${id}): ${stanceLine(p)} — ${p.reason}` : null; }).filter(Boolean) });
  const open = ledger.issues.filter((issue) => !issue.decision);
  const agreed = open.filter((issue) => classifyIssue(ledger, issue) === 'agreed');
  return { bundle: agreed.map(item), individual: open.filter((issue) => !agreed.includes(issue)).map(item) };
}

const ASK_AGAIN = 'Run `ask --execution-id <id> --input <file>` (discussion rules, section 4): code writes the questions on the issues and the runner adds them to your submission. Then submit again';
const QUESTION_REF = /[A-Za-z][A-Za-z0-9_-]*:(?:\d+|feedback)\b/g;
const titleOf = (question) => String(question?.title ?? question?.question ?? '');
const named = (question, pattern) => titleOf(question).match(pattern) ?? [];

// `recorded(id)`: the answered question of that id, or null. `published`: the earlier version of the document already had the sections.
export function checkDiscussion({ ledger = null, analysis = '', status, required = false, published = false, questions = null, recorded = null }) {
  const errors = [];
  const error = (code, message, fix = 'Use the harness-stakeholder-discussion.mjs command (discussion rules), never an edit by hand; then run `write` and submit again') => errors.push({ code, message, fix });
  if (!ledger) {
    if (required && !(published && hasSections(analysis))) error('DISCUSSION_MISSING', '토의 기록이 없습니다. `harness-stakeholder-discussion.mjs start`로 의도를 기록하고 네 역할의 토의를 진행하세요.');
    return errors;
  }
  if (!String(analysis).includes(renderSections(ledger))) error('DISCUSSION_STALE', '문서의 토의 절이 토의 기록과 다릅니다. 손으로 고치지 말고 `harness-stakeholder-discussion.mjs write`로 다시 쓰세요.');
  if (interviewOpen(ledger)) {
    if (status === 'completed') error('INTERVIEW_OPEN', '사용자 인터뷰가 끝나지 않았습니다.', 'Go on with `interview`, or record the answer to its last question with `confirm`');
    return errors;
  }
  const answered = (source) => !recorded || (String(source).match(QUESTION_REF) ?? []).map((ref) => recorded(ref)).filter(Boolean);
  if (!intentConfirmed(ledger)) {
    if (status === 'completed') error('INTENT_UNCONFIRMED', '사용자가 의도를 확인하지 않았습니다.');
    if (status === 'action_required' && !toConfirm(ledger).length) error('INTENT_ASKED_AGAIN', '사용자가 이미 확인한 의도입니다. 다시 묻지 마세요.', 'Run `confirm --execution-id <id>` with source "earlier", empty changes and `handled` for the instruction, then go on with round 1');
    else if (status === 'action_required' && questions) {
      const asks = toConfirm(ledger);
      if (ledger.intent.items.some((item) => asks.includes(item.id) && !item.unknown) && !questions.some((question) => titleOf(question).includes(INTENT_QUESTION))) error('QUESTION_MISSING', `의도를 확인하는 질문이 없습니다(제목에 "${INTENT_QUESTION}").`);
      for (const item of ledger.intent.items.filter((entry) => entry.unknown)) if (!questions.some((question) => named(question, /INT-\d+/g).includes(item.id))) error('QUESTION_MISSING', `${item.id}: 모르는 의도를 묻는 질문이 없습니다(제목에 ${item.id}).`);
    }
    return errors;
  }
  const intentAnswer = answered(ledger.intent.confirmed_by);
  if (intentAnswer !== true && !intentAnswer.length) error('INTENT_UNCONFIRMED', '의도 확인의 출처가 기록된 답변을 가리키지 않습니다.', 'Run `confirm --execution-id <id>` again with a valid `source` (its error lists them), empty `changes` and a `why` for each input in `handled`; the discussion is kept. Then run `write` and submit again');
  const missing = openRounds(ledger);
  if (missing.length) { error('ROUND_MISSING', `토의가 끝나지 않았습니다: ${missing.join('; ')}.`); return errors; }
  const { bundle, individual } = questionPlan(ledger);
  if (status === 'action_required' && questions) {
    const titles = questions.map((question) => new Set(named(question, /ISS-\d+/g)));
    for (const { issue_id } of individual) if (!titles.some((ids) => ids.size === 1 && ids.has(issue_id))) error('QUESTION_MISSING', `${issue_id}: 이 쟁점만 묻는 질문이 없습니다(제목에 ${issue_id}).`, ASK_AGAIN);
    if (bundle.length && !titles.some((ids) => bundle.every(({ issue_id }) => ids.has(issue_id)))) bundle.some(({ issue_id }) => !titles.some((ids) => ids.size === 1 && ids.has(issue_id))) && error('QUESTION_MISSING', `${bundle.map((item) => item.issue_id).join(', ')}: 합의한 쟁점을 모두 제목에 담은 묶음 질문 하나가 없습니다.`, ASK_AGAIN);
  }
  if (status !== 'completed') return errors;
  for (const issue of [...carriedDecisions(ledger), ...ledger.issues]) {
    if (!issue.decision) { error('ISSUE_UNDECIDED', `${issue.issue_id}: 사용자 결정이 없습니다.`); continue; }
    const found = answered(issue.decision.source);
    if (found !== true && !found.some((entry) => !entry.question || named(entry.question, /ISS-\d+/g).includes(issue.issue_id))) error('ISSUE_UNDECIDED', `${issue.issue_id}: 결정 출처가 이 쟁점을 물은 답변(<execution-id>:<n>)이 아닙니다.`);
    for (const { source } of list(issue.decision.details)) if (answered(source) !== true && !answered(source).length) error('ISSUE_UNDECIDED', `${issue.issue_id}: 이어서 정한 내용의 출처 ${source}가 기록된 답변을 가리키지 않습니다.`);
  }
  if (!ledger.checks.length) error('INTENT_CHECK_MISSING', '결정을 사용자 의도와 대조하지 않았습니다.');
  for (const item of ledger.checks.filter(differs)) error('INTENT_DRIFT', `${item.intent_id}: ${CHECK_RESULTS[item.result]} — ${item.what}. 차이를 받아들일지 결정을 바꿀지 사용자에게 물으세요.`);
  return errors;
}

// ---- ledger file -----------------------------------------------------------------------------------------------------------

export const readLedger = async (path) => { try { return JSON.parse(await readFile(path, 'utf8')); } catch (error) { if (error.code === 'ENOENT') return null; throw error; } };

// Replies of parallel roles arrive together: one writer at a time.
export async function updateLedger(path, change) {
  await mkdir(dirname(path), { recursive: true });
  const lock = `${path}.lock`;
  for (let attempt = 0; ; attempt += 1) {
    try { await mkdir(lock); break; } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      if (attempt > 100) throw new Error(`${lock} is held by another command; remove it when none is running`);
      await new Promise((done) => setTimeout(done, 50));
    }
  }
  try {
    const { ledger, output } = await change(await readLedger(path));
    await writeFile(path, `${JSON.stringify(ledger, null, 2)}\n`);
    return output;
  } finally { await rm(lock, { recursive: true, force: true }); }
}
