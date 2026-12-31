// The domain model made out of a confirmed event storming result, one activity at a time. The worker groups the rule lines and names the
// groups last; this file numbers what it has to place, refuses a model that loses something, and writes the tables of the design from it.
import { createHash } from 'node:crypto';
import { ruleLines, toldFlows } from '../stakeholders/event-storming.mjs';
import { CONTEXT_DESIGN_MARKER } from './domain-model-gate.mjs';

export const MODEL_KINDS = { aggregate: 'Aggregate', entity: 'Entity', value: 'Value Object', service: 'Domain Service', outside: '외부 시스템' };
const KINDS = { aggregate: 'Entity', entity: 'Entity', value: 'Value Object', service: 'Domain Service', outside: '외부 시스템' };
const list = (value) => (Array.isArray(value) ? value : []);
const filled = (value) => typeof value === 'string' && value.trim() !== '';
const oneLine = (value) => String(value ?? '').replace(/\s+/g, ' ').trim();
const unique = (items) => [...new Set(items)];
const PASCAL = /^[A-Z][A-Za-z0-9]*$/, CAMEL = /^[a-z][A-Za-z0-9]*$/;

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
  return { biz, name: told.part.name, lines, commands, events, policies, flows, elsewhere: Object.fromEntries(elsewhere), digest: createHash('sha256').update(JSON.stringify([lines, flows])).digest('hex') };
}

export const MODEL_STEPS = 2; // a model made before the rules were grouped on their own is made again
const FACTS = 5, GROUPS = 3;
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
export const numberedGroups = (reply) => reply.groups.map(({ about, rules, facts, kept_by, breaks }, at) => ({ id: `G${at + 1}`, about, rules, facts, kept_by, breaks }));

// What the worker reads next: nothing it does not have to place or to know.
export const modelInput = (task, { context, groups = [], others = [], present = null, open = [] } = {}) => ({
  activity: `${task.biz} ${task.name}`, context, groups,
  rule_lines: Object.fromEntries(task.lines.map((line) => [line.ref, `${line.title}: ${line.line}`])),
  rules_kept_elsewhere: task.elsewhere, flows: task.flows,
  models_of_other_activities: others.map((model) => ({ name: model.name, korean: model.korean, kind: model.kind, purpose: model.purpose, states: list(model.states), holds: list(model.holds).map((item) => item.name), operations: list(model.operations).map((item) => item.name) })),
  ...(open.length ? { left_to_the_design: open } : {}), ...(present ? { present_model: present } : {}),
});

// One rule line, step or model on a line of its own: short to read, and easy to read in pieces.
export function inputText(input) {
  const put = (value, depth) => (depth && value && typeof value === 'object' && Object.keys(value).length
    ? (Array.isArray(value) ? `[\n${value.map((item) => put(item, depth - 1)).join(',\n')}\n]` : `{\n${Object.entries(value).map(([key, item]) => `${JSON.stringify(key)}: ${put(item, depth - 1)}`).join(',\n')}\n}`) : JSON.stringify(value));
  const flows = input.flows.map((flow) => `{"name": ${JSON.stringify(flow.name)}, "starts": ${JSON.stringify(flow.starts)}, "ends": ${JSON.stringify(flow.ends)}, "paths": [\n${flow.paths.map(({ steps, ...path }) => `{${JSON.stringify(path).slice(1, -1)}, "steps": ${put(steps, 1)}}`).join(',\n')}\n]}`).join(',\n');
  return `{\n${Object.entries(input).map(([key, value]) => `${JSON.stringify(key)}: ${key === 'flows' ? `[\n${flows}\n]` : put(value, 1)}`).join(',\n')}\n}\n`;
}

const every = (models, pick) => models.flatMap((model) => list(model.operations).flatMap((operation) => pick(operation).map((item) => ({ item, at: `${model.name}.${operation.name}`, model: model.name }))));
const allRefs = (operation) => [...list(operation.rules), ...list(operation.judged).flatMap((item) => list(item?.rules))];

