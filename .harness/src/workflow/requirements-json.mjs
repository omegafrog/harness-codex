// ADR-016 D5: the BIZ items of a plan set live in docs/specs/<plan-set-id>/requirements.json; requirements.md renders from it.
// validate() and the passes guard return { code, why, fix } errors. The gates still read requirements.md (D5b migrates them).
import { gateError } from './gate-error.mjs';

export const REQUIREMENTS_JSON_SCHEMA_VERSION = 1;
export const REQUIREMENTS_JSON = 'requirements.json';
// The only stages whose workers may change an item's `passes`, and only that field.
export const PASSES_STAGES = Object.freeze(['tactical-code', 'e2e-test']);

const ITEM_FIELDS = ['id', 'context', 'actor', 'trigger', 'response', 'exceptions', 'done_when', 'passes'];
const BIZ_ID = /^BIZ-\d+$/;
const EX_ENTRY = /^EX-\d+\s+\S/;
const NONE_ENTRY = /^없음\s+[—–-]\s+\S/;
const AC_ENTRY = /^AC-\d+\s+\S/;
const nonEmpty = (value) => typeof value === 'string' && value.trim() !== '';

export const requirementsJsonPath = (planSetId) => `docs/specs/${planSetId}/${REQUIREMENTS_JSON}`;
export const isRequirementsJsonPath = (path) => typeof path === 'string' && /^docs\/specs\/[A-Za-z0-9][A-Za-z0-9._-]*\/requirements\.json$/.test(path);

export function validate(json, { path = REQUIREMENTS_JSON } = {}) {
  const errors = [];
  const add = (where, why, fix) => errors.push(gateError({ code: 'REQUIREMENTS_JSON_INVALID', path, id: where || undefined, why: `${path}${where ? ` ${where}` : ''}: ${why}`, fix: `Edit ${path}${where ? ` at ${where}` : ''}: ${fix}` }));
  if (!json || typeof json !== 'object' || Array.isArray(json)) { add('', 'the document is not a JSON object', 'write { schema_version, plan_set_id, items: [...] }'); return errors; }
  if (json.schema_version !== REQUIREMENTS_JSON_SCHEMA_VERSION) add('schema_version', `schema_version is ${JSON.stringify(json.schema_version)}`, `set schema_version to ${REQUIREMENTS_JSON_SCHEMA_VERSION}`);
  if (!nonEmpty(json.plan_set_id)) add('plan_set_id', 'plan_set_id is missing', 'set plan_set_id to the plan set id of this docs/specs directory');
  if (!Array.isArray(json.items)) { add('items', 'items is not an array', 'give items as an array of BIZ items'); return errors; }
  const ids = new Set();
  const entryIds = new Set();
  json.items.forEach((item, index) => {
    const where = nonEmpty(item?.id) ? item.id : `items[${index}]`;
    if (!item || typeof item !== 'object' || Array.isArray(item)) { add(where, 'the item is not an object', `give the item the fields ${ITEM_FIELDS.join(', ')}`); return; }
    const extra = Object.keys(item).filter((key) => !ITEM_FIELDS.includes(key));
    if (extra.length) add(where, `the item has unknown field(s) ${extra.join(', ')}`, `keep only ${ITEM_FIELDS.join(', ')}`);
    if (!BIZ_ID.test(item.id ?? '')) add(where, `id ${JSON.stringify(item.id)} is not a BIZ id`, 'give the item an id like BIZ-01');
    else if (ids.has(item.id)) add(where, `id ${item.id} is used twice`, 'give each item its own BIZ id and never reuse a removed one');
    ids.add(item.id);
    for (const field of ['context', 'actor', 'trigger', 'response']) {
      if (!nonEmpty(item[field])) add(where, `${field} is missing or empty`, `write ${field} as one non-empty sentence`);
    }
    const entries = (field, pattern, label, allowNone) => {
      const list = item[field];
      if (!Array.isArray(list) || list.some((entry) => typeof entry !== 'string')) { add(where, `${field} is not an array of strings`, `write ${field} as an array of "${label}-nn <text>" strings`); return; }
      if (!list.length) { add(where, `${field} is empty`, allowNone ? `add "${label}-nn <condition and observable result>" entries, or the single entry "없음 — <business reason>"` : `add at least one "${label}-nn <observable condition>" entry`); return; }
      if (allowNone && list.length === 1 && NONE_ENTRY.test(list[0].trim())) return;
      for (const entry of list) {
        if (!pattern.test(entry.trim())) { add(where, `${field} entry ${JSON.stringify(entry)} does not start with a ${label} id`, `write it as "${label}-nn <text>"`); continue; }
        const id = entry.trim().split(/\s+/)[0];
        if (entryIds.has(id)) add(where, `${id} is used twice`, `give ${id} one distinct id across requirements.json`);
        entryIds.add(id);
      }
    };
    entries('exceptions', EX_ENTRY, 'EX', true);
    entries('done_when', AC_ENTRY, 'AC', false);
    if (typeof item.passes !== 'boolean') add(where, 'passes is not a boolean', 'set passes to false; only tactical-code and e2e-test set it to true');
  });
  return errors;
}

