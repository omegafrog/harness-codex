// ADR-016 D5: the BIZ items of a plan set live in docs/specs/<plan-set-id>/requirements.json; requirements.md renders from it.
// validate() and the passes guard return { code, why, fix } errors. The gates read BIZ items through bizItems() (D5b).
import { stripSourceSuffixes, writeSplitRequirements } from './requirements-review.mjs';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gateError } from './gate-error.mjs';
import { fieldForm, isReaderLayout, layoutProblems, withRuleLinks } from './requirements-layout.mjs';

export const REQUIREMENTS_JSON_SCHEMA_VERSION = 1;
export const REQUIREMENTS_JSON = 'requirements.json';
// The only stages whose workers may change an item's `passes`, and only that field.
export const PASSES_STAGES = Object.freeze(['tactical-code', 'e2e-test']);

const ITEM_FIELDS = ['id', 'context', 'actor', 'exceptions', 'done_when', 'passes'];
// Older items also repeat the purpose as a start condition and a response; they stay valid until a requirements run drops them.
const LEGACY_FIELDS = [['trigger', '시작 조건'], ['response', '응답']];
const KNOWN_FIELDS = [...ITEM_FIELDS, ...LEGACY_FIELDS.map(([field]) => field)];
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
    const extra = Object.keys(item).filter((key) => !KNOWN_FIELDS.includes(key));
    if (extra.length) add(where, `the item has unknown field(s) ${extra.join(', ')}`, `keep only ${ITEM_FIELDS.join(', ')}`);
    if (!BIZ_ID.test(item.id ?? '')) add(where, `id ${JSON.stringify(item.id)} is not a BIZ id`, 'give the item an id like BIZ-01');
    else if (ids.has(item.id)) add(where, `id ${item.id} is used twice`, 'give each item its own BIZ id and never reuse a removed one');
    ids.add(item.id);
    for (const field of ['context', 'actor']) {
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
    ...LEGACY_FIELDS.filter(([field]) => nonEmpty(item[field])).map(([field, label]) => `- ${label}: ${oneLine(item[field])}`),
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

// ---- ADR-016 D5b: one BIZ accessor, Markdown fallback, the generated BIZ part of requirements.md, and migration. ----

const BIZ_BLOCK_HEADING = /^###[ \t]+(BIZ-\d+)\b/;
const BLOCK_END = /^#{1,3}[ \t]/;
const FIELD_LINE = /^- ([^:：\n]+?)\s*[:：][ \t]*(.*)$/;
// The requirements.md BIZ field lines that render() owns; every other field of a BIZ block stays hand-written.
export const OWNED_FIELDS = Object.freeze(['컨텍스트', '업무 주체', '시작 조건', '응답', '예외 시나리오', '완료 조건', '통과']);
const fieldValue = (block, name) => block.fields.get(name) ?? '';
const listEntries = (value, pattern) => value.split('\n').map((line) => line.replace(/^\s*[-*]\s*/, '').trim()).filter((line) => pattern.test(line));

// BIZ blocks of a requirements.md: { id, heading, start, end, fields: Map(name -> text) }, fences skipped.
function markdownBlocks(lines) {
  const blocks = [];
  let current = null;
  let fence = false;
  let field = null;
  lines.forEach((line, index) => {
    if (/^\s*(```|~~~)/.test(line)) fence = !fence;
    if (fence) return;
    const heading = BIZ_BLOCK_HEADING.exec(line);
    if (heading || (current && BLOCK_END.test(line))) {
      if (current) current.end = index;
      current = heading ? { id: heading[1], heading: line, start: index, end: lines.length, fields: new Map() } : null;
      if (current) blocks.push(current);
      field = null;
      return;
    }
    if (!current) return;
    const match = FIELD_LINE.exec(line);
    if (match) { field = match[1].trim(); current.fields.set(field, match[2]); return; }
    if (field && /^\s+\S/.test(line)) current.fields.set(field, `${current.fields.get(field)}\n${line}`);
    else if (line.trim() !== '') field = null;
  });
  return blocks;
}

// The legacy parser: BIZ items read from requirements.md. Fields requirements.md lacks fall back to the closest legacy field.
export function parseBizMarkdown(text) {
  return markdownBlocks(fieldForm(String(text ?? '')).split('\n')).map((block) => {
    const first = (...names) => names.map((name) => fieldValue(block, name).split('\n')[0].trim()).find(Boolean) || '';
    const title = block.heading.replace(BIZ_BLOCK_HEADING, '').trim();
    const exceptionsText = fieldValue(block, '예외 시나리오');
    const none = exceptionsText.split('\n').map((line) => line.replace(/^\s*[-*]\s*/, '').trim()).find((line) => NONE_ENTRY.test(line));
    const exceptions = listEntries(exceptionsText, EX_ENTRY);
    return {
      id: block.id,
      context: first('컨텍스트') || /\((SD-\d+)\)/.exec(title)?.[1] || title,
      actor: first('업무 주체'),
      ...Object.fromEntries(LEGACY_FIELDS.map(([field, label]) => [field, first(label)]).filter(([, value]) => value)),
      exceptions: exceptions.length ? exceptions : none ? [none] : [],
      done_when: listEntries(fieldValue(block, '완료 조건'), AC_ENTRY),
      passes: /^true$/i.test(first('통과')),
    };
  });
}

// A requirements.md in the reader layout is the one place its BIZ are written: requirements.json is derived from it, and only `passes` is its own.
export function itemsOfMarkdown(markdown, json, planSetId) {
  const passes = new Map((json?.items ?? []).map((item) => [item?.id, item?.passes === true]));
  return { schema_version: REQUIREMENTS_JSON_SCHEMA_VERSION, plan_set_id: planSetId, items: parseBizMarkdown(markdown).map((item) => ({ ...item, passes: passes.get(item.id) ?? false })) };
}

export function readRequirementsJson(root, planSetId) {
  const path = join(root, requirementsJsonPath(planSetId));
  if (!existsSync(path)) return null;
  return parse(readFileSync(path, 'utf8')) ?? null;
}

// The one BIZ accessor the gates use: requirements.json when it exists and parses, else the requirements.md parser.
// `markdown` (requirements.md text) avoids a re-read and lets a gate pass a draft copy.
export function bizItems(root, planSetId, { markdown } = {}) {
  const json = root && planSetId ? readRequirementsJson(root, planSetId) : null;
  if (isReaderLayout(markdown)) return itemsOfMarkdown(markdown, json, planSetId).items;
  if (Array.isArray(json?.items)) return json.items;
  let text = markdown;
  if (text === undefined && root && planSetId) { try { text = readFileSync(join(root, `docs/specs/${planSetId}/requirements.md`), 'utf8'); } catch { text = ''; } }
  return parseBizMarkdown(text ?? '');
}

const renderItemFields = (item) => render({ items: [item] }).split('\n').slice(2).filter((line) => line !== '');

// requirements.md with the owned field lines of every BIZ block replaced by render(requirements.json); items the
// Markdown lacks are appended after the last BIZ block. Idempotent; hand-written fields stay as they are.
export function syncBizMarkdown(markdown, json) {
  const lines = String(markdown ?? '').split('\n');
  const blocks = markdownBlocks(lines);
  const byId = new Map(json.items.map((item) => [item.id, item]));
  const out = [];
  let cursor = 0;
  let lastBlockEnd = -1;
  for (const block of blocks) {
    out.push(...lines.slice(cursor, block.start));
    cursor = block.end;
    const item = byId.get(block.id);
    const body = lines.slice(block.start + 1, block.end);
    if (!item) { out.push(block.heading, ...body); lastBlockEnd = out.length; continue; }
    byId.delete(block.id);
    const kept = [];
    let skipping = false;
    for (const line of body) {
      const match = FIELD_LINE.exec(line);
      if (match) skipping = OWNED_FIELDS.includes(match[1].trim());
      else if (line.trim() !== '' && !/^\s+\S/.test(line)) skipping = false;
      if (!skipping || line.trim() === '') kept.push(line);
    }
    while (kept.length && kept[0].trim() === '') kept.shift();
    const fields = renderItemFields(item);
    out.push(block.heading, '', ...fields);
    if (kept.length && kept.some((line) => line.trim() !== '')) out.push(...kept);
    else out.push('');
    lastBlockEnd = out.length;
  }
  out.push(...lines.slice(cursor));
  const missing = [...byId.values()];
  if (missing.length) {
    const added = render({ items: missing }).split('\n');
    out.splice(lastBlockEnd >= 0 ? lastBlockEnd : out.length, 0, ...added);
  }
  return out.join('\n');
}

export const REQUIREMENTS_RENDER_COMMAND = (planSetId) => `node .harness/scripts/harness-requirements.mjs render --plan-set-id ${planSetId}`;

// D5 finish check: requirements.md's BIZ fields must equal render(requirements.json). Returns one gate error or null.
export function bizMarkdownMismatch({ markdown, json, planSetId }) {
  if (!Array.isArray(json?.items) || markdown === null || markdown === undefined || isReaderLayout(markdown)) return null;
  // Source suffixes live in requirements.json and requirements-review.md: they are never part of the comparison.
  const synced = stripSourceSuffixes(syncBizMarkdown(markdown, json));
  markdown = stripSourceSuffixes(markdown);
  if (synced === markdown) return null;
  const before = new Map(parseBizMarkdown(markdown).map((item) => [item.id, JSON.stringify(item)]));
  const drift = parseBizMarkdown(synced).find((item) => before.get(item.id) !== JSON.stringify(item))?.id;
  const path = `docs/specs/${planSetId}/requirements.md`;
  return gateError({ code: 'REQUIREMENTS_MD_STALE', path, ...(drift ? { id: drift } : {}), why: `${path}: the BIZ fields (${OWNED_FIELDS.join(', ')})${drift ? ` of ${drift}` : ''} differ from render(requirements.json); requirements.md is generated from requirements.json`, fix: `Edit docs/specs/${planSetId}/requirements.json, then run \`${REQUIREMENTS_RENDER_COMMAND(planSetId)}\`; never edit those requirements.md lines by hand` });
}

// BIZ fields a draft changed by hand: they differ from the committed text `before` and from render(requirements.json), so
// rendering would silently discard them. A field that only lags behind a json change is not one.
export function bizHandEdits({ markdown, before, json }) {
  if (!Array.isArray(json?.items) || markdown === null || markdown === undefined || isReaderLayout(markdown)) return [];
  const byId = (text) => new Map(parseBizMarkdown(text).map((item) => [item.id, item]));
  const previous = byId(stripSourceSuffixes(before ?? ''));
  const rendered = byId(stripSourceSuffixes(syncBizMarkdown(markdown, json)));
  markdown = stripSourceSuffixes(markdown);
  return parseBizMarkdown(markdown).flatMap((item) => Object.keys(item)
    .filter((field) => field !== 'id' && !same(item[field], previous.get(item.id)?.[field]) && !same(item[field], rendered.get(item.id)?.[field]))
    .map((field) => ({ id: item.id, field })));
}

// Writes the generated BIZ part of requirements.md. Returns { changed, errors }.
// For the reader layout it links the citations and derives requirements.json instead.
export function renderRequirementsMarkdown(root, planSetId, { links = true } = {}) {
  const file = join(root, `docs/specs/${planSetId}/requirements.md`), written = existsSync(file) ? readFileSync(file, 'utf8') : null;
  if (isReaderLayout(written)) {
    const next = links ? withRuleLinks(written) : written, target = join(root, requirementsJsonPath(planSetId));
    const content = `${JSON.stringify(itemsOfMarkdown(next, readRequirementsJson(root, planSetId), planSetId), null, 2)}\n`;
    const changed = writeSplitRequirements(root, planSetId, next);
    if (!existsSync(target) || readFileSync(target, 'utf8') !== content) writeFileSync(target, content);
    const path = `docs/specs/${planSetId}/requirements.md`;
    const problems = layoutProblems(next).map(({ id, why }) => gateError({ code: 'REQUIREMENTS_LAYOUT', path, id, why: `${path} ${id} ${why}`, fix: `Edit ${id} in ${path} as the template shows` }));
    return { changed, errors: [...problems, ...(problems.length ? [] : validate(parse(content), { path: requirementsJsonPath(planSetId) }))] };
  }
  const json = readRequirementsJson(root, planSetId);
  if (!json || !Array.isArray(json.items)) return { changed: false, errors: validate(json, { path: requirementsJsonPath(planSetId) }) };
  // Early stages hold incomplete drafts: sync anyway so requirements.md never drifts, and report what is still invalid.
  const errors = validate(json, { path: requirementsJsonPath(planSetId) });
  const path = join(root, `docs/specs/${planSetId}/requirements.md`);
  const before = existsSync(path) ? readFileSync(path, 'utf8') : '# 요구사항 명세\n\n## 2. 업무\n\n';
  const changed = writeSplitRequirements(root, planSetId, syncBizMarkdown(before, json)) || !existsSync(path);
  return { changed, errors };
}

// D5 migration, once per plan set: requirements.md has BIZ items and requirements.json does not exist. Every item starts
// with passes:false. Returns null when nothing migrates, else { path, items, invalid } for the stage start output.
export function migrateRequirementsJson(root, planSetId) {
  if (!root || !planSetId) return null;
  const jsonPath = join(root, requirementsJsonPath(planSetId));
  const mdPath = join(root, `docs/specs/${planSetId}/requirements.md`);
  if (existsSync(jsonPath) || !existsSync(mdPath)) return null;
  const markdown = readFileSync(mdPath, 'utf8');
  const items = parseBizMarkdown(markdown).map((item) => ({ ...item, passes: false }));
  if (!items.length) return null;
  if (isReaderLayout(markdown)) {
    const { errors } = renderRequirementsMarkdown(root, planSetId, { links: false });
    return { path: requirementsJsonPath(planSetId), items: items.length, invalid: errors.length };
  }
  const json = { schema_version: REQUIREMENTS_JSON_SCHEMA_VERSION, plan_set_id: planSetId, items };
  writeFileSync(jsonPath, `${JSON.stringify(json, null, 2)}\n`);
  writeSplitRequirements(root, planSetId, syncBizMarkdown(markdown, json));
  return { path: requirementsJsonPath(planSetId), items: items.length, invalid: validate(json).length };
}