// Every reason the model cannot be taken, all at once. `others`: models of other activities in the same context, by the same names.
export function modelProblems(task, reply, others = [], groups = null) {
  const problems = [], say = (text) => problems.push(text), models = list(reply?.models), actors = unique(task.commands.map((item) => item.actor));
  if (!models.length) return ['`models` is empty'];
  const known = new Map(others.map((model) => [model.name, model])), names = models.map((model) => model?.name), declared = new Set([...names, ...known.keys()]);
  for (const name of unique(names.filter((name, at) => names.indexOf(name) !== at))) say(`${name} is declared twice`);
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
    if (model.kind === 'service') need('why', 'why no aggregate or value knows enough to keep the rule');
    if (['entity', 'value'].includes(model.kind) && !earlier) {
      const owner = [...models, ...others].find((item) => item?.name === model.part_of);
      if (owner?.kind !== 'aggregate' && !(model.kind === 'value' && filled(model.used_by))) say(`${at}: \`part_of\` names the aggregate it belongs to${model.kind === 'value' ? ', or `used_by` says which operation makes or reads it' : ''}`);
      if (model.kind === 'entity' && !filled(model.identity?.name)) say(`${at}: \`identity\` needs \`name\` and \`meaning\``);
    }
    if (['aggregate', 'entity', 'value'].includes(model.kind) && !earlier && !list(model.holds).length) say(`${at}: \`holds\` is empty: name what it has to know to keep its rules`);
    for (const item of list(model.holds)) if (!CAMEL.test(item?.name ?? '') || !filled(item?.what) || !filled(item?.meaning)) say(`${at}: each of \`holds\` needs \`name\` (camelCase), \`what\` and \`meaning\``);
    for (const item of list(model.refers)) if (!declared.has(item?.model) || !filled(item?.why)) say(`${at}: \`refers\` names a model that is declared here or by another activity (a model of another context is declared with kind outside), and why: ${item?.model ?? ''}`);
    if (!list(model.operations).length && model.kind !== 'value' && !earlier) say(`${at}: \`operations\` is empty: a model that does nothing keeps no rule`);
    const ops = list(model.operations).map((item) => item?.name);
    for (const name of unique(ops.filter((name, index) => ops.indexOf(name) !== index))) say(`${at}.${name} is declared twice`);
    for (const operation of list(model.operations)) {
      if (!CAMEL.test(operation?.name ?? '')) say(`${at}: an operation name is one English camelCase word: ${operation?.name ?? ''}`);
      for (const field of ['takes', 'gives', 'does']) if (!filled(operation?.[field])) say(`${at}.${operation?.name}: \`${field}\` is missing`);
      for (const item of list(operation?.judged)) if (!list(item?.rules).length || !filled(item?.by) || !filled(item?.how)) say(`${at}.${operation?.name}: each of \`judged\` needs \`rules\`, \`by\` and \`how\`: what the model hands over before, or checks after, so that the rule is kept`);
    }
  }
  if (groups) problems.push(...groupedProblems(groups, models), ...copiedProblems(task, models));
  const lines = new Set(task.lines.map((line) => line.ref)), placed = every(models, allRefs);
  for (const { item, at } of placed) if (!lines.has(item)) say(`${at}: there is no rule line ${item}`);
  for (const line of task.lines) {
    const owners = unique(placed.filter((entry) => entry.item === line.ref).map((entry) => entry.model));
    if (!owners.length) say(`No model keeps ${line.ref} (${line.title}: ${line.line})`);
    if (owners.length > 1) say(`${line.ref} is kept by ${owners.join(' and ')}: one model keeps a rule, the others ask it or take its result`);
  }
  const taken = every(models, (operation) => list(operation.steps)), stepIds = new Set(task.commands.map((item) => item.id)), aside = list(reply?.actor_steps);
  for (const { item, at } of taken) if (!stepIds.has(item)) say(`${at}: there is no command ${item}`);
  for (const item of aside) if (!stepIds.has(item?.step) || !filled(item?.why)) say(`actor_steps: each needs \`step\` (a command id) and \`why\` no model has to know of it: ${item?.step ?? ''}`);
  for (const command of task.commands) {
    const by = taken.filter((entry) => entry.item === command.id).map((entry) => entry.at), left = aside.some((item) => item?.step === command.id);
    if (!by.length && !left) say(`No operation takes ${command.id} (${command.actor}: ${command.command}); a command no model has to know of goes into \`actor_steps\` with the reason`);
    if (by.length && left) say(`${command.id} is taken by ${by.join(', ')} and listed in actor_steps too`);
    if (by.length > 1) for (const event of command.events) if (!every(models, (operation) => list(operation.events)).some((entry) => entry.item === event && by.includes(entry.at))) say(`${command.id} is taken by ${by.join(' and ')}: say in \`events\` of one of them which makes ${event}`);
  }
  for (const { item, at } of every(models, (operation) => list(operation.events))) if (!task.events.some((event) => event.id === item && taken.some((entry) => entry.at === at && entry.item === event.command))) say(`${at}: ${item} is not an event of a command it takes`);
  const operations = new Set([...models, ...others].flatMap((model) => list(model?.operations).map((operation) => `${model.name}.${operation?.name}`)));
  for (const policy of task.policies) if (!list(reply?.reactions).some((item) => item?.policy === policy.id)) say(`\`reactions\` misses ${policy.id} (${policy.policy})`);
  for (const item of list(reply?.reactions)) if (!task.policies.some((policy) => policy.id === item?.policy) || !operations.has(item?.calls)) say(`reactions: \`policy\` is a policy id and \`calls\` a declared Model.operation: ${item?.policy ?? ''} → ${item?.calls ?? ''}`);
  return problems;
}