// The BIZ part of requirements.md, rendered deterministically. Field labels match what the requirements gates parse
// (`### BIZ-nn` headings, `- 업무 주체:` actor before its first colon, EX/AC entries under 예외 시나리오 / 완료 조건).
export function render(json) {
  const oneLine = (value) => String(value ?? '').replace(/\s+/g, ' ').trim();
  return json.items.map((item) => [
    `### ${item.id}`,
    '',
    `- 컨텍스트: ${oneLine(item.context)}`,
    `- 업무 주체: ${oneLine(item.actor)}`,
    `- 시작 조건: ${oneLine(item.trigger)}`,
    `- 응답: ${oneLine(item.response)}`,
    '- 예외 시나리오:',
    ...item.exceptions.map((entry) => `  - ${oneLine(entry)}`),
    '- 완료 조건:',
    ...item.done_when.map((entry) => `  - ${oneLine(entry)}`),
    `- 통과: ${item.passes ? 'true' : 'false'}`,
    '',
  ].join('\n')).join('\n');
}

const parse = (content) => { try { return content === undefined || content === null ? null : JSON.parse(content); } catch { return undefined; } };
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const withoutPasses = ({ passes, ...rest } = {}) => rest;

// The write guard's structural comparison of an old and new requirements.json. `skills` are the running stages that own the
// path. Returns one { code, why, fix } error or null. Unparseable content is left to validate().
export function passesWriteError({ skills, before, after, path = REQUIREMENTS_JSON }) {
  const next = parse(after);
  if (!next || !Array.isArray(next.items)) return null;
  const previous = parse(before);
  const oldItems = Array.isArray(previous?.items) ? previous.items : [];
  const byId = new Map(oldItems.map((item) => [item?.id, item]));
  const newIds = new Set(next.items.map((item) => item?.id));
  const removed = oldItems.map((item) => item?.id).filter((id) => !newIds.has(id));
  if (removed.length) return gateError({ code: 'REQUIREMENTS_ITEM_REMOVED', path, id: removed[0], why: `${path}: the write removes ${removed.join(', ')}; BIZ items are never deleted`, fix: `Keep ${removed.join(', ')} in ${path}; to drop a requirement, ask the user and record the change through requirements-fix` });
  const passesStage = skills.some((skill) => PASSES_STAGES.includes(skill));
  if (passesStage) {
    const changed = next.items.find((item) => !byId.has(item?.id) || !same(withoutPasses(item), withoutPasses(byId.get(item.id))))
      ?? (!same(withoutPasses({ ...next, items: null }), withoutPasses({ ...(previous || {}), items: null })) ? { id: '(document fields)' } : null);
    if (changed) return gateError({ code: 'REQUIREMENTS_FIELD_LOCKED', path, id: changed.id, why: `${path}: stage ${skills.join(', ')} may change only passes, but the write changes ${changed.id} beyond passes`, fix: `Restore every field of ${changed.id} except passes in ${path}; a requirement change returns blocked / DEPENDENCY_INCOMPLETE naming owner stage requirements-fix` });
    return null;
  }
  const flipped = next.items.find((item) => (byId.has(item?.id) ? item.passes !== byId.get(item.id).passes : item?.passes === true));
  if (flipped) return gateError({ code: 'REQUIREMENTS_PASSES_FORBIDDEN', path, id: flipped.id, why: `${path}: stage ${skills.join(', ')} changes passes of ${flipped.id}; only ${PASSES_STAGES.join(' and ')} set passes`, fix: `Restore passes of ${flipped.id} in ${path} to ${byId.has(flipped.id) ? byId.get(flipped.id).passes : false}` });
  return null;
}
