// The domain model made out of a confirmed event storming result, one activity at a time. The worker groups the rule lines and names the
// groups last; this file numbers what it has to place, refuses a model that loses something, and writes the tables of the design from it.
import { createHash } from 'node:crypto';
import { ruleLines, toldFlows } from '../stakeholders/event-storming.mjs';
import { CONTEXT_DESIGN_MARKER } from './domain-model-gate.mjs';

export const MODEL_KINDS = { aggregate: 'Aggregate', entity: 'Entity', value: 'Value Object', service: 'Domain Service', enum: '상태·종류 값', outside: '외부 시스템' };
const KINDS = { aggregate: 'Entity', entity: 'Entity', value: 'Value Object', service: 'Domain Service', enum: 'Value Object', outside: '외부 시스템' };
export const list = (value) => (Array.isArray(value) ? value : []);
const filled = (value) => typeof value === 'string' && value.trim() !== '';
const oneLine = (value) => String(value ?? '').replace(/\s+/g, ' ').trim();
const unique = (items) => [...new Set(items)];
const PASCAL = /^[A-Z][A-Za-z0-9]*$/, CAMEL = /^[a-z][A-Za-z0-9]*$/, UPPER = /^[A-Z][A-Z0-9_]*$/;
// What a signature may be made of besides the models: values the language has, ways to hold several, and the id of a model.
const BASIC = ['String', 'Integer', 'Decimal', 'Boolean', 'Instant', 'Duration'], HOLDERS = ['List', 'Set', 'Map', 'Optional'];
const namesIn = (type) => String(type ?? '').match(/[A-Za-z][A-Za-z0-9]*/g) ?? [];
const wellFormed = (type) => { let rest = String(type ?? '').replace(/\s+/g, ''), before; do { before = rest; rest = rest.replace(/(?:(?:List|Set|Optional)<[A-Za-z0-9]+>|Map<[A-Za-z0-9]+,[A-Za-z0-9]+>)/g, 'X'); } while (rest !== before); return /^[A-Za-z][A-Za-z0-9]*(?:\|[A-Za-z][A-Za-z0-9]*)*$/.test(rest) && !HOLDERS.includes(rest); };
const upperFirst = (text) => `${text[0].toUpperCase()}${text.slice(1)}`;
export const signature = (operation) => `${operation.name}(${list(operation.params).map((item) => `${item.name}: ${item.type}`).join(', ')}) → ${operation.returns}`;

// Everything one activity asks of its models: rule lines, commands, events and policies, each with an id to place it by.
export function modelTask(storm, parts, biz) {
  const told = toldFlows(storm, parts).find((item) => item.part.id === biz);
  if (!told) throw new Error(`${biz} has no flows in the event storming result (it has: ${toldFlows(storm, parts).map((item) => item.part.id).join(', ')})`);
  const lines = ruleLines(told.part), refOf = (item) => lines.find((line) => line.rule === item.rule && line.line === item.line)?.ref;
  // A line of another activity stands at a step too: it is kept there, and only shown here.
  const elsewhere = new Map(), refs = (items) => unique(list(items).map((item) => { const own = refOf(item); if (own) return own; const key = `${item.rule} ${item.title}`; elsewhere.set(key, unique([...(elsewhere.get(key) ?? []), item.line])); return item.rule; }));
  const count = { C: 0, E: 0, P: 0 }, id = (kind) => `${kind}${count[kind] += 1}`, commands = [], events = [], policies = [];
  const flows = told.flows.map((flow) => ({ name: flow.name, starts: flow.starts, ends: flow.ends, paths: flow.paths.map((path) => ({ name: path.name, ...(path.each ? { each: path.each } : {}), steps: path.steps.map((step) => {
    if (step.policy) { const policy = { id: id('P'), flow: flow.name, policy: step.policy }; policies.push(policy); return { id: policy.id, policy: step.policy, rules: refs(step.rules) }; }
    if (step.run) return { goes_through: step.run, rules: refs(step.rules) };
    if (!step.command) return { open: step.hotspot };
    const command = { id: id('C'), flow: flow.name, actor: step.actor, command: step.command, events: [] };
    commands.push(command);
    return { id: command.id, actor: step.actor, command: step.command, information: list(step.information), rules: refs(step.rules),
      events: list(step.events).map((item) => { const event = { id: id('E'), command: command.id, event: item.event }; events.push(event); command.events.push(event.id); return { id: event.id, event: item.event, ...(item.when ? { when: item.when } : {}), ...(item.next ? { next: item.next } : {}), rules: refs(item.rules) }; }) };
  }) })) }));
  // What the rest of the business does by its flows alone: a rule here may use what one of them made.
  const others = toldFlows(storm, parts).filter((item) => item !== told && item.part.id !== biz).flatMap((item) => item.flows.map((flow) => `${item.part.id}: ${flow.name} (${flow.starts} ~ ${flow.ends})`));
  return { biz, name: told.part.name, others, lines, commands, events, policies, flows, elsewhere: Object.fromEntries(elsewhere), digest: createHash('sha256').update(JSON.stringify([lines, flows])).digest('hex') };
}

export const MODEL_STEPS = 4; // a model made by an earlier method (rules not grouped on their own, operations that take and give nothing) is made again
const FACTS = 5, GROUPS = 3, PARAMS = 5;
// First the rules alone: whoever sees the commands copies them, and finds one model that does everything.
export const groupInput = (task) => ({ activity: `${task.biz} ${task.name}`, rule_lines: Object.fromEntries(task.lines.map((line) => [line.ref, `${line.title}: ${line.line}`])) });
export const linesDigest = (task) => createHash('sha256').update(JSON.stringify(task.lines)).digest('hex');

export function groupProblems(task, reply) {
  const problems = [], groups = list(reply?.groups), lines = new Set(task.lines.map((line) => line.ref));
  if (!groups.length) return ['`groups` is empty'];
  const labels = groups.map((group) => group?.about);
  for (const label of unique(labels.filter((label, at) => labels.indexOf(label) !== at))) problems.push(`two groups are about "${label}"`);
  for (const group of groups) {
    const at = group?.about ?? '(no `about`)';
    if (!filled(group?.about)) problems.push('each group needs `about`: what its rules protect');
    if (!['fact', 'judged'].includes(group?.kept_by)) problems.push(`${at}: \`kept_by\` is fact or judged`);
    if (!list(group?.facts).length) problems.push(`${at}: \`facts\` is empty: what has to be known to decide these rules`);
    if (list(group?.facts).length > FACTS) problems.push(`${at}: ${group.facts.length} facts for one group: rules that need different facts are different groups`);
    if (!filled(group?.breaks)) problems.push(`${at}: \`breaks\` is missing: what goes wrong in the business when one of its rules holds and another does not`);
    for (const ref of list(group?.rules)) if (!lines.has(ref)) problems.push(`${at}: there is no rule line ${ref}`);
  }
  for (const line of task.lines) {
    const holders = groups.filter((group) => list(group?.rules).includes(line.ref)).length;
    if (holders !== 1) problems.push(`${line.ref} (${line.title}: ${line.line}) stands in ${holders} groups; it belongs to one`);
  }
  return problems;
}
// A line that stands in two groups stays in the first of them that has others to go with it.
export function settledGroups(reply) {
  const groups = list(reply?.groups), seen = new Set();
  return { ...reply, groups: groups.map((group) => { const rules = list(group?.rules).filter((ref) => !seen.has(ref)); if (!rules.length) return group; rules.forEach((ref) => seen.add(ref)); return { ...group, rules }; }) };
}
export const numberedGroups = (reply) => reply.groups.map(({ about, rules, facts, kept_by, breaks }, at) => ({ id: `G${at + 1}`, about, rules, facts, kept_by, breaks }));