// Each group goes to one model as a whole. A model that takes a second one says what makes them one: apart is the rule, together the exception.
function groupedProblems(groups, models) {
  const problems = [], taken = models.flatMap((model) => list(model.groups).map((item) => ({ model, id: item?.id, why: item?.why })));
  for (const { model, id } of taken) if (!groups.some((group) => group.id === id)) problems.push(`${model.name}: there is no group ${id}`);
  for (const group of groups) {
    const owners = taken.filter((item) => item.id === group.id).map((item) => item.model);
    if (owners.length !== 1) { problems.push(`${group.id} (${group.about}) is taken by ${owners.length} models; it goes to one, in its \`groups\``); continue; }
    for (const { item, at, model } of every(models, allRefs)) if (group.rules.includes(item) && model !== owners[0].name) problems.push(`${at} keeps ${item}, which belongs to ${group.id} of ${owners[0].name}`);
  }
  for (const model of models) {
    if (list(model.groups).length > GROUPS) problems.push(`${model.name} takes ${model.groups.length} groups (${model.groups.map((item) => groups.find((group) => group.id === item?.id)?.about ?? item?.id).join(' / ')}): a model that keeps that much is several. Divide it by what each group has to know`);
    const both = unique(list(model.operations).flatMap((operation) => list(operation.rules)).filter((ref) => list(model.operations).some((operation) => list(operation.judged).some((item) => list(item?.rules).includes(ref)))));
    if (both.length) problems.push(`${model.name}: ${both.join(', ')} stand in \`rules\` and in \`judged\`: either the model can tell by what it holds, or somebody judges it`);
  }
  for (const model of models) if (list(model.groups).length > 1 && model.kind !== 'service') for (const item of model.groups.slice(1)) if (!filled(item?.why)) problems.push(`${model.name}: \`why\` is missing for ${item?.id}: which two things happening at once would break a rule if this group had a model of its own. Without such a case it is a model of its own`);
  return problems;
}

// The picture of the flows written once more is no model.
function copiedProblems(task, models) {
  const problems = [], commands = new Set(task.commands.map((item) => oneLine(item.command))), hows = new Map();
  for (const model of models) {
    const operations = list(model.operations), steps = operations.flatMap((operation) => list(operation.steps));
    const copied = operations.filter((operation) => commands.has(oneLine(operation?.does)));
    if (copied.length) problems.push(`${model.name}: ${copied.map((item) => item.name).join(', ')} only repeat${copied.length > 1 ? '' : 's'} the words of a command in \`does\`: say what the model decides or changes`);
    if (steps.length > 4 && operations.length >= steps.length) problems.push(`${model.name}: one operation for each command. An operation is one thing the model decides or changes: commands that need the same decision take the same operation, and what only speaks or prepares goes to \`actor_steps\``);
    for (const operation of operations) for (const item of list(operation.judged)) hows.set(oneLine(item?.how), [...(hows.get(oneLine(item?.how)) ?? []), `${model.name}.${operation.name}`]);
  }
  for (const [how, at] of hows) if (how && at.length > 1) problems.push(`${at.join(', ')}: the same \`how\` ("${how}") for different operations tells nothing: say for each what is handed over or checked`);
  return problems;
}

