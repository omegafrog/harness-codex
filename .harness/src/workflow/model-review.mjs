// A fresh reader looks once whether a model keeps its rules, and once more at what it found. After that the user sees what is left:
// a third look would only make the rounds longer.
import { classText, list, modelInput } from './design-model.mjs';

export const REVIEW_GUIDE = '.harness/internal-skills/tactical-design/references/model-review.md';
const filled = (value) => typeof value === 'string' && value.trim().length > 0;
const members = (models) => new Set(models.flatMap((model) => [model.identity?.name, ...list(model.fields).map((item) => item.name), ...list(model.operations).map((item) => item.name)].filter(Boolean).map((name) => `${model.name}.${name}`).concat(model.name)));

// `models`: those of this activity, joined with what other activities gave to the same ones.
export function reviewInput(task, models, reply, { context, before = null } = {}) {
  const { activity, rule_lines, rules_kept_elsewhere, flows } = modelInput(task, { context });
  return {
    guide: REVIEW_GUIDE, sections: [before ? 'again' : 'first'], activity, rule_lines, rules_kept_elsewhere, flows, job: `review-${task.biz}`,
    classes: models.map(classText).join('\n\n'),
    placed: Object.fromEntries(list(reply.models).flatMap((model) => list(model.operations).map((operation) => [`${model.name}.${operation.name}`, [...list(operation.rules), ...list(operation.judged).flatMap((item) => list(item.rules))]])).filter(([, rules]) => rules.length)),
    runs_after_an_event: list(reply.reactions).map((item) => `${list(task.policies).find((policy) => policy.id === item.policy)?.policy ?? item.policy} → ${item.calls}`),
    ...(before ? { findings: before.findings, answers: list(reply.answers) } : {}),
  };
}

const pointProblems = (name, items, task) => list(items).flatMap((item, at) => [
  ...(!list(item?.rules).length || item.rules.some((ref) => !task.lines.some((line) => line.ref === ref)) ? [`${name}[${at}]: \`rules\` are ids of rule_lines`] : []),
  ...(!filled(item?.case) || !filled(item?.needs) ? [`${name}[${at}]: \`case\` and \`needs\` are missing`] : [])]);

// Every reason the answer of the reader cannot be taken.
export function reviewProblems(task, models, answer, before = null) {
  if (before) {
    const told = new Map(list(answer?.findings).map((item) => [item?.id, item]));
    return [...before.findings.filter((item) => typeof told.get(item.id)?.closed !== 'boolean').map((item) => `findings misses ${item.id}: closed true or false`), ...pointProblems('broken', answer?.broken, task)];
  }
  if (!Array.isArray(answer?.findings) || !answer.kept || typeof answer.kept !== 'object') return ['`kept` and `findings` are both needed; findings is [] when every rule is kept'];
  const known = members(models), found = new Set(answer.findings.flatMap((item) => list(item?.rules)));
  return [...task.lines.filter((line) => !found.has(line.ref) && !answer.kept[line.ref]).map((line) => `${line.ref} is neither in kept nor in a finding`),
    ...Object.entries(answer.kept).filter(([ref, at]) => !found.has(ref) && !String(at).split(',').every((name) => known.has(name.trim()))).map(([ref, at]) => `kept ${ref}: ${at} is no field or operation of the classes`), ...pointProblems('findings', answer.findings, task)];
}

const numbered = (items, from = 0) => list(items).map(({ rules, at, case: situation, needs }, index) => ({ id: `F${from + index + 1}`, rules, at: at ?? '', case: situation, needs }));
// What is open after a look: all of the first one, or what the correction left.
export function openFindings(answer, before = null) {
  if (!before) return numbered(answer.findings);
  const left = before.findings.filter((item) => !answer.findings.find((told) => told.id === item.id).closed);
  return [...left, ...numbered(answer.broken, before.findings.length)];
}
