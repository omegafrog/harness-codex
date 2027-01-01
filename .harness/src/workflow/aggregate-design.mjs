// The models of one context become aggregates: what is saved together, and what follows later. Each step is done by somebody fresh,
// who gets this context alone; the code compares what can be compared, a reader looks for rules that separate saves would break.
import { createHash } from 'node:crypto';
import { classText, contextModels, list } from './design-model.mjs';

export const AGGREGATE_GUIDE = '.harness/internal-skills/tactical-design/references/aggregates.md';
export const AGGREGATE_LOOKS = 3;
export const AGGREGATE_PART = 'Return one JSON object with only what changes against your earlier message: `changed` with the entries of `aggregates`, `others` and `between` that change, each of them whole, `removed` with the names (or "A.x → B.y") of those that go, and `answers` when you were given findings. What you leave out stays as you gave it.';
const filled = (value) => typeof value === 'string' && value.trim().length > 0, unique = (items) => [...new Set(items)], line = (text) => String(text ?? '').replace(/\s+/g, ' ').trim();
const modelOf = (member) => String(member ?? '').split('.')[0], rulesOf = (operation) => [...list(operation.rules), ...list(operation.judged).flatMap((item) => list(item.rules))];

// Everything of a context the boundaries are decided by, with what the code can already tell.
export function contextFacts(entries) {
  const models = contextModels(entries), main = models.filter((model) => !['value', 'enum'].includes(model.kind)), kind = new Map(models.map((model) => [model.name, model.kind]));
  const rules = new Map(), keeps = new Map(), commands = new Map();
  for (const model of main) for (const operation of list(model.operations)) {
    const at = `${model.name}.${operation.name}`;
    keeps.set(at, unique(rulesOf(operation).map((rule) => { rules.set(rule.ref, rule); return rule.ref; })));
    for (const step of list(operation.steps)) { const key = `${step.actor}: ${step.command}`, known = commands.get(key) ?? { at: [], events: [] }; commands.set(key, { at: unique([...known.at, at]), events: unique([...known.events, ...list(operation.events).map((event) => (typeof event === 'string' ? event : event.event))]) }); }
  }
  const members = new Set(main.flatMap((model) => [...list(model.fields), ...list(model.operations)].map((item) => `${model.name}.${item.name}`)));
  return { models, main, kind, rules, keeps, commands, members, aggregates: main.filter((model) => model.kind === 'aggregate').map((model) => model.name),
    digest: createHash('sha256').update(JSON.stringify(main.map((model) => [model.name, model.kind, list(model.fields).map((item) => [item.name, item.type]), list(model.operations).map((item) => [item.name, list(item.params).map((param) => param.type), item.returns])]))).digest('hex') };
}

export function aggregateInput(context, entries, facts, { decision = null, findings = [], answers = [] } = {}) {
  const several = [...facts.commands].filter(([, { at }]) => unique(at.map(modelOf).filter((name) => facts.kind.get(name) === 'aggregate')).length > 1);
  return {
    context: `${context} (${entries.map((entry) => `${entry.biz} ${entry.name}`).join(', ')})`,
    rules: Object.fromEntries([...facts.rules].map(([ref, rule]) => [ref, `${rule.title}: ${rule.line}`])),
    classes: facts.main.map(classText).join('\n\n'),
    values: facts.models.filter((model) => !facts.main.includes(model)).map((model) => `${model.name} ${model.korean}: ${[...list(model.fields), ...list(model.values)].map((item) => item.name).join(', ')}`),
    keeps: Object.fromEntries([...facts.keeps].filter(([, refs]) => refs.length)),
    reasons: Object.fromEntries(facts.main.map((model) => [model.name, [model.together, model.instead, model.why].filter(filled).map(line)]).filter(([, texts]) => texts.length)),
    commands: [...facts.commands].map(([command, { at, events }]) => `${command} → ${at.join(', ')}${events.length ? ` → ${events.join(', ')}` : ''}`),
    after_events: entries.flatMap((entry) => list(entry.reactions).map((item) => `${item.policy} → ${item.calls}`)),
    touch_several_aggregates: several.map(([command]) => command),
    ...(decision ? { decision } : {}), ...(findings.length ? { findings } : {}), ...(answers.length ? { answers } : {}),
  };
}

// Where each model ends up: the aggregate that holds it, or null when it is none any more.
function homes(decision) {
  const home = new Map();
  for (const item of list(decision.aggregates)) for (const name of [item.name, ...list(item.holds)]) home.set(name, item.name);
  for (const item of list(decision.others)) home.set(item.name, item.becomes === 'service' ? null : item.of ?? null);
  return home;
}
const takenBy = (decision, member) => list(decision.aggregates).find((item) => list(item.takes).includes(member))?.name;
const homeOf = (decision, facts) => { const home = homes(decision); return (member) => takenBy(decision, member) ?? (home.has(modelOf(member)) ? home.get(modelOf(member)) : null); };