const madeBy = (task, models, model, operation) => list(operation.steps).flatMap((id) => {
  const command = task.commands.find((item) => item.id === id), shared = every(models, (item) => list(item.steps)).filter((entry) => entry.item === id).length > 1;
  return command.events.filter((event) => !shared || list(operation.events).includes(event));
}).map((id) => task.events.find((item) => item.id === id).event);

// What is kept: the words instead of the ids, so that the result reads the same after the picture is made again.
export function keptModel(task, reply, context, groups = []) {
  const line = (ref) => { const { rule, title, line: text } = task.lines.find((item) => item.ref === ref); return { ref, rule, title, line: text }; }, models = list(reply.models);
  return { biz: task.biz, name: task.name, context, digest: task.digest, steps: MODEL_STEPS, reply,
    models: models.map((model) => ({ ...model, groups: list(model.groups).map((item) => ({ about: groups.find((group) => group.id === item.id)?.about ?? item.id, ...(item.why ? { why: item.why } : {}) })), operations: list(model.operations).map((operation) => ({ ...operation, rules: list(operation.rules).map(line), judged: list(operation.judged).map((item) => ({ ...item, rules: item.rules.map(line) })),
      steps: list(operation.steps).map((id) => { const { actor, command } = task.commands.find((item) => item.id === id); return { actor, command }; }), events: madeBy(task, models, model, operation) })) })),
    reactions: list(reply.reactions).map((item) => ({ policy: task.policies.find((policy) => policy.id === item.policy).policy, calls: item.calls })),
    actor_steps: list(reply.actor_steps).map((item) => { const { actor, command } = task.commands.find((step) => step.id === item.step); return { actor, command, why: item.why }; }),
    elsewhere: task.elsewhere };
}

// The models of a context, each once: an activity that adds to a model another one declared gives only what it adds.
export function contextModels(entries) {
  const merged = new Map();
  for (const entry of entries) for (const model of entry.models) {
    const before = merged.get(model.name);
    const joined = (field) => { const all = [...list(before?.[field]), ...list(model[field])]; return all.filter((item, at) => all.findIndex((other) => (other.name ?? other.model ?? other) === (item.name ?? item.model ?? item)) === at); };
    const operations = [...list(before?.operations)];
    for (const operation of model.operations) { const at = operations.findIndex((item) => item.name === operation.name); if (at < 0) operations.push(operation); else operations[at] = { ...operations[at], rules: [...operations[at].rules, ...operation.rules], judged: [...operations[at].judged, ...operation.judged], steps: [...operations[at].steps, ...operation.steps], events: unique([...operations[at].events, ...operation.events]) }; }
    merged.set(model.name, { ...model, ...before, biz: unique([...(before?.biz ?? []), entry.biz]), holds: joined('holds'), states: joined('states'), refers: joined('refers'), operations });
  }
  return [...merged.values()];
}

