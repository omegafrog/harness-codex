// A fresh reader looks once whether a model keeps its rules; after each correction another looks only at what was still open.
// It ends when nothing is, or after the last look, and the user sees what is left.
export const MODEL_LOOKS = 4;
import { asideLines, askedKeepers, classText, keeperInput, list, modelInput, receivedTypes } from './design-model.mjs';

export const REVIEW_GUIDE = '.harness/internal-skills/tactical-design/references/model-review.md';
const filled = (value) => typeof value === 'string' && value.trim().length > 0;
const allRules = (models) => models.flatMap((model) => list(model.operations)).flatMap((operation) => [...list(operation.rules), ...list(operation.judged).flatMap((item) => list(item.rules))]);
const members = (models) => new Set(models.flatMap((model) => [model.identity?.name, ...list(model.fields).map((item) => item.name), ...list(model.operations).map((item) => item.name)].filter(Boolean).map((name) => `${model.name}.${name}`).concat(model.name)));

// Of a model several activities share: what stands in it only because another one gave it. That one answers for it.
function givenByOthers(reply, others) {
  const parts = (model) => [...list(model?.fields), ...list(model?.operations)].map((item) => item.name), shared = list(reply.models).map((model) => [model, others.find((item) => item.name === model.name)]).filter(([, there]) => there);
  return Object.fromEntries(shared.map(([model, there]) => [`${model.name} (${list(there.biz).join(', ')})`, parts(there).filter((name) => !parts(model).includes(name))]).filter(([, names]) => names.length));
}
// `models`: those of this activity, joined with what other activities gave to the same ones.
export function reviewInput(task, models, reply, { context, before = null, others = [], changed = null, handed = [], keepers = [], relied = {} } = {}) {
  const { activity, rule_lines, rules_kept_elsewhere, flows, other_flows, models_of_other_activities } = modelInput(task, { context, others });
  // Whoever looks again needs the flows of the open points, not all.
  const open = new Set(list(before?.findings).flatMap((item) => list(item.rules)).concat(before && changed ? allRules(changed) : []).map((ref) => ref.split('.')[0])), touched = flows.filter((flow) => [...JSON.stringify(flow).matchAll(/"((?:INV|EX)-\d+)(?:\.\d+)?"/g)].some((match) => open.has(match[1])));
  return {
    guide: REVIEW_GUIDE, sections: [before ? 'again' : 'first'], activity, rule_lines, rules_kept_elsewhere, flows: before && touched.length ? touched : flows, ...(before ? {} : { other_flows, models_of_other_activities, reasons: Object.fromEntries(list(reply.models).map((model) => [model.name, [model.together, model.instead, model.why, ...list(model.groups).map((group) => group.why), ...list(model.refers).map((item) => item.why)].filter(filled)]).filter(([, texts]) => texts.length)) }), job: `review-${task.biz}`,
    classes: models.map(classText).join('\n\n'), ...((given) => (Object.keys(given).length ? { given_by_others: given } : {}))(givenByOthers(reply, others)),
    placed: Object.fromEntries(list(reply.models).flatMap((model) => list(model.operations).map((operation) => [`${model.name}.${operation.name}`, [...list(operation.rules), ...list(operation.judged).flatMap((item) => list(item.rules))]])).filter(([, rules]) => rules.length)),
    ...(list(reply.no_model).length ? { no_model: reply.no_model } : {}),
    // In full what the model takes; of the rest the name is enough to see that it is there.
    ...(handed.length ? { types_of_other_contexts: ((taken) => [...taken.map((item) => `${item.biz} ${item.name} ${item.korean}: ${[...item.fields, ...list(item.values)].join(', ')}`), ...handed.filter((item) => !taken.some((other) => other.name === item.name)).map((item) => `${item.biz} ${item.name} ${item.korean}`)])(receivedTypes(list(reply.models), handed)) } : {}),
    ...keeperInput(before ? askedKeepers(reply, keepers) : keepers, askedKeepers(reply, keepers)),
    ...(list(reply.kept_by_others).length ? { kept_by_others: reply.kept_by_others } : {}), ...(Object.keys(relied).length ? { others_rely_on: relied } : {}),
    runs_after_an_event: list(reply.reactions).map((item) => `${list(task.policies).find((policy) => policy.id === item.policy)?.policy ?? item.policy} → ${item.calls}`),
    ...(before ? { findings: before.findings.map(({ still, ...item }) => (still ? { ...item, left_last_time: still } : item)), answers: list(reply.answers) } : {}),
  };
}