// What can only be meant one way is put right here: to send it back costs a call and changes nothing of the boundaries.
export function tidied(facts, decision) {
  if (!Array.isArray(decision?.aggregates)) return decision;
  const where = homeOf(decision, facts), at = (member) => { if (facts.members.has(member)) return member; const [name, part] = String(member ?? '').split('.'), found = list(decision.aggregates.find((item) => item?.name === name)?.holds).map((held) => `${held}.${part}`).filter((one) => facts.members.has(one)); return found.length === 1 ? found[0] : member; };
  const kept = (ref, name) => { const keepers = [...facts.keeps].filter(([, refs]) => refs.includes(ref)).map(([member]) => member); return !keepers.length || keepers.some((member) => where(member) === name); };
  const between = list(decision.between).map((item) => ({ ...item, from: at(item?.from), to: at(item?.to) })).filter((item) => !where(item.from) || where(item.from) !== where(item.to));
  return { ...decision, between, aggregates: decision.aggregates.map((item) => ({ ...item, together: list(item?.together).map((part) => { const own = list(part?.rules).filter((ref) => kept(ref, item.name)); return own.length ? { ...part, rules: own } : part; }) })) };
}

export function aggregateProblems(facts, decision) {
  const problems = [], say = (text) => problems.push(text), aggregates = list(decision?.aggregates), others = list(decision?.others), between = list(decision?.between);
  if (!aggregates.length) return ['`aggregates` is empty'];
  const known = new Set(facts.main.map((model) => model.name)), where = homeOf(decision, facts);
  const named = [...aggregates.flatMap((item) => [item?.name, ...list(item?.holds)]), ...others.map((item) => item?.name)];
  for (const name of facts.aggregates) { const times = named.filter((item) => item === name).length; if (times !== 1) say(`${name} is placed ${times} times: once, as a name or in \`holds\` of \`aggregates\`, or in \`others\``); }
  for (const name of unique(named.filter((item) => !known.has(item)))) if (!aggregates.some((item) => item?.name === name && list(item.takes).length)) say(`${name}: there is no such model; an aggregate that is new names in \`takes\` what it takes out of others (Model.member)`);
  for (const member of aggregates.flatMap((item) => list(item?.takes))) if (!facts.members.has(member)) say(`takes: there is no ${member}`);
  for (const item of aggregates) {
    const at = item?.name ?? '(no name)', together = list(item?.together);
    if (!together.length) say(`${at}: \`together\` is empty: which rules break when this is not saved as one. Without any it is no aggregate`);
    for (const part of together) {
      for (const ref of list(part?.rules)) { const keepers = [...facts.keeps].filter(([, refs]) => refs.includes(ref)).map(([member]) => member); if (!keepers.length) say(`${at}: there is no rule ${ref}`); else if (!keepers.some((member) => where(member) === item.name)) say(`${at}: ${ref} is kept by ${keepers.join(', ')}, which is not in it`); }
      if (!list(part?.rules).length || !filled(part?.why)) say(`${at}: each of \`together\` needs \`rules\` and \`why\``);
    }
    // Each one that joins needs a rule that ties it to the rest, not one rule for all of them.
    const joins = list(item?.holds).filter((name) => facts.aggregates.includes(name)), tied = new Set([item?.name]), ties = together.map((part) => unique([...facts.keeps].filter(([, refs]) => refs.some((ref) => list(part?.rules).includes(ref))).map(([member]) => modelOf(member)).filter((name) => name === item.name || joins.includes(name))));
    for (let round = 0; round < ties.length; round += 1) for (const tie of ties) if (tie.some((name) => tied.has(name))) for (const name of tie) tied.add(name);
    for (const name of joins.filter((one) => facts.aggregates.includes(item.name) && !tied.has(one))) say(`${at} joins ${name}, but no entry of \`together\` has a rule of it with one of the rest: what breaks when they are saved apart? If nothing does, leave it apart`);
    if (!filled(item?.at_once)) say(`${at}: \`at_once\` is missing: who may change one of it at the same moment, and what happens then`);
    if (!known.has(item?.name) && !filled(item?.korean)) say(`${at}: \`korean\` is missing`);
  }
  for (const item of others) if (!['service', 'entity', 'value'].includes(item?.becomes) || !filled(item?.why) || (item.becomes === 'entity' && !aggregates.some((one) => one.name === item.of))) say(`others ${item?.name}: needs \`becomes\` (service, entity or value), \`why\`, and for an entity in \`of\` the aggregate it belongs to`);
  for (const item of between) {
    const at = `between ${item?.from} → ${item?.to}`;
    for (const member of [item?.from, item?.to]) if (!facts.members.has(member)) say(`${at}: there is no ${member}`);
    if (!['same', 'later'].includes(item?.when)) say(`${at}: \`when\` is same or later`);
    if (item?.when === 'same' && !(list(item.rules).length && list(item.rules).every((ref) => facts.rules.has(ref)))) say(`${at}: two aggregates are saved as one only when a rule asks for it: name it in \`rules\`; if it does, look whether they are one aggregate`);
    if (!filled(item?.meanwhile)) say(`${at}: \`meanwhile\` is missing: what is seen until the second is done, and what happens when it fails`);
  }
  for (const [command, { at }] of facts.commands) {
    const touched = unique(at.map(where).filter(Boolean));
    if (touched.length < 2) continue;
    const linked = new Set([touched[0]]);
    for (let round = 0; round < touched.length; round += 1) for (const item of between) { const [from, to] = [where(item.from), where(item.to)]; if (linked.has(from) && touched.includes(to)) linked.add(to); if (linked.has(to) && touched.includes(from)) linked.add(from); }
    if (touched.some((name) => !linked.has(name))) say(`"${command}" changes ${touched.join(', ')}: \`between\` says for each of them what goes first and whether the next is saved with it or later`);
  }
  return problems;
}