const byRule = (items) => unique(items.map((item) => item.rule)).map((rule) => { const own = items.filter((item) => item.rule === rule); return `${rule} ${own[0].title}: ${own.map((item) => item.line).join(' / ')}`; });
// One activity as the user looks at it: what each model keeps, why it is one model, and where every rule went.
export function modelDocument(entries) {
  const out = ['# 도메인 모델', ''];
  for (const entry of entries) {
    out.push(`## ${entry.biz} ${entry.name}`, '', '| 모델 | 종류 | 맡은 일 |', '|---|---|---|', ...entry.models.map((model) => `| ${oneLine(model.korean ?? model.name)} (\`${model.name}\`) | ${MODEL_KINDS[model.kind]} | ${oneLine(model.purpose ?? '다른 업무에서 정한 모델에 동작을 더한다')} |`), '');
    for (const model of entry.models) {
      out.push(`### ${oneLine(model.korean ?? model.name)} (${model.name})`, '');
      if (model.identity) out.push(`- 하나를 구별하는 것: ${oneLine(model.identity.meaning)}`);
      if (model.part_of) out.push(`- 속한 곳: ${model.part_of}`);
      if (model.used_by) out.push(`- 쓰는 곳: ${oneLine(model.used_by)}`);
      if (model.together) out.push(`- 함께 지키는 이유: ${oneLine(model.together)}`);
      if (model.instead) out.push(`- 다르게 묶지 않은 이유: ${oneLine(model.instead)}`);
      if (model.why) out.push(`- 따로 둔 이유: ${oneLine(model.why)}`);
      if (list(model.groups).length) out.push('- 맡은 규칙 묶음', ...model.groups.map((item) => `  - ${oneLine(item.about)}${item.why ? `: ${oneLine(item.why)}` : ''}`));
      if (list(model.states).length) out.push('- 상태 변화', ...model.states.map((item) => `  - ${oneLine(item)}`));
      if (list(model.holds).length) out.push('- 가진 정보', ...model.holds.map((item) => `  - ${oneLine(item.what)}: ${oneLine(item.meaning)}`));
      if (list(model.refers).length) out.push('- 다른 모델 참조', ...model.refers.map((item) => `  - ${item.model}: ${oneLine(item.why)}`));
      out.push('');
      for (const operation of model.operations) {
        out.push(`#### ${oneLine(operation.does)} (${operation.name})`, '', ...operation.steps.map((step) => `- 커맨드: ${step.actor} — ${step.command}`), ...(operation.events.length ? [`- 이벤트: ${unique(operation.events).join(' / ')}`] : []), `- 받는 것: ${oneLine(operation.takes)}`, `- 돌려주는 것: ${oneLine(operation.gives)}`);
        if (operation.rules.length) out.push('- 모델이 지키는 규칙', ...byRule(operation.rules).map((item) => `  - ${item}`));
        for (const item of operation.judged) out.push(`- ${oneLine(item.by)}의 판단에 맡기는 규칙`, ...byRule(item.rules).map((rule) => `  - ${rule}`), `  - 지켜지게 하는 방법: ${oneLine(item.how)}`);
        out.push('');
      }
    }
    if (entry.reactions.length) out.push('### 이벤트 뒤에 저절로 이어지는 일', '', ...entry.reactions.map((item) => `- ${item.policy} → \`${item.calls}\``), '');
    if (entry.actor_steps.length) out.push('### 모델이 알 필요 없는 커맨드', '', ...entry.actor_steps.map((item) => `- ${item.actor} — ${item.command}: ${oneLine(item.why)}`), '');
    const where = every(entry.models, (operation) => [...operation.rules, ...operation.judged.flatMap((item) => item.rules)]), rules = unique(where.map(({ item }) => `${item.rule} ${item.title}`));
    out.push('### 규칙이 들어간 곳', '', '| 규칙 | 지키는 동작 |', '|---|---|', ...rules.map((rule) => `| ${rule} | ${unique(where.filter(({ item }) => `${item.rule} ${item.title}` === rule).map(({ at }) => at)).join(', ')} |`), '');
    if (Object.keys(entry.elsewhere).length) out.push(`다른 업무가 지키는 규칙: ${Object.keys(entry.elsewhere).join(', ')}`, '');
  }
  return `${out.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd()}\n`;
}