// What an activity of another context hands over: its values, by the names they have there. Whoever takes one uses that name and declares nothing.
export const handedTypes = (entries) => entries.flatMap((entry) => entry.models.filter((model) => ['value', 'enum'].includes(model.kind)).map((model) => ({ name: model.name, biz: entry.biz, korean: model.korean, fields: list(model.fields).map((item) => `${item.name}: ${item.type}`), ...(model.kind === 'enum' ? { values: list(model.values).map((item) => item.name) } : {}) })));
const typeWords = (models) => new Set(models.flatMap((model) => [...list(model?.fields).map((item) => item?.type), ...list(model?.operations).flatMap((item) => [item?.returns, ...list(item?.params).map((param) => param?.type)])]).flatMap(namesIn));
// Those `models` use and do not declare, with what they are made of.
export function receivedTypes(models, handed) {
  const own = new Set(models.map((model) => model?.name)), words = [...typeWords(models)], taken = new Map();
  while (words.length) { const name = words.pop(), type = handed.find((item) => item.name === name); if (type && !own.has(name) && !taken.has(name)) { taken.set(name, type); words.push(...type.fields.flatMap((field) => namesIn(field.slice(field.indexOf(':') + 1)))); } }
  return [...taken.values()];
}
// What the models of other contexts hold and do: in short all of them, so that no fact gets a second home, and in full those somebody asks for a rule.
export const keepersOf = (entries) => entries.flatMap((entry) => entry.models.filter((model) => ['aggregate', 'service'].includes(model.kind)).map((model) => ({ biz: entry.biz, activity: entry.name, name: model.name, korean: model.korean, purpose: model.purpose, fields: list(model.fields), operations: list(model.operations) })));
const byParts = (by) => { const [, biz, name, operation] = /^(?:(BIZ-\d+)[\s:]+)?(\w+)\.(\w+)(?:\(.*\))?$/.exec(oneLine(String(by ?? ''))) ?? []; return { biz, name, operation }; };
export const keeperFor = (by, keepers) => { const { biz, name, operation } = byParts(by); return keepers.find((item) => item.name === name && (!biz || item.biz === biz) && item.operations.some((one) => one.name === operation)) ?? null; };
const lentLines = (reply) => list(reply?.kept_by_others).flatMap((item) => list(item?.rules));
// A command goes with its rules: one whose rules a model elsewhere keeps, or that is named there, is taken by it.
export function lentSteps(task, item, all = [item]) {
  const said = new Set(all.flatMap((other) => list(other?.steps)));
  const steps = list(task.flows).flatMap((flow) => flow.paths.flatMap((path) => path.steps)).filter((step) => step.command && [...list(step.rules), ...list(step.events).flatMap((event) => list(event.rules))].some((ref) => list(item?.rules).includes(ref)));
  return unique([...list(item?.steps), ...steps.map((step) => step.id).filter((id) => !said.has(id))]);
}
export function keeperInput(keepers, whole = []) {
  const line = (item) => `${item.name} ${item.korean}: ${oneLine(item.purpose ?? '')}; ${whole.includes(item) ? `holds ${item.fields.map((field) => `${field.name}: ${field.type}`).join(', ') || 'nothing'}; ${item.operations.map((one) => `${signature(one)} (${oneLine(one.does)}${list(one.rejects).map((no) => `; ${no.error}: ${oneLine(no.when)}`).join('')})`).join('; ')}` : `holds ${item.fields.map((field) => field.name).join(', ') || 'nothing'}; ${item.operations.map((one) => one.name).join(', ')}`}`;
  return keepers.length ? { models_of_other_contexts: Object.fromEntries(unique(keepers.map((item) => item.biz)).map((biz) => [`${biz} ${keepers.find((item) => item.biz === biz).activity}`, keepers.filter((item) => item.biz === biz).map(line)])) } : {};
}
export const askedKeepers = (reply, keepers) => unique(list(reply?.kept_by_others).map((item) => keeperFor(item?.by, keepers)).filter(Boolean));
// The rules other activities leave to the models of this one: what keeps them has to stay.
export const reliedOn = (entries, biz) => { const all = entries.flatMap((entry) => list(entry.kept_by_others)).filter((item) => item.biz === biz); return Object.fromEntries(unique(all.map((item) => item.at)).map((at) => [at, all.filter((item) => item.at === at).flatMap((item) => item.rules.map((rule) => `${rule.ref} ${rule.title}: ${rule.line}`))])); };
// What an activity uses and nobody has any more, after another one dropped or renamed it.
export function missingTypes(entries) {
  const every = new Set(entries.flatMap((entry) => entry.models.map((model) => model.name)));
  const kept = keepersOf(entries), left = entries.flatMap((entry) => list(entry.kept_by_others).filter((item) => !keeperFor(`${item.biz} ${item.at}`, kept)).map((item) => `${entry.biz}: ${item.at}`));
  return left.concat(entries.flatMap((entry) => [...typeWords(entry.models)].filter((name) => !every.has(name) && ![...BASIC, ...HOLDERS, 'void'].includes(name) && !/^[A-Z]\w*Id$/.test(name)).map((name) => `${entry.biz}: ${name}`)));
}
// A correction needs the neighbours it touches, not every model of the business: those it uses, or that the words of it name.
export function near(items, present, words) {
  const used = typeWords(list(present?.models)), names = new Set(list(present?.models).flatMap((model) => [model.name, ...list(model.refers).map((item) => item.model)])), said = String(words ?? '').replace(/\s+/g, '');
  return items.filter((item) => used.has(item.name) || names.has(item.name) || said.includes(item.name) || (item.activity && said.includes(item.activity.replace(/\s+/g, ''))) || (item.biz && !Array.isArray(item.biz) && said.includes(item.biz)));
}

// What the worker reads next: nothing it does not have to place or to know.
export const modelInput = (task, { context, groups = [], others = [], handed = [], present = null, open = [], left = [] } = {}) => ({
  activity: `${task.biz} ${task.name}`, context, groups,
  rule_lines: Object.fromEntries(task.lines.map((line) => [line.ref, `${line.title}: ${line.line}`])),
  rules_kept_elsewhere: task.elsewhere, flows: task.flows, other_flows: present ? list(task.others).map((flow) => flow.split(' (')[0]) : list(task.others),
  models_of_other_activities: others.map((model) => ({ name: model.name, korean: model.korean, kind: model.kind, purpose: model.purpose, ...(model.from ? { from: model.from } : {}), fields: list(model.fields).map((item) => `${item.name}: ${item.type}`), ...(model.kind === 'enum' ? { values: list(model.values).map((item) => item.name) } : {}), operations: list(model.operations).map(signature) })),
  ...(handed.length ? { types_of_other_contexts: Object.fromEntries(unique(handed.map((item) => item.biz)).map((biz) => [biz, handed.filter((item) => item.biz === biz).map((item) => `${item.name} ${item.korean}: ${[...item.fields, ...list(item.values)].join(', ')}`)])) } : {}),
  ...(open.length ? { left_to_the_design: open } : {}), ...(present ? { present_model: JSON.parse(JSON.stringify(present, (key, value) => (value === null || (Array.isArray(value) && !value.length) ? undefined : value))) } : {}), ...(present && left.length ? { still_open: left.map(({ rules, at, case: situation, needs, still }) => ({ rules, at, case: still ?? situation, needs })) } : {}),
});