// A correction gives only what changes: entries by their name, links by their two ends.
export function mergedDecision(before, reply) {
  if (!before || Array.isArray(reply?.aggregates)) return reply;
  const gone = new Set(list(reply?.removed)), changed = reply?.changed ?? {}, link = (item) => `${item?.from} → ${item?.to}`;
  const merge = (key, id) => [...list(before[key]).filter((item) => !gone.has(id(item))).map((item) => list(changed[key]).find((more) => id(more) === id(item)) ?? item), ...list(changed[key]).filter((more) => !list(before[key]).some((item) => id(item) === id(more)))];
  const name = (item) => item?.name;
  return { aggregates: merge('aggregates', name), others: merge('others', name), between: merge('between', link), answers: [...list(before.answers), ...list(reply?.answers)] };
}

export function readingProblems(facts, answer, before) {
  const told = (id) => list(answer?.findings).find((item) => item?.id === id);
  if (!Array.isArray(answer?.findings)) return ['`findings` is missing; [] when every rule holds'];
  const fresh = before ? list(answer.broken) : answer.findings;
  return [...list(before).filter((item) => typeof told(item.id)?.closed !== 'boolean' || (told(item.id).closed === false && !filled(told(item.id).why))).map((item) => `findings misses ${item.id}: closed true or false, and \`why\` when it is not`),
    ...fresh.flatMap((item, at) => (!list(item?.rules).length || item.rules.some((ref) => !facts.rules.has(ref)) || !filled(item?.case) || !filled(item?.needs) ? [`${before ? 'broken' : 'findings'}[${at}] needs \`rules\` (ids of rules), \`at\`, \`case\` and \`needs\``] : []))];
}
export function stillOpen(answer, before = null, last = 0) {
  const number = (items, from) => list(items).map(({ rules, at, case: situation, needs }, index) => ({ id: `F${from + index + 1}`, rules, at: at ?? '', case: situation, needs }));
  if (!before) return number(answer.findings, 0);
  return [...before.filter((item) => answer.findings.find((one) => one.id === item.id)?.closed === false).map((item) => ({ ...item, still: answer.findings.find((one) => one.id === item.id).why })), ...number(answer.broken, last)];
}

// What the models have to become, in the words the maker of a model takes, for one activity.
export function modelChanges(entries, facts, decision, biz) {
  const mine = new Set(list(entries.find((entry) => entry.biz === biz)?.models).map((model) => model.name)), said = [];
  for (const item of list(decision.aggregates)) {
    const joined = list(item.holds).filter((name) => facts.kind.get(name) === 'aggregate');
    if (joined.length && [item.name, ...joined].some((name) => mine.has(name))) said.push(`${joined.join(', ')}을(를) ${item.name} 하나로 합쳐. 이유: ${list(item.together).map((part) => line(part.why)).join(' ')}`);
    if (list(item.takes).some((member) => mine.has(modelOf(member)))) said.push(`${item.takes.join(', ')}을(를) 떼어 새 aggregate ${item.name}(${line(item.korean)})로 만들어. 이유: ${list(item.together).map((part) => line(part.why)).join(' ')}`);
  }
  for (const item of list(decision.others)) if (mine.has(item.name) && facts.kind.get(item.name) !== item.becomes) said.push(`${item.name}은(는) aggregate가 아니라 ${item.becomes === 'entity' ? `${item.of} 안의 entity` : item.becomes === 'value' ? 'value' : '상태 없는 service'}로 바꿔. 이유: ${line(item.why)}`);
  return said.length ? `어그리거트 경계에 맞춰 모델을 고쳐 줘. ${said.join(' ')} 규칙과 나머지 모델은 그대로 둬.` : null;
}
export const changedActivities = (entries, facts, decision) => entries.map((entry) => entry.biz).filter((biz) => modelChanges(entries, facts, decision, biz));