const pointProblems = (name, items, task) => list(items).flatMap((item, at) => [
  ...(!list(item?.rules).length || item.rules.some((ref) => !task.lines.some((line) => line.ref === ref)) ? [`${name}[${at}]: \`rules\` are ids of rule_lines`] : []),
  ...(!filled(item?.case) || !filled(item?.needs) ? [`${name}[${at}]: \`case\` and \`needs\` are missing`] : [])]);

// Every reason the answer of the reader cannot be taken.
export function reviewProblems(task, models, answer, before = null, reply = null, keepers = []) {
  if (before) {
    const told = new Map(list(answer?.findings).map((item) => [item?.id, item]));
    // What is left of a wish stands in the words of the user; anything else is a point of its own.
    const plain = (text) => String(text ?? '').replace(/\s+/g, ' ').trim(), unsaid = before.findings.filter((item) => item.wish && told.get(item.id)?.closed === false && !(plain(told.get(item.id).not_done).length > 3 && plain(item.case).includes(plain(told.get(item.id).not_done))));
    return [...unsaid.map((item) => `${item.id} is the wish of the user: to leave it open, copy into not_done the words of it that are not done. When all of it is done it is closed; what else you saw goes to noticed`), ...pointProblems('noticed', answer?.noticed, task), ...before.findings.filter((item) => typeof told.get(item.id)?.closed !== 'boolean').map((item) => `findings misses ${item.id}: closed true or false`), ...before.findings.filter((item) => told.get(item.id)?.closed === false && !filled(told.get(item.id).why)).map((item) => `${item.id} is not closed: say in why what can still happen and what is missing`), ...pointProblems('broken', answer?.broken, task)];
  }
  if (!Array.isArray(answer?.findings) || !answer.kept || typeof answer.kept !== 'object') return ['`kept` and `findings` are both needed; findings is [] when every rule is kept'];
  if (!Array.isArray(answer.from_elsewhere)) return ['`from_elsewhere` is missing: each thing a rule line uses that a flow of other_flows made; [] when there is none'];
  if (!Array.isArray(answer.unasked) || answer.unasked.some((item) => !filled(item?.at) || !filled(item?.what))) return ['`unasked` is a list with `at` and `what` of each part of the model that no rule and no flow speaks of; [] when there is none'];
  const known = new Set([...members(models), ...members(askedKeepers(reply, keepers))]), found = new Set(answer.findings.flatMap((item) => list(item?.rules)));
  const outside = new Set(asideLines(reply));
  return [...task.lines.filter((line) => !found.has(line.ref) && !answer.kept[line.ref] && !outside.has(line.ref)).map((line) => `${line.ref} is neither in kept nor in a finding`),
    ...Object.entries(answer.kept).filter(([ref, at]) => !found.has(ref) && !outside.has(ref) && !String(at).split(',').every((name) => known.has(name.replace(/^\s*BIZ-\d+[\s:]+/, '').trim()))).map(([ref, at]) => `kept ${ref}: ${at} is no field or operation of the classes`), ...pointProblems('findings', answer.findings, task),
    ...answer.from_elsewhere.filter((item) => !list(item?.rules).length || !filled(item.what) || !(filled(item.at) ? item.at.split(',').every((name) => known.has(name.trim())) : item.rules.some((ref) => found.has(ref)))).map((item) => `from_elsewhere "${item?.what ?? ''}": needs rules, what, and in at the field or operation that takes it, as Model.member; where nothing takes it, leave at empty and make it a finding`)];
}

const numbered = (items, from = 0) => list(items).map(({ rules, at, case: situation, needs }, index) => ({ id: `F${from + index + 1}`, rules, at: at ?? '', case: situation, needs }));
// What is open after a look: all of the first one, or what the correction left.
export function openFindings(answer, before = null, others = []) {
  // What another activity gave to a model is asked for there.
  const theirs = members(others), unasked = list(answer.unasked).map((item) => ({ ...item, at: String(item.at).split(',').map((name) => name.trim()).filter((name) => !theirs.has(name)).join(', ') })).filter((item) => item.at);
  // What nothing asks for any more goes the same way as a broken rule.
  if (!before) return numbered([...answer.findings, ...unasked.map(({ at, what }) => ({ rules: [], at, case: `요구사항과 흐름에 없는 내용이다: ${what}`, needs: '이것을 말하는 필드, 인자, 타입, 설명을 모두 뺀다' }))]);
  const told = (item) => answer.findings.find((other) => other.id === item.id), left = before.findings.filter((item) => !told(item).closed).map((item) => ({ ...item, ...(item.wish && filled(told(item).at) ? { at: told(item).at } : {}), still: told(item).why.trim() }));
  return [...left, ...numbered(answer.broken, Math.max(0, before.last ?? 0, ...before.findings.map((item) => Number(item.id.slice(1)))))];
}