// Words of the business that this activity uses, from the word list of the project.
export function wordsFor(task, glossary) {
  const said = JSON.stringify([task.lines, task.flows]);
  return String(glossary ?? '').split('\n').filter((line) => { const term = line.match(/^\s*[-*|]\s*\*\*([^*]+)\*\*/)?.[1].replace(/\(.*$/, '').trim(); return term && term.length > 1 && said.includes(term); });
}

// What only the lists disagree on is settled here. A rule line is kept by the model that has its group. Where another names it as well, its part in it stands in its own words; the claim goes.
// A line that moved on to another model stays there. A command an operation takes needs no reason why none does.
export function settled(reply, groups, others = []) {
  // One thing has one id: an id made out of the name of a model is the id that model has.
  const ids = new Map([...list(reply?.models), ...others].filter((model) => /Id$/.test(model?.identity?.name ?? '') && `${model.name}Id` !== upperFirst(model.identity.name)).map((model) => [`${model.name}Id`, upperFirst(model.identity.name)]));
  if (ids.size) reply = { ...reply, models: JSON.parse(JSON.stringify(list(reply?.models), (key, value) => (key !== 'name' && typeof value === 'string' ? value.replace(/[A-Za-z][A-Za-z0-9]*/g, (name) => ids.get(name) ?? name) : value))) };
  const models = [...list(reply?.models)], ownerOf = new Map(list(groups).flatMap((group) => { const owner = models.find((model) => list(model?.groups).some((item) => item?.id === group.id)); return owner ? group.rules.filter((ref) => list(owner.operations).some((operation) => allRefs(operation).includes(ref))).map((ref) => [ref, owner]) : []; }));
  const lines = new Set(list(groups).flatMap((group) => list(group.rules)));
  // What is no line of this activity is named in passing; a line left without an owner is still found.
  const own = (model) => (ref) => (!lines.size || lines.has(ref)) && (!ownerOf.has(ref) || ownerOf.get(ref) === model);
  const taken = new Set(models.flatMap((model) => list(model?.operations).flatMap((operation) => list(operation?.steps))));
  const placed = new Set(every(models, allRefs).map(({ item }) => item));
  // What this activity adds to a model of another one is of the kind that model has.
  for (const [at, model] of models.entries()) { const there = model && !model.kind && others.find((item) => item.name === model.name); if (there) models[at] = { ...model, kind: there.kind }; }
  // The word of an enum and its values say what it is for.
  for (const [at, model] of models.entries()) if (model?.kind === 'enum' && filled(model.korean) && !filled(model.purpose)) models[at] = { ...model, purpose: `${model.korean} 구분` };
  // A value nothing uses any more goes, as its use did.
  for (;;) {
    const used = new Set([...models, ...others].flatMap((model) => typesOf(model ?? {}))), at = models.findIndex((model) => ['value', 'enum'].includes(model?.kind) && filled(model.name) && !used.has(model.name) && !list(model.groups).length && !list(model.operations).some((item) => allRefs(item).length || list(item?.steps).length));
    if (at < 0) break;
    models.splice(at, 1);
  }
  return { ...reply, ...(reply?.kept_by_others ? { kept_by_others: list(reply.kept_by_others).map((item) => ({ ...item, rules: list(item?.rules).filter((ref) => !placed.has(ref)) })).filter((item) => item.rules.length) } : {}), ...(reply?.no_model ? { no_model: list(reply.no_model).map((item) => ({ ...item, rules: list(item?.rules).filter((ref) => !placed.has(ref)) })).filter((item) => item.rules.length) } : {}), ...(reply?.actor_steps ? { actor_steps: list(reply.actor_steps).filter((item) => !taken.has(item?.step)) } : {}), models: models.map((model) => (list(model?.operations).length ? { ...model, operations: model.operations.map((operation) => ({ ...operation, ...(operation.rules ? { rules: operation.rules.filter(own(model)) } : {}), ...(operation.judged ? { judged: operation.judged.map((item) => ({ ...item, rules: list(item.rules).filter(own(model)) })).filter((item) => item.rules.length) } : {}) })) } : model)) };
}

// Rule lines no model keeps, because they are about something other than this business.
export const asideLines = (reply) => list(reply?.no_model).flatMap((item) => list(item?.rules));
const typesOf = (model) => unique([...list(model.fields).map((item) => item.type), ...list(model.operations).flatMap((item) => [item.returns, ...list(item.params).map((param) => param.type)])].filter(filled).flatMap(namesIn));
// A wish that a rule speaks against changes no model: whoever makes it says so, with the rules.
export const againstProblems = (task, reply) => list(reply.against).filter((item) => !list(item?.rules).length || item.rules.some((ref) => !task.lines.some((line) => line.ref === ref || line.ref.split('.')[0] === ref) && !Object.keys(task.elsewhere ?? {}).some((rule) => rule.split(' ')[0] === ref)) || !filled(item.why)).map(() => 'against: each needs `rules` (ids of rules in the input) and `why`: what the rule says and what the wish wants instead');
// The models that `names` speaks of, with the types they are made of: all somebody needs who puts one of them right.
export function modelsNamed(models, names) {
  const wanted = new Set(models.filter((model) => names.some((name) => new RegExp(`\\b${model.name}\\b`).test(name))).map((model) => model.name));
  if (!wanted.size) return models;
  for (const model of models.filter((item) => wanted.has(item.name))) for (const type of typesOf(model)) wanted.add(type);
  for (const model of models) if (wanted.has(model.part_of)) wanted.add(model.name);
  return models.filter((model) => wanted.has(model.name));
}

// Of a model that is there a change gives only what it changes: a field, value or operation by its name, and in `drop` those that go.
function patched(before, model) {
  if (!before || (model.kind && model.kind !== before.kind)) return model;
  const { drop, ...given } = model, gone = new Set(list(drop)), members = (key) => (given[key] === undefined && !before[key] ? {} : { [key]: [...list(before[key]).filter((item) => !gone.has(item.name)).map((item) => list(given[key]).find((more) => more?.name === item.name) ?? item), ...list(given[key]).filter((item) => !list(before[key]).some((old) => old.name === item?.name))] });
  return { ...before, ...given, ...members('fields'), ...members('values'), ...members('operations') };
}
// A message that was sent back and the correction of it, as one. `base`: the model the first one changed, when it was a change.
export function completedReply(base, earlier, later) {
  if (Array.isArray(later?.models) || later?.against || !earlier || earlier.against) return later;
  const named = (key) => list(earlier[key]).filter((model) => filled(model?.name)), first = { ...earlier, ...(earlier.models ? { models: named('models') } : { changed: named('changed') }) };
  return { ...mergedReply(mergedReply(base, first), later), answers: later.answers ?? list(earlier.answers), changed: [...list(first.changed), ...list(later.changed)], removed: [...list(earlier.removed), ...list(later.removed)] };
}
// What a change returns is only what changes; the rest of the model stays.
export function mergedReply(base, reply) {
  if (!base || Array.isArray(reply?.models)) return reply;
  const gone = new Set(list(reply?.removed)), changed = list(reply?.changed), present = list(base.models);
  // A reason given before still counts, and a model that goes is referred to by nobody.
  const taken = (model) => { const before = present.find((item) => item.name === model?.name); model = patched(before, model); return before && model.groups ? { ...model, groups: list(model.groups).map((item) => ({ ...list(before.groups).find((old) => old.id === item?.id), ...item })) } : model; };
  const models = [...present.filter((model) => !gone.has(model.name)).map((model) => taken(changed.find((item) => item?.name === model.name) ?? model)), ...changed.filter((model) => !present.some((item) => item.name === model?.name))];
  return { ...base, models: models.map((model) => (model?.refers ? { ...model, refers: list(model.refers).filter((item) => !gone.has(item?.model)) } : model)),
    reactions: reply?.reactions ?? base.reactions, actor_steps: reply?.actor_steps ?? base.actor_steps, no_model: reply?.no_model ?? base.no_model, kept_by_others: reply?.kept_by_others ?? base.kept_by_others, answers: list(reply?.answers) };
}

const every = (models, pick) => models.flatMap((model) => list(model.operations).flatMap((operation) => pick(operation).map((item) => ({ item, at: `${model.name}.${operation.name}`, model: model.name }))));
const allRefs = (operation) => [...list(operation.rules), ...list(operation.judged).flatMap((item) => list(item?.rules))];

// Every reason the model cannot be taken, all at once. `others`: models of other activities in the same context, by the same names.
// `wish`: what the user asked for; `base`: the model before. How much one model takes is a default: the user may join more, and it stays so.
export function modelProblems(task, reply, others = [], groups = null, { wish = null, base = null, handed = [], keepers = [] } = {}) {
  const problems = [], say = (text) => problems.push(text), models = list(reply?.models), actors = unique(task.commands.map((item) => item.actor));
  if (!models.length) return ['`models` is empty'];
  const known = new Map(others.map((model) => [model.name, model])), names = models.map((model) => model?.name), declared = new Set([...names, ...known.keys()]);
  for (const name of unique(names.filter((name, at) => names.indexOf(name) !== at))) say(`${name} is declared twice`);
  const typed = new Set([...declared, ...handed.map((item) => item.name), ...BASIC, ...HOLDERS, 'void']);
  const typeProblems = (type) => (wellFormed(type) ? unique(namesIn(type)).filter((name) => !typed.has(name) && !/^[A-Z]\w*Id$/.test(name)).map((name) => `the type ${name} is declared nowhere: declare it as a value, an entity or an enum, or use ${BASIC.join(', ')} or an id (${names[0]}Id)`) : [`"${type}" is no type: one name, List<A>, Set<A>, Map<A, B>, Optional<A>, or A | B`]);
  for (const model of models) {
    const at = model?.name ?? '(no name)', earlier = known.get(model?.name), need = (field, why) => { if (!earlier && !filled(model?.[field])) say(`${at}: \`${field}\` is missing: ${why}`); };
    if (!PASCAL.test(model?.name ?? '')) say(`${at}: a model name is one English PascalCase word`);
    if (!KINDS[model?.kind]) { say(`${at}: \`kind\` is one of ${Object.keys(KINDS).join(', ')}`); continue; }
    if (earlier && earlier.kind !== model.kind) say(`${at}: another activity has it as ${earlier.kind}`);
    need('korean', 'the word of the business'); need('purpose', 'what it is responsible for, in one sentence');
    if (actors.includes(model.korean)) say(`${at}: "${model.korean}" is an actor of the commands. An actor decides and acts; the model is what keeps the rules of the act`);
    if (model.kind === 'aggregate') {
      if (!earlier && (!filled(model.identity?.name) || !filled(model.identity?.meaning))) say(`${at}: \`identity\` needs \`name\` and \`meaning\`: what tells one from another`);
      need('together', 'which rules have to hold at the same moment, and what goes wrong when they do not');
      need('instead', 'the other grouping you looked at, and why it keeps the rules worse');
    }
    if (model.from !== undefined && !list(task.others).some((flow) => filled(model.from) && flow.startsWith(`${oneLine(model.from)} (`))) say(`${at}: \`from\` is the flow of another activity that makes it, as "BIZ-02: <name of the flow>", one of: ${list(task.others).map((flow) => flow.split(' (')[0]).join('; ')}`);
    const source = filled(model.from) && handed.some((item) => item.biz === model.from.split(':')[0]) ? model.from.split(':')[0] : null, before = list(base?.models).find((item) => item.name === model.name);
    if (source && !filled(model.why) && JSON.stringify(before) !== JSON.stringify(model)) say(`${at}: ${source} has types of its own in types_of_other_contexts: use the one that carries this by its name, in fields and params, and declare nothing for it. Only when none does, say in \`why\` what is missing there`);
    // Several activities may each add to what one operation takes; together it has to stay something one can call.
    if (earlier && JSON.stringify(before) !== JSON.stringify(model)) for (const operation of list(model.operations)) { const there = list(earlier.operations).find((item) => item.name === operation?.name), all = there && !operation.whole && !there.whole ? byName('name', there.params, operation.params) : []; if (all.length > PARAMS) say(`${at}.${operation.name} takes ${all.length} things with what other activities gave it (${all.map((item) => `${item.name}: ${item.type}`).join(', ')}): let it take the one object that an earlier step made after checking several of them, and set \`whole\`: true on it; its params are then all it takes`); }
    if (model.kind === 'service') need('why', 'why no aggregate or value knows enough to keep the rule');
    if (['entity', 'value', 'enum'].includes(model.kind) && !earlier) {
      const owner = [...models, ...others].find((item) => item?.name === model.part_of);
      // Where a value is used stands in the signatures; an entity without its aggregate has nobody who keeps it.
      if (model.kind === 'entity' && owner?.kind !== 'aggregate') say(`${at}: \`part_of\` names the aggregate it belongs to`);
      if (model.kind === 'entity' && !filled(model.identity?.name)) say(`${at}: \`identity\` needs \`name\` and \`meaning\``);
    }
    if (['aggregate', 'entity', 'value'].includes(model.kind) && !earlier && !list(model.fields).length) say(`${at}: \`fields\` is empty: name what it has to know to keep its rules`);
    if (model.kind === 'enum' && (list(model.values).length + (earlier ? 1 : 0) < 2 || list(model.values).some((item) => !UPPER.test(item?.name ?? '') || !filled(item?.means)))) say(`${at}: \`values\` needs two or more values with \`name\` (UPPER_CASE) and \`means\``);
    for (const item of list(model.fields)) if (!CAMEL.test(item?.name ?? '') || !filled(item?.type) || !filled(item?.means)) say(`${at}: each of \`fields\` needs \`name\` (camelCase), \`type\` and \`means\``);
    for (const item of [...list(model.fields).map((field) => [field?.name, field?.type]), ...list(model.operations).flatMap((operation) => [...list(operation?.params).map((param) => [`${operation?.name}(${param?.name})`, param?.type]), [`${operation?.name} returns`, operation?.returns]])]) if (filled(item[1])) for (const problem of typeProblems(item[1])) say(`${at}.${item[0]}: ${problem}`);
    for (const item of list(model.refers)) if (!(declared.has(item?.model) || keepers.some((one) => [one.name, `${one.biz} ${one.name}`].includes(oneLine(String(item?.model ?? ''))))) || !filled(item?.why)) say(`${at}: \`refers\` names a model that is declared here or by another activity (a model of another context is declared with kind outside), and why: ${item?.model ?? ''}`);
    if (!list(model.operations).length && !['value', 'enum'].includes(model.kind) && !earlier) say(`${at}: \`operations\` is empty: a model that does nothing keeps no rule`);
    const ops = list(model.operations).map((item) => item?.name);
    for (const name of unique(ops.filter((name, index) => ops.indexOf(name) !== index))) say(`${at}.${name} is declared twice`);
    for (const operation of list(model.operations)) {
      if (!CAMEL.test(operation?.name ?? '')) say(`${at}: an operation name is one English camelCase word: ${operation?.name ?? ''}`);
      for (const field of ['returns', 'does']) if (!filled(operation?.[field])) say(`${at}.${operation?.name}: \`${field}\` is missing${field === 'returns' ? ' (void when it only changes the model)' : ''}`);
      for (const item of list(operation?.params)) if (!CAMEL.test(item?.name ?? '') || !filled(item?.type)) say(`${at}.${operation?.name}: each of \`params\` needs \`name\` (camelCase) and \`type\``);
      for (const item of list(operation?.rejects)) if (!filled(item?.when) || !PASCAL.test(item?.error ?? '')) say(`${at}.${operation?.name}: each of \`rejects\` needs \`when\` and \`error\` (PascalCase)`);
      for (const item of list(operation?.judged)) if (!list(item?.rules).length || !filled(item?.by) || !filled(item?.how)) say(`${at}.${operation?.name}: each of \`judged\` needs \`rules\`, \`by\` and \`how\`: what the model hands over before, or checks after, so that the rule is kept`);
    }
  }
  if (groups) problems.push(...groupedProblems(groups, models, new Set([...asideLines(reply), ...lentLines(reply)]), (model) => (wish ? Infinity : Math.max(GROUPS, list(list(base?.models).find((item) => item.name === model.name)?.groups).length))), ...copiedProblems(task, models));
  if (groups && !base) problems.push(...factProblems(task, groups, models, others, handed));
  problems.push(...classProblems(models, others, handed), ...hollowProblems(task, models, others));
  const lines = new Set(task.lines.map((line) => line.ref)), placed = every(models, allRefs);
  for (const { item, at } of placed) if (!lines.has(item)) say(`${at}: there is no rule line ${item}`);
  const outside = new Set([...asideLines(reply), ...lentLines(reply)]);
  for (const item of list(reply?.kept_by_others)) {
    if (!list(item?.rules).length || item.rules.some((ref) => !lines.has(ref))) say('kept_by_others: each needs `rules` (ids of rule_lines)');
    if (!keeperFor(item?.by, keepers)) say(`kept_by_others: \`by\` names an operation of models_of_other_contexts as "BIZ-02 Loan.extend": ${item?.by ?? ''}`);
  }
  for (const item of list(reply?.no_model)) if (!list(item?.rules).length || item.rules.some((ref) => !lines.has(ref)) || !filled(item?.why)) say('no_model: each needs `rules` (ids of rule_lines) and `why` nothing in this business keeps them');
  for (const line of task.lines) {
    const owners = unique(placed.filter((entry) => entry.item === line.ref).map((entry) => entry.model));
    if (!owners.length && !outside.has(line.ref)) say(`No model keeps ${line.ref} (${line.title}: ${line.line})`);
    if (owners.length > 1) say(`${line.ref} is kept by ${owners.join(' and ')}: one model keeps a rule, the others ask it or take its result`);
  }
  const taken = every(models, (operation) => list(operation.steps)), stepIds = new Set(task.commands.map((item) => item.id)), aside = list(reply?.actor_steps), lent = new Set(list(reply?.kept_by_others).flatMap((item) => lentSteps(task, item)));
  for (const { item, at } of taken) if (!stepIds.has(item)) say(`${at}: there is no command ${item}`);
  for (const item of aside) if (!stepIds.has(item?.step) || !filled(item?.why)) say(`actor_steps: each needs \`step\` (a command id) and \`why\` no model has to know of it: ${item?.step ?? ''}`);
  for (const command of task.commands) {
    const by = taken.filter((entry) => entry.item === command.id).map((entry) => entry.at), left = aside.some((item) => item?.step === command.id);
    if (!by.length && !left && !lent.has(command.id)) say(`No operation takes ${command.id} (${command.actor}: ${command.command}); a command no model has to know of goes into \`actor_steps\` with the reason`);
    if (by.length && left) say(`${command.id} is taken by ${by.join(', ')} and listed in actor_steps too`);
  }
  for (const { item, at } of every(models, (operation) => list(operation.events))) if (!task.events.some((event) => event.id === item && taken.some((entry) => entry.at === at && entry.item === event.command))) say(`${at}: ${item} is not an event of a command it takes`);
  const operations = new Set([...models, ...others].flatMap((model) => list(model?.operations).map((operation) => `${model.name}.${operation?.name}`)));
  for (const policy of task.policies) if (!list(reply?.reactions).some((item) => item?.policy === policy.id)) say(`\`reactions\` misses ${policy.id} (${policy.policy})`);
  for (const item of list(reply?.reactions)) if (!task.policies.some((policy) => policy.id === item?.policy) || !(operations.has(item?.calls) || keeperFor(item?.calls, keepers))) say(`reactions: \`policy\` is a policy id and \`calls\` a declared Model.operation: ${item?.policy ?? ''} → ${item?.calls ?? ''}`);
  return problems;
}

// Objects, not sentences: what an aggregate holds is made of declared parts, every part is used, and its states move by its operations.
function classProblems(models, others, handed = []) {
  const problems = [], all = [...models, ...others], kindOf = (name) => all.find((model) => model?.name === name)?.kind ?? (handed.some((item) => item.name === name && !item.values) ? 'value' : undefined);
  const used = new Set(models.flatMap((model) => [...list(model?.fields).map((item) => item?.type), ...list(model?.operations).flatMap((operation) => [...list(operation?.params).map((item) => item?.type), operation?.returns])].flatMap(namesIn)));
  for (const model of models) {
    const fresh = !others.some((other) => other.name === model?.name), types = list(model?.fields).flatMap((item) => namesIn(item?.type));
    if (model?.kind === 'aggregate' && fresh && !types.some((name) => ['entity', 'value'].includes(kindOf(name)))) problems.push(`${model.name}: no field is an entity or a value of its own. What belongs together (a thing with its evidence, an answer with who gave it) is an object, not a String`);
    if (['entity', 'value', 'enum'].includes(model?.kind) && fresh && !used.has(model.name)) problems.push(`${model.name}: no field, parameter or result has this type`);
    for (const name of types) if (kindOf(name) === 'aggregate') problems.push(`${model.name}: a field holds the aggregate ${name} itself; hold ${name}Id`);
    const status = list(model?.states);
    if (!status.length) continue;
    const values = new Set(types.filter((name) => kindOf(name) === 'enum').flatMap((name) => all.filter((item) => item.name === name).flatMap((item) => list(item.values).map((value) => value.name)))), operations = new Set([...list(model.operations), ...all.filter((item) => item.name === model.name).flatMap((item) => list(item.operations))].map((item) => item?.name));
    if (!values.size) { if (fresh) problems.push(`${model.name}: it has \`states\` and no field whose type is an enum with them`); continue; }
    for (const item of status) if (!values.has(item?.from) && item?.from !== 'NEW' || !values.has(item?.to) || !operations.has(item?.by) || !filled(item?.when)) problems.push(`${model.name}: each of \`states\` needs \`from\` (NEW for the first) and \`to\` out of its enum, \`by\` (one of its operations) and \`when\`: ${item?.from ?? ''} → ${item?.to ?? ''} by ${item?.by ?? ''}`);
  }
  return problems;
}

// An operation that takes nothing, gives nothing and changes nothing only names what somebody has to design later.
function hollowProblems(task, models, others) {
  const problems = [], said = new Map(), say = (field, text, at) => { if (filled(text)) said.set(`${field}: ${oneLine(text)}`, [...(said.get(`${field}: ${oneLine(text)}`) ?? []), at]); };
  for (const model of models) {
    const earlier = others.find((item) => item.name === model?.name), operations = list(model?.operations), stateless = model?.kind === 'service';
    const moves = [...list(model?.states), ...list(earlier?.states)], held = new Set([model, earlier].flatMap((item) => [item?.identity?.name, ...list(item?.fields).map((field) => (typeof field === 'string' ? field.split(':')[0] : field?.name))]).filter(Boolean));
    for (const field of ['instead', 'together', 'why']) say(field, model?.[field], model?.name);
    for (const item of list(model?.groups)) say('why', item?.why, `${model.name} ${item.id}`);
    for (const operation of operations) {
      const at = `${model.name}.${operation?.name}`, silent = operation?.returns === 'void', params = list(operation?.params);
      if (stateless && silent) problems.push(`${at} returns void: a service holds no state, so all it does is what it returns. Give the result as a declared type, one for each way it can turn out (\`OfferedPaths | Held\`)`);
      if (stateless && !params.length) problems.push(`${at}() takes nothing: a service knows only what it is given. Name in \`params\` the facts it decides by`);
      if (['aggregate', 'entity'].includes(model?.kind) && silent && !params.length && !moves.some((item) => item?.by === operation?.name)) problems.push(`${at}() takes nothing, returns void and moves no state: say what it is given, what it gives back, or which of \`states\` it moves`);
      const ends = Math.max(0, ...list(operation?.steps).map((id) => list(task.commands.find((item) => item.id === id)?.events).filter((event) => !list(operation.events).length || operation.events.includes(event)).length)), told = moves.filter((item) => item?.by === operation?.name).length + list(operation?.rejects).length;
      if (!stateless && silent && ends > 1 && told < ends) problems.push(`${at}: a command it takes can end in ${ends} ways, and neither its result nor \`states\` and \`rejects\` tell them apart`);
      for (const item of list(operation?.rejects)) {
        const by = list(item?.by), strange = by.filter((name) => !held.has(name) && !params.some((param) => param?.name === name));
        if (!by.length || strange.length) problems.push(`${at} rejects ${item?.error}: \`by\` names the fields and params it is decided by${strange.length ? `; ${strange.join(', ')} is neither` : ''}. What nothing holds and nobody hands over cannot be checked`);
        const told = by.filter((name) => params.some((param) => param?.name === name && param.type === 'Boolean') && !held.has(name));
        if (told.length) problems.push(`${at} rejects ${item?.error} by ${told.join(', ')}, which is only the word of the caller: hold it as a field or state that an earlier operation sets, or take the object it can be read from`);
      }
    }
    const sets = new Map();
    for (const operation of operations) { const lines = unique(list(operation?.rules)).sort(); if (lines.length > 2) sets.set(lines.join(', '), [...(sets.get(lines.join(', ')) ?? []), operation.name]); }
    for (const [lines, names] of sets) if (names.length > 2) problems.push(`${model.name}: ${names.join(', ')} all list ${lines}. Give each line to the operation that keeps it`);
  }
  for (const [text, at] of said) if (at.length > 1) problems.push(`${at.join(', ')}: the same words for different ones (${text}) tell nothing: say for each what would go wrong`);
  return problems;
}

// Each group goes to one model as a whole. A model that takes a second one says what makes them one: apart is the rule, together the exception.
// Each fact a group is decided by has a place, and what is handed over has somebody who made it: decided while the model is made, not found missing by its reviewer.
// How a place is written is no matter as long as it can be followed.
const PLACE = /^(\w+)\.(\w+)((?:\.\w+)*)(?:\(([^)]*)\))?(?:\s*<\s*(\S.*))?$/;
function factProblems(task, groups, models, others, handed) {
  const problems = [], all = [...models, ...others, ...handed], commands = new Set(task.commands.map((item) => item.id));
  const parts = (name) => all.filter((model) => model?.name === name), own = (type) => (filled(type) ? namesIn(type).filter((name) => !BASIC.includes(name) && !HOLDERS.includes(name) && name !== 'void') : []);
  const operations = (name, member) => parts(name).flatMap((one) => list(one.operations)).filter((one) => one?.name === member);
  const fields = (name) => parts(name).flatMap((one) => list(one.fields)).map((field) => (typeof field === 'string' ? { name: field.split(':')[0].trim(), type: field.slice(field.indexOf(':') + 1).trim() } : field));
  const holds = (name, member) => fields(name).some((field) => field?.name === member) || parts(name).some((one) => one.identity?.name === member);
  // What a type is made of, down to its last part.
  const within = (types) => { const seen = new Set(types); for (const name of seen) for (const field of fields(name)) own(field?.type).forEach((more) => seen.add(more)); return seen; };
  const meet = (one, other) => { const [left, right] = [within(own(one)), within(own(other))]; return own(other).some((name) => left.has(name)) || own(one).some((name) => right.has(name)); };
  // The part of an object a fact is read from; of a type nothing is known about any part will do. Gives the first name that is not there.
  const lost = (types, path) => { let now = types.flatMap(own); for (const step of path) { const known = now.filter((name) => fields(name).length), next = known.flatMap(fields).filter((field) => field?.name === step); if (known.length && known.length === now.length && !next.length) return step; now = next.flatMap((field) => own(field.type)); if (!now.length) return null; } return null; };
  const made = (name) => parts(name).some((one) => ['aggregate', 'service', 'outside'].includes(one.kind) || one.from) || handed.some((one) => one.name === name) || all.some((one) => list(one.operations).some((item) => own(item?.returns).some((type) => within([type]).has(name))) || (one.kind === 'aggregate' && fields(one.name).some((field) => own(field?.type).includes(name))));
  for (const model of models) for (const item of list(model?.groups)) {
    const group = groups.find((one) => one.id === item?.id), facts = list(group?.facts), places = list(item?.facts);
    if (!group) continue;
    if (places.length !== facts.length) { problems.push(`${model.name} ${item.id}: \`facts\` needs one place for each of its ${facts.length} facts, in their order (${facts.join(' / ')}): "Model.field", or "Model.operation(param) < who made it"`); continue; }
    const spots = new Map();
    for (const [at, place] of places.entries()) {
      // Two facts read from one object: which part of it tells each. An object that has no such part keeps neither.
      const same = (spot, types) => { if (spots.has(spot) && types.flatMap(own).some((name) => fields(name).length)) say(`"${facts[spots.get(spot)]}" stands at the same place: name the part of ${types.join(', ')} that tells each ("Loan.period.due", "Loan.extend(reader.grade) < Reader.check"), and add the one that is missing`); else spots.set(spot, at); };
      const say = (text) => problems.push(`${model.name} ${item.id}, "${facts[at]}" at "${place}": ${text}`), [, name, member, more, inner, from] = PLACE.exec(oneLine(String(place ?? ''))) ?? [];
      if (!name) { say('a place is "Model.field", or "Model.operation(param) < who made it"'); continue; }
      if (holds(name, member)) {
        const types = fields(name).filter((field) => field?.name === member).map((field) => field.type), path = more.split('.').filter(Boolean), gone = lost(types, path);
        if (gone) say(`${types.join(', ')} has no part ${gone}`); else same(`${name}.${member}${more}`, path.length ? [] : types);
        continue;
      }
      const there = operations(name, member), [param, ...path] = (inner?.trim() ?? '').split('.');
      if (!there.length) { say(`${name} has no field and no operation ${member}`); continue; }
      if (!param) continue;
      const types = there.flatMap((one) => list(one.params)).filter((one) => (path.length ? [param] : param.split(/[\s,:]+/)).includes(one?.name)).map((one) => one.type), source = from?.replace(/\(.*$/, '').trim();
      if (!types.length) { say(`${name}.${member} takes no ${param}`); continue; }
      const gone = lost(types, path);
      if (gone) { say(`${types.join(', ')} has no part ${gone}`); continue; }
      same(`${name}.${member}(${param}${path.map((step) => `.${step}`).join('')})`, path.length ? [] : types);
      if (!source) { say('say who made it: "< C2" for what an actor says, "< Loan.extend" for what an operation gives back, "< BIZ-02" for another activity'); continue; }
      if (commands.has(source.split(/[\s:]/)[0])) continue;
      if (!types.some((type) => own(type).length)) { say(`${types.join(', ')} handed on is only the word of the caller: take the object it was made in`); continue; }
      if (/^BIZ-\d+/.test(source)) continue;
      const [maker, by] = source.split('.');
      if (!parts(maker).length) say(`there is no ${maker}`);
      else if (!by || holds(maker, by)) { if (!made(maker)) say(`nobody makes ${maker}: no operation gives it back and no model holds it`); }
      else if (!operations(maker, by).length) say(`there is no operation ${source}`);
      else if (!operations(maker, by).some((one) => types.some((type) => meet(one.returns, type)))) say(`${source} gives back nothing of ${types.join(', ')}: one of the two has to change`);
    }
  }
  return problems;
}

function groupedProblems(groups, models, outside, most) {
  const problems = [], taken = models.flatMap((model) => list(model.groups).map((item) => ({ model, id: item?.id, why: item?.why })));
  for (const { model, id } of taken) if (!groups.some((group) => group.id === id)) problems.push(`${model.name}: there is no group ${id}`);
  for (const group of groups) {
    const owners = taken.filter((item) => item.id === group.id).map((item) => item.model);
    if (!owners.length && group.rules.length && group.rules.every((ref) => outside.has(ref))) continue;
    if (owners.length !== 1) { problems.push(`${group.id} (${group.about}) is taken by ${owners.length} models; it goes to one, in its \`groups\``); continue; }
  }
  for (const model of models) {
    if (list(model.groups).length > most(model)) problems.push(`${model.name} takes ${model.groups.length} groups (${model.groups.map((item) => groups.find((group) => group.id === item?.id)?.about ?? item?.id).join(' / ')}): a model that keeps that much is several. Divide it by what each group has to know`);
    const both = unique(list(model.operations).flatMap((operation) => list(operation.rules)).filter((ref) => list(model.operations).some((operation) => list(operation.judged).some((item) => list(item?.rules).includes(ref)))));
    if (both.length) problems.push(`${model.name}: ${both.join(', ')} stand in \`rules\` and in \`judged\`: either the model can tell by what it holds, or somebody judges it`);
  }
  for (const model of models) if (list(model.groups).length > 1 && model.kind !== 'service') for (const item of model.groups.slice(1)) if (!filled(item?.why)) problems.push(`${model.name}: \`why\` is missing for ${item?.id}: which two things happening at once would break a rule if this group had a model of its own. Without such a case it is a model of its own`);
  return problems;
}

// The picture of the flows written once more is no model.
function copiedProblems(task, models) {
  const problems = [], commands = new Set(task.commands.map((item) => oneLine(item.command))), hows = new Map();
  // One sentence that stands in both is no copy; a model that says little else is.
  const all = every(models, (operation) => [operation]), copied = all.filter(({ item }) => commands.has(oneLine(item?.does)));
  if (copied.length > all.length / 2) problems.push(`${copied.map(({ at }) => at).join(', ')} only repeat${copied.length > 1 ? '' : 's'} the words of a command in \`does\`: say what the model decides or changes`);
  for (const model of models) {
    const operations = list(model.operations);
    for (const operation of operations) for (const item of list(operation.judged)) hows.set(oneLine(item?.how), [...(hows.get(oneLine(item?.how)) ?? []), `${model.name}.${operation.name}`]);
  }
  for (const [how, at] of hows) if (how && at.length > 1) problems.push(`${at.join(', ')}: the same \`how\` ("${how}") for different operations tells nothing: say for each what is handed over or checked`);
  return problems;
}

// An event no operation claims comes from the first that takes its command.
const madeBy = (task, models, model, operation) => list(operation.steps).flatMap((id) => {
  const command = task.commands.find((item) => item.id === id), takers = every(models, (item) => [item]).filter(({ item }) => list(item.steps).includes(id)).map(({ item }) => item);
  return command.events.filter((event) => { const claimed = takers.filter((item) => list(item.events).includes(event)); return (claimed.length ? claimed : takers.slice(0, 1)).includes(operation); });
}).map((id) => task.events.find((item) => item.id === id).event);

// What is kept: the words instead of the ids, so that the result reads the same after the picture is made again.
export function keptModel(task, reply, context, groups = [], handed = [], keepers = []) {
  const line = (ref) => { const { rule, title, line: text } = task.lines.find((item) => item.ref === ref); return { ref, rule, title, line: text }; }, models = list(reply.models);
  const received = receivedTypes(models, handed);
  return { biz: task.biz, name: task.name, context, ...(received.length ? { received } : {}), digest: task.digest, steps: MODEL_STEPS, reply,
    models: models.map((model) => ({ ...model, groups: list(model.groups).map((item) => ({ about: groups.find((group) => group.id === item.id)?.about ?? item.id, ...(item.why ? { why: item.why } : {}) })), operations: list(model.operations).map((operation) => ({ ...operation, rules: list(operation.rules).map(line), judged: list(operation.judged).map((item) => ({ ...item, rules: item.rules.map(line) })),
      steps: list(operation.steps).map((id) => { const { actor, command } = task.commands.find((item) => item.id === id); return { actor, command }; }), events: madeBy(task, models, model, operation) })) })),
    reactions: list(reply.reactions).map((item) => ({ policy: task.policies.find((policy) => policy.id === item.policy).policy, calls: item.calls })),
    actor_steps: list(reply.actor_steps).map((item) => { const { actor, command } = task.commands.find((step) => step.id === item.step); return { actor, command, why: item.why }; }),
    no_model: list(reply.no_model).map((item) => ({ rules: item.rules.map(line), why: item.why })), ...(list(reply.kept_by_others).length ? { kept_by_others: reply.kept_by_others.map((item) => { const keeper = keeperFor(item.by, keepers); const commands = lentSteps(task, item, reply.kept_by_others).filter((id) => !every(models, (operation) => list(operation.steps)).some((entry) => entry.item === id)).flatMap((id) => task.commands.filter((one) => one.id === id)).map(({ actor, command }) => ({ actor, command })); return { rules: item.rules.map(line), ...(commands.length ? { commands } : {}), biz: keeper.biz, activity: keeper.activity, at: `${keeper.name}.${byParts(item.by).operation}` }; }) } : {}), elsewhere: task.elsewhere };
}

// The models of a context, each once: an activity that adds to a model another one declared gives only what it adds.
const byName = (key, before, more) => [...list(before), ...list(more).filter((item) => !list(before).some((old) => old[key] === item[key]))];
export function contextModels(entries) {
  const merged = new Map();
  for (const entry of entries) for (const model of entry.models) {
    const before = merged.get(model.name);
    const joined = (field) => { const all = [...list(before?.[field]), ...list(model[field])]; return all.filter((item, at) => all.findIndex((other) => (other.name ?? other.model ?? JSON.stringify(other)) === (item.name ?? item.model ?? JSON.stringify(item))) === at); };
    const operations = [...list(before?.operations)];
    // `whole`: the params of this one are all it takes, also of what other activities had given it.
    for (const operation of model.operations) { const at = operations.findIndex((item) => item.name === operation.name); if (at < 0) operations.push(operation); else operations[at] = { ...operations[at], does: unique([operations[at].does, operation.does]).join(' / '), ...(operation.whole || operations[at].whole ? { whole: true } : {}), params: operation.whole ? operation.params : operations[at].whole ? operations[at].params : byName('name', operations[at].params, operation.params), rejects: byName('error', operations[at].rejects, operation.rejects), rules: [...operations[at].rules, ...operation.rules], judged: [...operations[at].judged, ...operation.judged], steps: [...operations[at].steps, ...operation.steps], events: unique([...operations[at].events, ...operation.events]) }; }
    merged.set(model.name, { ...model, ...before, biz: unique([...(before?.biz ?? []), entry.biz]), fields: joined('fields'), values: joined('values'), states: joined('states'), refers: joined('refers'), operations });
  }
  return [...merged.values()];
}

const STEREOTYPE = { aggregate: 'Aggregate Root', entity: 'Entity', value: 'Value Object', service: 'Domain Service', enum: 'Enum', outside: '외부 시스템' };
const allFields = (model) => [...(model.identity?.name && !list(model.fields).some((item) => item.name === model.identity.name) ? [{ name: model.identity.name, type: upperFirst(model.identity.name), means: model.identity.meaning }] : []), ...list(model.fields)];
const width = (rows) => Math.max(0, ...rows.map((text) => text.length));
// A model as a class: fields with types, signatures, and how its state moves.
export function classText(model) {
  const fields = allFields(model), left = width(fields.map((item) => item.name)), right = width(fields.map((item) => item.type)), values = list(model.values), wide = width(values.map((item) => item.name));
  return [`${model.name} «${STEREOTYPE[model.kind]}» ${oneLine(model.korean ?? '')}`.trimEnd(), ...(model.purpose ? [`  // ${oneLine(model.purpose)}`] : []), ...(model.from ? [`  // 만드는 곳: ${oneLine(model.from)}`] : []),
    ...values.map((item) => `  ${item.name.padEnd(wide)}  // ${oneLine(item.means)}`),
    ...(fields.length ? ['  필드', ...fields.map((item) => `    ${item.name.padEnd(left)} : ${item.type.padEnd(right)}  // ${oneLine(item.means)}`)] : []),
    ...(list(model.operations).length ? ['  메서드', ...model.operations.flatMap((item) => [`    ${signature(item)}`, `        // ${oneLine(item.does)}`, ...list(item.rejects).map((no) => `        거절 ${no.error}: ${oneLine(no.when)}`)])] : []),
    ...(list(model.states).length ? ['  상태 변화', ...model.states.map((item) => `    ${item.from} → ${item.to} : ${item.by}()  // ${oneLine(item.when)}`)] : [])].join('\n');
}
// What each operation answers for: its commands, events and rules.
const operationNotes = (model) => list(model.operations).filter((item) => item.steps.length || item.rules.length || item.judged.length).flatMap((operation) => [`#### ${model.name}.${operation.name}`, '', ...operation.steps.map((step) => `- 커맨드: ${step.actor} — ${step.command}`), ...(operation.events.length ? [`- 이벤트: ${unique(operation.events).join(' / ')}`] : []),
  ...(operation.rules.length ? ['- 모델이 지키는 규칙', ...byRule(operation.rules).map((item) => `  - ${item}`)] : []),
  ...operation.judged.flatMap((item) => [`- ${oneLine(item.by)}의 판단에 맡기는 규칙`, ...byRule(item.rules).map((rule) => `  - ${rule}`), `  - 지켜지게 하는 방법: ${oneLine(item.how)}`]), '']);

const byRule = (items) => unique(items.map((item) => item.rule)).map((rule) => { const own = items.filter((item) => item.rule === rule); return `${rule} ${own[0].title}: ${own.map((item) => item.line).join(' / ')}`; });
// One activity as the user looks at it: what each model keeps, why it is one model, and where every rule went.
export function modelDocument(entries) {
  const out = ['# 도메인 모델', ''], joined = new Map(unique(entries.map((entry) => entry.context)).map((id) => [id, contextModels(entries.filter((entry) => entry.context === id))]));
  // An operation that several activities speak of has one signature, the same in each of them.
  const same = (entry) => ({ ...entry, models: entry.models.map((model) => ({ ...model, operations: list(model.operations).map((operation) => ({ ...operation, params: joined.get(entry.context).find((item) => item.name === model.name).operations.find((item) => item.name === operation.name).params })) })) });
  for (const entry of entries.map(same)) {
    out.push(`## ${entry.biz} ${entry.name}`, '', '| 모델 | 종류 | 맡은 일 |', '|---|---|---|', ...entry.models.filter((model) => !['entity', 'value', 'enum'].includes(model.kind)).map((model) => `| ${oneLine(model.korean ?? model.name)} (\`${model.name}\`) | ${MODEL_KINDS[model.kind]} | ${oneLine(model.purpose ?? '다른 업무에서 정한 모델에 동작을 더한다')} |`), '');
    const parts = entry.models.filter((model) => ['entity', 'value', 'enum'].includes(model.kind)), owned = (owner) => parts.filter((model) => model.part_of === owner), mains = entry.models.filter((model) => !parts.includes(model)), loose = parts.filter((model) => !mains.some((main) => main.name === model.part_of));
    for (const model of mains) {
      out.push(`### ${oneLine(model.korean ?? model.name)} (${model.name})`, '', '```text', [model, ...owned(model.name)].map(classText).join('\n\n'), '```', '');
      if (model.together) out.push(`- 함께 지키는 이유: ${oneLine(model.together)}`);
      if (model.instead) out.push(`- 다르게 묶지 않은 이유: ${oneLine(model.instead)}`);
      if (model.why) out.push(`- 따로 둔 이유: ${oneLine(model.why)}`);
      for (const item of model.groups.slice(1)) if (item.why) out.push(`- "${oneLine(item.about)}"도 맡은 이유: ${oneLine(item.why)}`);
      for (const item of list(model.refers)) out.push(`- ${item.model} 참조: ${oneLine(item.why)}`);
      out.push('');
      for (const part of [model, ...owned(model.name)]) out.push(...operationNotes(part));
    }
    if (loose.length) out.push('### 여러 곳에서 쓰는 값', '', '```text', loose.map(classText).join('\n\n'), '```', '', ...loose.flatMap(operationNotes));
    if (list(entry.received).length) out.push('### 다른 업무에서 받는 타입', '', ...entry.received.map((item) => `- \`${item.name}\` ${oneLine(item.korean)} (${item.biz}): ${[...item.fields, ...list(item.values)].join(', ')}`), '');
    if (entry.reactions.length) out.push('### 이벤트 뒤에 저절로 이어지는 일', '', ...entry.reactions.map((item) => `- ${item.policy} → \`${item.calls}\``), '');
    if (list(entry.open).length) out.push('### 검토에서 남은 점', '', ...entry.open.map((item) => `- ${unique(item.rules.map((ref) => ref.split('.')[0])).join(', ') || '남은 내용'}${item.at ? ` (\`${item.at}\`)` : ''}: ${oneLine(item.still ?? item.case)} → ${oneLine(item.needs)}`), '');
    if (list(entry.noticed).length) out.push('### 요청 밖에서 보인 점', '', ...entry.noticed.map((item) => `- ${unique(item.rules.map((ref) => ref.split('.')[0])).join(', ')}${item.at ? ` (\`${item.at}\`)` : ''}: ${oneLine(item.case)} → ${oneLine(item.needs)}`), '');
    if (entry.actor_steps.length) out.push('### 모델이 알 필요 없는 커맨드', '', ...entry.actor_steps.map((item) => `- ${item.actor} — ${item.command}: ${oneLine(item.why)}`), '');
    if (list(entry.no_model).length) out.push('### 모델에 넣지 않은 규칙', '', ...entry.no_model.map((item) => `- ${unique(item.rules.map((rule) => `${rule.rule} ${rule.title}`)).join(', ')}: ${oneLine(item.why)}\n${item.rules.map((rule) => `  - ${rule.line}`).join('\n')}`), '');
    const ruleList = (rules) => rules.map((rule) => `  - ${rule.rule} ${rule.title}: ${rule.line}`).join('\n'), asked = entries.flatMap((other) => list(other.kept_by_others).filter((item) => item.biz === entry.biz).map((item) => ({ ...item, from: `${other.biz} ${other.name}` })));
    if (list(entry.kept_by_others).length) out.push('### 다른 업무의 모델이 지키는 규칙', '', ...entry.kept_by_others.map((item) => `- \`${item.at}\` (${item.biz} ${item.activity})\n${[...list(item.commands).map((one) => `  - 커맨드: ${one.actor} — ${one.command}`), ruleList(item.rules)].join('\n')}`), '');
    if (asked.length) out.push('### 다른 업무를 위해 지키는 규칙', '', ...asked.map((item) => `- \`${item.at}\` (${item.from})\n${ruleList(item.rules)}`), '');
    const where = every(entry.models, (operation) => [...operation.rules, ...operation.judged.flatMap((item) => item.rules)]), rules = unique(where.map(({ item }) => `${item.rule} ${item.title}`));
    out.push('### 규칙이 들어간 곳', '', '| 규칙 | 지키는 동작 |', '|---|---|', ...rules.map((rule) => `| ${rule} | ${unique(where.filter(({ item }) => `${item.rule} ${item.title}` === rule).map(({ at }) => at)).join(', ')} |`), '');
    if (Object.keys(entry.elsewhere).length) out.push(`다른 업무가 지키는 규칙: ${Object.keys(entry.elsewhere).join(', ')}`, '');
  }
  return `${out.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd()}\n`;
}

const cell = (value) => oneLine(value).replace(/(?<!\\)\|/g, '\\|').replace(/</g, '&lt;'), bullets = (items) => (items.length ? `<ul>${items.map((item) => `<li>${item}</li>`).join('')}</ul>` : '');
const row = (cells) => `| ${cells.join(' | ')} |`, table = (head, rows) => [row(head), row(head.map(() => '---')), ...rows];
function contextTables(id, models, entries) {
  const aggregates = models.filter((model) => model.kind === 'aggregate');
  const model = (item) => row([item.name, KINDS[item.kind], item.biz.join(', '), item.identity ? item.identity.name : `해당 없음 — ${{ value: '값으로 비교', enum: '값으로 비교', service: '상태 없음', outside: '다른 업무 경계가 소유' }[item.kind]}`,
    bullets([`한국어 용어: ${cell(item.korean)} — ${cell(item.purpose)}`, ...list(item.values).map((value) => `<code>${value.name}: 값</code> — ${cell(value.means)}`), ...allFields(item).map((field) => `<code>${field.name}: ${cell(field.type)}</code> — ${cell(field.means)}`)]),
    bullets(list(item.operations).map((operation) => `<code>${cell(signature(operation))}</code> — ${cell(operation.does)}${list(operation.rejects).map((no) => `; ${no.error}: ${cell(no.when)}`).join('')}`)) || '없음 — 다른 모델이 만들고 읽는다']);
  const kept = every(models, (operation) => [...operation.rules, ...operation.judged.flatMap((item) => item.rules)]);
  const rules = unique(kept.map(({ item }) => item.rule)).sort((a, b) => a.localeCompare(b, 'en', { numeric: true })).map((rule) => {
    // One row for a rule: the operation that keeps the most of its lines answers for it.
    const own = kept.filter(({ item }) => item.rule === rule), places = unique(own.map(({ at }) => at)).sort((a, b) => own.filter((entry) => entry.at === b).length - own.filter((entry) => entry.at === a).length), first = own.find(({ at }) => at === places[0]);
    return row([first.model, `${rule} ${cell(first.item.title)}${places.length > 1 ? ` (함께 지킴: ${places.slice(1).join(', ')})` : ''}`, `[요구사항](requirements.md)`, places[0]]);
  });
  const ruled = new Set(kept.map(({ item }) => item.rule)), outside = new Map(entries.flatMap((entry) => [...list(entry.no_model), ...list(entry.kept_by_others).map((item) => ({ rules: item.rules, why: `${item.activity}(${item.biz})의 ${item.at}이 지킨다` }))]).flatMap((item) => item.rules.filter((line) => !ruled.has(line.rule)).map((line) => [`${line.rule} ${cell(line.title)}`, item.why])));
  const parts = (item) => models.filter((other) => ['entity', 'value', 'enum'].includes(other.kind) && other.part_of === item.name).map((other) => other.name);
  const received = unique(entries.flatMap((entry) => list(entry.received)).map((item) => `${item.name} (${item.biz})`));
  return { '도메인 모델': [...table(['모델', '종류', '업무', '식별자', '필드·구성 값', '메서드'], models.map(model)), ...(received.length ? ['', `다른 업무에서 받는 타입: ${received.join(', ')}`] : [])],
    Aggregate: [...(aggregates.length ? table(['Aggregate', 'Root', '구성원', '다른 Aggregate 참조'], aggregates.map((item) => row([item.name, item.name, [item.name, ...parts(item)].join(', '), list(item.refers).map((other) => `${other.model} — ${cell(other.why)}`).join('<br>') || '없음 — 혼자 규칙을 지킨다']))) : ['해당 없음 — 상태와 생애주기를 가진 모델이 없다']),
      ...(models.some((item) => ['aggregate', 'entity', 'value'].includes(item.kind)) ? ['', '클래스 다이어그램: 없음 — 모델 표의 필드와 메서드가 클래스를 정한다'] : [])],
    '규칙 책임': [...table(['소유 모델', '규칙', '근거', '담당 메서드'], rules), ...(outside.size ? ['', ...table(['모델에 넣지 않은 규칙', '이유'], [...outside].map(([rule, why]) => row([rule, cell(why)])))] : [])] };
}

// The design with the three model tables of every context made anew; everything else in it stays as it is.
export function designWithModels(text, entries, planSetId) {
  let blocks = (filled(text) ? text : `# 전술 설계\n\n${CONTEXT_DESIGN_MARKER}\n\n- 요구사항 [requirements.md](requirements.md)\n- plan set \`${planSetId}\`\n`).split(/^(?=## )/m).map((block) => `${block.trimEnd()}\n`);
  for (const id of unique(entries.map((entry) => entry.context))) {
    const tables = contextTables(id, contextModels(entries.filter((entry) => entry.context === id)), entries.filter((entry) => entry.context === id)), made = Object.entries(tables).map(([title, lines]) => `### ${title}\n\n${lines.join('\n')}\n`);
    let at = blocks.findIndex((block) => block.split('\n')[0].trim() === `## BC ${id}`);
    if (at < 0) { const last = blocks.findLastIndex((block) => /^## BC /.test(block)); at = (last < 0 ? 0 : last) + 1; blocks.splice(at, 0, `## BC ${id}\n`); }
    const [head, ...sections] = blocks[at].split(/^(?=### )/m).map((section) => `${section.trimEnd()}\n`);
    blocks[at] = [head, ...made, ...sections.filter((section) => !Object.hasOwn(tables, section.split('\n')[0].slice(4).trim()))].join('\n');
  }
  return blocks.join('\n');
}