const cell = (value) => oneLine(value).replace(/(?<!\\)\|/g, '\\|').replace(/</g, '&lt;'), bullets = (items) => (items.length ? `<ul>${items.map((item) => `<li>${item}</li>`).join('')}</ul>` : '');
const row = (cells) => `| ${cells.join(' | ')} |`, table = (head, rows) => [row(head), row(head.map(() => '---')), ...rows];
function contextTables(id, models) {
  const aggregates = models.filter((model) => model.kind === 'aggregate');
  const model = (item) => row([item.name, KINDS[item.kind], item.biz.join(', '), item.identity ? item.identity.name : `해당 없음 — ${{ value: '값으로 비교', service: '상태 없음', outside: '다른 업무 경계가 소유' }[item.kind]}`,
    bullets([`한국어 용어: ${cell(item.korean)} — ${cell(item.purpose)}`, ...(item.identity && !list(item.holds).some((held) => held.name === item.identity.name) ? [{ name: item.identity.name, what: '식별', meaning: item.identity.meaning }] : []).concat(list(item.holds)).map((held) => `<code>${held.name}: ${cell(held.what)}</code> — ${cell(held.meaning)}`)]),
    bullets(item.operations.map((operation) => `<code>${operation.name}(${cell(operation.takes).replace(/[()]/g, ' ')}) → ${cell(operation.gives)}</code> — ${cell(operation.does)}`)) || '없음 — 다른 모델이 만들고 읽는다']);
  const kept = every(models, (operation) => [...operation.rules, ...operation.judged.flatMap((item) => item.rules)]);
  const rules = unique(kept.map(({ item }) => item.rule)).sort((a, b) => a.localeCompare(b, 'en', { numeric: true })).map((rule) => {
    // One row for a rule: the operation that keeps the most of its lines answers for it.
    const own = kept.filter(({ item }) => item.rule === rule), places = unique(own.map(({ at }) => at)).sort((a, b) => own.filter((entry) => entry.at === b).length - own.filter((entry) => entry.at === a).length), first = own.find(({ at }) => at === places[0]);
    return row([first.model, `${rule} ${cell(first.item.title)}${places.length > 1 ? ` (함께 지킴: ${places.slice(1).join(', ')})` : ''}`, `[요구사항](requirements.md)`, places[0]]);
  });
  const parts = (item) => models.filter((other) => ['entity', 'value'].includes(other.kind) && other.part_of === item.name).map((other) => other.name);
  return { '도메인 모델': table(['모델', '종류', '업무', '식별자', '필드·구성 값', '메서드'], models.map(model)),
    Aggregate: [...(aggregates.length ? table(['Aggregate', 'Root', '구성원', '다른 Aggregate 참조'], aggregates.map((item) => row([item.name, item.name, [item.name, ...parts(item)].join(', '), list(item.refers).map((other) => `${other.model} — ${cell(other.why)}`).join('<br>') || '없음 — 혼자 규칙을 지킨다']))) : ['해당 없음 — 상태와 생애주기를 가진 모델이 없다']),
      ...(models.some((item) => ['aggregate', 'entity', 'value'].includes(item.kind)) ? ['', `클래스 다이어그램 [PlantUML](diagrams/${id}.class.puml) · [SVG](diagrams/${id}.class.svg)`] : [])],
    '규칙 책임': table(['소유 모델', '규칙', '근거', '담당 메서드'], rules) };
}

// The design with the three model tables of every context made anew; everything else in it stays as it is.
export function designWithModels(text, entries, planSetId) {
  let blocks = (filled(text) ? text : `# 전술 설계\n\n${CONTEXT_DESIGN_MARKER}\n\n- 요구사항 [requirements.md](requirements.md)\n- plan set \`${planSetId}\`\n`).split(/^(?=## )/m).map((block) => `${block.trimEnd()}\n`);
  for (const id of unique(entries.map((entry) => entry.context))) {
    const tables = contextTables(id, contextModels(entries.filter((entry) => entry.context === id))), made = Object.entries(tables).map(([title, lines]) => `### ${title}\n\n${lines.join('\n')}\n`);
    let at = blocks.findIndex((block) => block.split('\n')[0].trim() === `## BC ${id}`);
    if (at < 0) { const last = blocks.findLastIndex((block) => /^## BC /.test(block)); at = (last < 0 ? 0 : last) + 1; blocks.splice(at, 0, `## BC ${id}\n`); }
    const [head, ...sections] = blocks[at].split(/^(?=### )/m).map((section) => `${section.trimEnd()}\n`);
    blocks[at] = [head, ...made, ...sections.filter((section) => !Object.hasOwn(tables, section.split('\n')[0].slice(4).trim()))].join('\n');
  }
  return blocks.join('\n');
}