// What the user looks at.
export function aggregateDocument(parts) {
  const out = ['# 어그리거트', ''], KIND = { service: '상태 없는 서비스', value: '값' };
  for (const { context, entries, facts, decision, open } of parts) {
    const where = homeOf(decision, facts), korean = (name) => facts.models.find((model) => model.name === name)?.korean ?? list(decision.aggregates).find((item) => item.name === name)?.korean ?? name, title = (name) => `${line(korean(name))} (${name})`;
    const rule = (ref) => { const item = facts.rules.get(ref); return `${ref} ${item.title}: ${item.line}`; }, joined = decision.aggregates.filter((item) => list(item.holds).some((name) => facts.kind.get(name) === 'aggregate')), split = decision.aggregates.filter((item) => list(item.takes).length);
    const moved = list(decision.others).filter((item) => facts.kind.get(item.name) !== item.becomes);
    out.push(`## ${context}`, '', `업무: ${entries.map((entry) => `${entry.biz} ${entry.name}`).join(', ')}`, '', `어그리거트 ${facts.aggregates.length}개 → ${decision.aggregates.length}개`, '');
    out.push('### 지금 모델에서 바뀌는 것', '', ...(joined.length + split.length + moved.length ? [...joined.map((item) => `- **합침**: ${list(item.holds).filter((name) => facts.kind.get(name) === 'aggregate').map(title).join(', ')} → ${title(item.name)}`), ...split.map((item) => `- **나눔**: ${item.takes.map((member) => `\`${member}\``).join(', ')} → ${title(item.name)}`), ...moved.map((item) => `- **어그리거트 아님**: ${title(item.name)} → ${item.becomes === 'entity' ? `${title(item.of)} 안의 엔티티` : KIND[item.becomes]}\n  - ${line(item.why)}`)] : ['- 없음']), '');
    for (const item of decision.aggregates) {
      const model = facts.models.find((one) => one.name === item.name), commands = [...facts.commands].filter(([, { at }]) => at.some((member) => where(member) === item.name)), inside = facts.models.filter((one) => one.part_of === item.name || list(item.holds).includes(one.name));
      out.push(`### ${title(item.name)}`, '', ...(filled(model?.purpose) ? [line(model.purpose), ''] : []), '**함께 저장해야 하는 이유**', '', ...item.together.map((part) => `- ${line(part.why)}\n${part.rules.map((ref) => `  - ${rule(ref)}`).join('\n')}`), '');
      if (inside.length) out.push(`**안에 든 것**: ${inside.map((one) => title(one.name)).join(', ')}`, '');
      if (list(model?.states).length) out.push('**상태 변화**', '', ...model.states.map((state) => `- ${state.from} → ${state.to}: ${line(state.when)}`), '');
      if (commands.length) out.push('**커맨드와 이벤트**', '', ...commands.map(([command, { events }]) => `- ${command}${events.length ? ` → ${events.join(', ')}` : ''}`), '');
      out.push(`**동시에 바뀔 때**: ${line(item.at_once)}`, '');
      if (list(item.refers).length) out.push(`**ID로 가리키는 것**: ${item.refers.map((one) => `${one.name} (${line(one.why)})`).join(', ')}`, '');
    }
    if (list(decision.between).length) out.push('### 어그리거트 사이 연결', '', ...decision.between.map((item) => `- \`${item.from}\` → \`${item.to}\`: **${item.when === 'same' ? '함께 저장' : '나중에 이어서'}**\n  - ${line(item.meanwhile)}${list(item.rules).length ? `\n${item.rules.map((ref) => `  - ${rule(ref)}`).join('\n')}` : ''}`), '');
    if (list(open).length) out.push('### 검토에서 남은 점', '', ...open.map((item) => `- ${item.rules.join(', ')}${item.at ? ` (\`${item.at}\`)` : ''}: ${line(item.still ?? item.case)} → ${line(item.needs)}`), '');
  }
  return `${out.join('\n').trimEnd()}\n`;
}
