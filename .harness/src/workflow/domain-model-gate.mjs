// Deterministic gate of the merged tactical-design stage (ADR-016 D3b). It checks every section of the design when the
// stage finishes. Findings name the canonical stage that owns the failing section (tactical-design or requirements).
//
// Current documents group components by approved Context. The numbered format remains readable for existing plan sets.
// The gate checks structural ownership and references. Business and DDD judgement belongs to the stage GUIDEs and reviews.
import { readFile, access } from 'node:fs/promises';
import { dirname, join, resolve, relative, isAbsolute } from 'node:path';
import { isDomainSlug } from '../domain/schema.mjs';
import { assertWorkspaceTarget } from '../eval/case-workspace.mjs';
import { LEGACY_TACTICAL_DESIGN_DOCUMENT, TACTICAL_DESIGN_DOCUMENT, TACTICAL_DESIGN_STAGES, WORKTREE_STAGE, canonicalStageId, mergedStageId, stageCovers } from './worktree-stages.mjs';
import { specArtifactPath } from './worktrees.mjs';
import { bizItems as readBizItems } from './requirements-json.mjs';
import { recordFormatNotes } from './format-notes.mjs';
import { committedText, earlierTexts, oversizedRows } from './design-row-size.mjs';

// Section N of an older numbered tactical-design.md was filled by the Nth stage of the flow that then ran; section 7 is decision
// history. The former `## 3. Domain Service` section now belongs to aggregate-design, which absorbed the domain-service stage.
// ADR-016 D3b: checks attribute each finding to the former section owner for ordering, and every emitted owner_stage is the
// canonical merged stage id; the final stage is the merged tactical-design stage, whose finish runs every section's checks.
export const FINAL_TACTICAL_STAGE = TACTICAL_DESIGN_STAGES.at(-1);
const NUMBERED_SECTION_STAGES = Object.freeze([
  WORKTREE_STAGE.DOMAIN_MODEL, WORKTREE_STAGE.AGGREGATE_DESIGN, WORKTREE_STAGE.AGGREGATE_DESIGN,
  WORKTREE_STAGE.APPLICATION_SERVICE, WORKTREE_STAGE.CONTEXT_BOUNDARY, WORKTREE_STAGE.CONTEXT_BOUNDARY,
]);
const stageOfSection = (number) => NUMBERED_SECTION_STAGES[number - 1];
export const EXTERNAL = '외부 시스템';
const RULE_ID = /\b(?:INV|EX)-\d+\b/g;
const CON_ID = /\bCON-\d+\b/g;
// A consistency decision rests on a user decision or on evidence the requirements already carry; an agent proposal alone is not a source.
const DECISION_SOURCE = /answers\.json|\b(?:INV|EX|AC|BIZ)-\d+\b|요청 원문|CAND-\d+ 채택|ISS-\d+|사용자 수정 지시|사용자 결정/;

export const unique = (items) => [...new Set(items)];
// ADR-016 D4: tables are read through the one structure-model parser; re-exported for the existing importers.
export { clean, isBlank, ids, outsideFences, parseTables, sections, rowsOf } from './structure-model.mjs';
import { TRACEABILITY_RULES, checkTraceability } from './traceability.mjs';
import { clean, isBlank, ids, outsideFences, parseTables, rowsOf, sections } from './structure-model.mjs';
export const names = (value) => clean(value).replace(/[(（][^)）]*[)）]/g, '').split(/[,，、]|\s및\s/).map((item) => item.trim()).filter((item) => item && !isBlank(item));
// A column found by a pattern on its header, for the optional columns whose exact wording may vary.
const field = (row, pattern) => { const key = Object.keys(row).find((name) => pattern.test(name)); return key === undefined ? '' : row[key]; };

export const CONTEXT_DESIGN_MARKER = '<!-- tactical-design: context-components-v1 -->';
const ENGLISH_MODEL_NAME = /^[A-Z][A-Za-z0-9]*$/;
const BIZ_ID = /\bBIZ-\d+\b/g;
const AS_ID = /\bAS-\d+\b/g;

export function readContextDesign(text) {
  const body = outsideFences(text).join('\n');
  if (!body.split('\n').some((line) => line.trim() === CONTEXT_DESIGN_MARKER)) return null;
  const headings = [...body.matchAll(/^##[ \t]+([^\n]+)$/gm)];
  return headings.flatMap((heading, index) => {
    const id = /^BC[ \t]+(\S+)$/.exec(heading[1].trim())?.[1];
    if (!isDomainSlug(id)) return [];
    const section = body.slice(heading.index, headings[index + 1]?.index ?? body.length);
    return [{
      id,
      section,
      models: rowsOf(section, '모델', '종류', '식별자', '필드·구성 값', '메서드', '업무'),
      aggregates: rowsOf(section, 'Aggregate', 'Root', '구성원', '다른 Aggregate 참조'),
      rules: rowsOf(section, '소유 모델', '규칙', '근거', '담당 메서드'),
      // Rules about something other than the business, each with its reason: they have no owner.
      outside: rowsOf(section, '모델에 넣지 않은 규칙', '이유').filter((row) => !isBlank(row['이유'])),
      application: rowsOf(section, 'AS', '메서드', '업무', '호출 순서', '트랜잭션 경계', '사용 인터페이스'),
      interfaces: rowsOf(section, '인터페이스', '시그니처', '소유 위치', '사용 메서드', '실패 계약'),
    }];
  });
}

// `items` (from bizItems(): requirements.json, else the requirements.md parser) gives the BIZ ids when the caller has them.
export function parseRequirements(text, items = null) {
  const body = outsideFences(text).join('\n');
  return {
    business: items ? unique(items.map((item) => item.id)) : unique([...body.matchAll(/^#{3}\s+(BIZ-\d+)\b/gm)].map((match) => match[1])),
    rules: unique([...body.matchAll(/^[ \t]*[-*][ \t]+(?:(?:업무 규칙|예외 시나리오)[ \t]*[:：][ \t]+)?(INV-\d+|EX-\d+)\b/gm)].map((match) => match[1])),
  };
}

// The one parser of a BIZ id list cell (BC allocation `포함 SD·BIZ`, SD `포함 업무`), shared by the producing stage's gate
// (bounded-context) and every consumer (domain-model). Explicit ids and ranges `BIZ-04~06`, `BIZ-04~BIZ-06`, `BIZ-04–06`
// expand to the listed ids. A range must keep the prefix and zero-padding and ascend; otherwise it is reported as malformed.
const BIZ_RANGE = /\b(BIZ)-(\d+)[ \t]*[~～–—][ \t]*(?:([A-Z]+)-)?(\d+)\b/g;
export function parseBizList(value) {
  const text = clean(value);
  const items = [];
  const errors = [];
  const rest = text.replace(BIZ_RANGE, (whole, prefix, from, otherPrefix, to) => {
    const start = Number(from);
    const end = Number(to);
    if ((otherPrefix && otherPrefix !== prefix) || from.length !== to.length || end <= start) { errors.push(whole); return ' '; }
    for (let n = start; n <= end; n += 1) items.push(`${prefix}-${String(n).padStart(from.length, '0')}`);
    return ' ';
  });
  items.push(...(rest.match(BIZ_ID) || []));
  return { ids: unique(items), errors };
}

// BC slug → allocated BIZ ids, with malformed range cells: from the bounded-context table an older requirements.md holds, else from the
// `포함 업무` cells (`community(BIZ-01, BIZ-02), moderation(BIZ-03)`) of the plan set's subdomain rows in CONTEXT-MAP.md.
export function readContextAllocation(requirements, contextMap = null, planSetId = null) {
  const contexts = new Map();
  const errors = [];
  for (const row of rowsOf(requirements, 'BC', '포함 SD·BIZ', '소유 규칙·데이터')) {
    const slug = clean(row.BC).split(/[\s(]/)[0];
    if (!isDomainSlug(slug)) continue;
    const parsed = parseBizList(row['포함 SD·BIZ']);
    contexts.set(slug, unique([...(contexts.get(slug) || []), ...parsed.ids]));
    for (const cell of parsed.errors) errors.push({ context: slug, cell });
  }
  if (contexts.size || !contextMap || !planSetId) return { contexts, errors };
  for (const row of rowsOf(contextMap, '요구사항', 'SD', '포함 업무').filter((item) => clean(item['요구사항']).includes(`docs/specs/${planSetId}/`))) {
    for (const [, slug, list] of clean(row['포함 업무']).matchAll(/([a-z][a-z0-9-]*)[ \t]*\(([^()]*)\)/g)) {
      const parsed = parseBizList(list);
      contexts.set(slug, unique([...(contexts.get(slug) || []), ...parsed.ids]));
      for (const cell of parsed.errors) errors.push({ context: slug, cell });
    }
  }
  return { contexts, errors };
}

// A behaviour cell that names nothing: blank, `-` or `없음 — <reason>`. Any other form (Aggregate or Entity method, Value Object
// rule, Domain Service, 외부 시스템) enforces the rule.
const noBehavior = (value) => isBlank(value) || /^(해당 )?없음(\s*[—–-].*)?$/.test(clean(value));

const linesOf = (value) => {
  const text = String(value ?? '');
  const list = [...text.matchAll(/<li\b[^>]*>([\s\S]*?)<\/li\s*>/gi)];
  if (list.length) return list.map((item) => clean(item[1].replace(/<[^>]+>/g, '')));
  return text.split(/<br\s*\/?>/i).map(clean);
};
const methodName = (value) => clean(value).split('(')[0].split('.').at(-1).trim();
// One normalization for port keys and model names: no backticks, no parenthetical gloss, no spaces.
const plainKey = (value) => clean(value).replace(/`/g, '').replace(/[(（][^)）]*[)）]/g, '').replace(/\s+/g, '');
const calledMethods = (value) => [...clean(value).matchAll(/([\p{L}\p{N}_$.]+)\s*\(/gu)].map((match) => match[1].split('.').at(-1));
const declaresAnyMethod = (model, cell) => {
  const called = calledMethods(cell);
  if (!called.length) return declaresMethod(model, cell);
  const declared = linesOf(model['메서드']).map(methodName);
  return called.some((name) => declared.includes(name));
};
const declaresMethod = (model, method) => methodName(method) !== '' && linesOf(model['메서드']).some((line) => methodName(line) === methodName(method));
const RULE_COVERAGE_MESSAGES = {
  RULE_COVERAGE_MISSING: 'result.rule_coverage needs one entry for each approved rule',
  RULE_COVERAGE_DUPLICATE: 'result.rule_coverage lists a rule more than once',
  RULE_COVERAGE_RULE_UNKNOWN: 'result.rule_coverage names a rule that requirements.md does not approve',
  RULE_COVERAGE_CONTEXT_UNKNOWN: `context must be a Context ID of ${TACTICAL_DESIGN_DOCUMENT}`,
  RULE_COVERAGE_MODEL_UNKNOWN: 'model must be declared in that Context',
  RULE_COVERAGE_METHOD_UNKNOWN: 'method must be declared by that model; add the missing method to the model or correct the entry',
};
const methodSignature = /\S+\([^)]*\)\s*(?:→|->)\s*\S/;
const kindOf = (row) => clean(row['종류']);
const externalModel = (row) => kindOf(row) === EXTERNAL;
const domainModel = (row) => /^(?:Entity|VO|Value Object|Domain Service)$/.test(kindOf(row));
// A design whose tables hold the signatures says that it draws no diagram.
const needsClassDiagram = (context) => !/^클래스 다이어그램: 없음 — \S/m.test(context.section) && context.models.some((row) => /^(?:Entity|VO|Value Object)$/.test(kindOf(row)));
const classDiagramPath = (id, extension) => `diagrams/${id}.class.${extension}`;

function checkContextDesign(requirements, contexts, items = null, notes = [], approvedContexts = readContextAllocation(requirements).contexts) {
  const errors = [];
  const note = (code, why) => notes.push({ gate: 'domain-model-gate', code, why });
  const fail = (owner, code, message, id) => errors.push({ code, message, ...(id ? { id } : {}), owner_stage: owner });
  const modelFailure = (...args) => fail(WORKTREE_STAGE.DOMAIN_MODEL, ...args);
  const aggregateFailure = (...args) => fail(WORKTREE_STAGE.AGGREGATE_DESIGN, ...args);
  const serviceFailure = (...args) => fail(WORKTREE_STAGE.APPLICATION_SERVICE, ...args);
  const { business, rules } = parseRequirements(requirements, items);
  const covered = new Set();
  const appIds = new Set();
  const ruleOwners = new Set();
  const contextIds = new Set();
  if (!contexts.length) modelFailure('CONTEXT_MISSING', 'Write at least one ## BC <context-id> section');

  for (const context of contexts) {
    const { id, section, models, aggregates, rules: mappings, application, interfaces } = context;
    if (contextIds.has(id)) modelFailure('CONTEXT_DUPLICATE', `${id} is declared more than once`, id);
    if (approvedContexts.size && !approvedContexts.has(id)) modelFailure('CONTEXT_UNAPPROVED', `${id} is absent from the approved requirements`, id);
    contextIds.add(id);
    const localModels = new Map();
    const localAggregates = new Set(aggregates.map((row) => clean(row.Aggregate)));
    if (localAggregates.size !== aggregates.length) aggregateFailure('AGGREGATE_DUPLICATE', `${id} declares the same Aggregate more than once`, id);
    const entityMembership = new Map();
    const ports = new Map();
    const usedPorts = new Map();

    if (!models.length) modelFailure('MODEL_MISSING', `${id} has no domain model or external-system owner`, id);
    for (const row of models) {
      const name = clean(row['모델']);
      if (!name || localModels.has(name) || !(domainModel(row) || externalModel(row))) modelFailure('MODEL_INVALID', `${id} must name each model once with a valid model type`, name || id);
      localModels.set(name, row);
      if (name && !ENGLISH_MODEL_NAME.test(name)) modelFailure('MODEL_NAME_NOT_ENGLISH', `${id}: model "${name}" is not an English PascalCase identifier; model names are English PascalCase; put the Korean term in the description`, name);
      const entity = kindOf(row) === 'Entity';
      const fields = linesOf(row['필드·구성 값']);
      const valueObject = /^(VO|Value Object)$/.test(kindOf(row));
      const typedFields = valueObject ? fields.filter((item) => !/^포함 위치\s*[—–-]\s*\S/.test(item)) : fields;
      const identity = clean(row['식별자']);
      const identityKey = plainKey(identity);
      const identityField = fields.some((field) => { const key = plainKey(field.split(':')[0]); return key && (key === identityKey || key.includes(identityKey) || identityKey.includes(key)); });
      if ((entity && (!identityKey || !identityField)) || ((entity || valueObject) && !typedFields.length)) {
        modelFailure('MODEL_FIELDS_INCOMPLETE', `${name} needs named, typed fields or values with descriptions, including identity for an Entity`, name);
      } else if ((entity || valueObject) && !typedFields.every((field) => /^[^:]+:\s*\S.*\s[—–-]\s\S/.test(field))) {
        note('MODEL_FIELDS_SHAPE', `${name}: write each field as \`name: type — description\``);
      }
      const methods = linesOf(row['메서드']);
      if ((entity || kindOf(row) === 'Domain Service' || externalModel(row)) && !methods.length) {
        fail(kindOf(row) === 'Domain Service' ? WORKTREE_STAGE.AGGREGATE_DESIGN : WORKTREE_STAGE.DOMAIN_MODEL, 'MODEL_METHOD_MISSING', `${name} must declare method signatures with inputs and results`, name);
      } else if ((entity || kindOf(row) === 'Domain Service' || externalModel(row)) && !methods.every((method) => methodSignature.test(method))) {
        note('MODEL_METHOD_SHAPE', `${name}: write each method as \`name(inputs) → result\``);
      }
    }

    for (const row of aggregates) {
      const name = clean(row.Aggregate);
      const root = clean(row.Root);
      if (!name || kindOf(localModels.get(root) || {}) !== 'Entity') aggregateFailure('AGGREGATE_ROOT_INVALID', `${name || id} must name a local Entity as root`, name || id);
      for (const member of unique([root, ...names(row['구성원'])]).filter((item) => !noBehavior(item))) {
        const kind = kindOf(localModels.get(member) || {});
        if (!/^(Entity|VO|Value Object)$/.test(kind)) aggregateFailure('AGGREGATE_MEMBER_INVALID', `${name} lists undeclared member ${member}`, name);
        if (kind === 'Entity') entityMembership.set(member, (entityMembership.get(member) || 0) + 1);
      }
    }
    for (const [name, row] of localModels) {
      if (kindOf(row) === 'Entity' && entityMembership.get(name) !== 1) aggregateFailure('ENTITY_AGGREGATE_INVALID', `${name} must belong to exactly one Aggregate in ${id}`, name);
    }
    // The diagram file is checked where files can be read (CLASS_DIAGRAM_ARTIFACT_INVALID); only the link spelling is noted here.
    if (needsClassDiagram(context) && !section.includes(`](${classDiagramPath(id, 'puml')})`)) {
      note('CLASS_DIAGRAM_LINK', `${id}: link the class diagram source as ](${classDiagramPath(id, 'puml')})`);
    }

    for (const row of mappings) {
      const name = clean(row['소유 모델']);
      const model = localModels.get(name) || [...localModels].find(([key]) => bareModelName(key) === bareModelName(name))?.[1];
      const ruleIds = ids(row['규칙'], RULE_ID);
      const [firstRule] = ruleIds;
      const rule = firstRule;
      const ruleFailure = aggregateFailure;
      if (!ruleIds.length) ruleFailure('RULE_UNKNOWN', `${id} needs an approved rule ID in each responsibility row`, id);
      for (const ruleId of ruleIds) {
        if (!rules.includes(ruleId)) ruleFailure('RULE_UNKNOWN', `${ruleId} is not an approved rule`, ruleId);
        if (ruleOwners.has(ruleId)) ruleFailure('RULE_OWNER_DUPLICATE', `${ruleId} has more than one responsibility row`, ruleId);
        ruleOwners.add(ruleId);
      }
      if (!model || !clean(row['규칙']).replace(RULE_ID, '').trim().replace(/^[-–—:]+$/, '')) {
        ruleFailure('RULE_RESPONSIBILITY_INCOMPLETE', `${rule || id} needs a declared local owner and the rule text`, rule || id);
      }
      if (isBlank(row['근거']) || !/requirements\.md|answers\.json|사용자 결정/.test(row['근거'])) note('RULE_SOURCE', `${rule || id}: cite the approved source (requirements.md or answers.json) in 근거`);
      if (!model || noBehavior(row['담당 메서드']) || !declaresAnyMethod(model, row['담당 메서드'])) {
        ruleFailure('RULE_METHOD_UNKNOWN', `${rule || id} must name a method declared by ${name || 'its model'}`, rule || id);
      }
    }

    for (const row of interfaces) {
      const name = plainKey(row['인터페이스']);
      if (ports.has(name) || ['인터페이스', '시그니처', '소유 위치', '사용 메서드', '실패 계약'].some((column) => noBehavior(row[column]))) serviceFailure('INTERFACE_INCOMPLETE', `${id} needs a distinct interface with signature, ownership, consumers and a failure contract`, name || id);
      ports.set(name, row);
    }
    const localBusiness = new Set(models.flatMap((row) => parseBizList(row['업무']).ids));
    for (const item of localBusiness) {
      if (!business.includes(item) || (approvedContexts.has(id) && !approvedContexts.get(id).includes(item))) modelFailure('BIZ_WRONG_CONTEXT', `${item} is not assigned to ${id} in the approved requirements`, item);
    }
    for (const row of models.filter(externalModel)) {
      for (const item of parseBizList(row['업무']).ids) {
        if (!models.some((model) => !externalModel(model) && parseBizList(model['업무']).ids.includes(item))) covered.add(item);
      }
    }
    for (const row of application) {
      const [as] = ids(row.AS, AS_ID);
      const items = parseBizList(row['업무']).ids;
      if (!as || appIds.has(as) || isBlank(row['메서드']) || noBehavior(row['호출 순서']) || !items.length) {
        serviceFailure('APPLICATION_METHOD_INCOMPLETE', `${id} needs a unique AS ID, method, BIZ and composed calls`, as || id);
      } else if (clean(row.AS) !== as || !methodSignature.test(clean(row['메서드']))) {
        note('APPLICATION_METHOD_SHAPE', `${as}: write the AS cell as the bare id and the method as \`name(inputs) → result\``);
      }
      appIds.add(as);
      for (const item of items) {
        if (!business.includes(item) || !localBusiness.has(item)) serviceFailure('APPLICATION_BUSINESS_UNKNOWN', `${as} does not trace ${item} to a local model`, as);
        else covered.add(item);
      }
      const transaction = clean(row['트랜잭션 경계']);
      const noTransaction = /^(해당 )?없음/.test(transaction);
      const reasoned = noTransaction && clean(transaction.replace(/^(해당 )?없음/, '')).replace(/^[\s—–:-]+/, '') !== '';
      const writes = (line) => [...localAggregates].some((aggregate) => aggregate && line.includes(aggregate));
      if (isBlank(transaction) || (noTransaction ? !reasoned : !linesOf(row['트랜잭션 경계']).every(writes))) serviceFailure('TRANSACTION_INCOMPLETE', `${as} needs one local write Aggregate, begin, commit and rollback for each transaction, or a reason for no transaction`, as);
      else if (noTransaction ? !/^없음\s*[—–-]\s*\S/.test(transaction) : !linesOf(row['트랜잭션 경계']).every((line) => {
        const [, written, steps] = /^T\d+:\s*(.+?)\s+[—–-]\s+(.+)$/.exec(line) || [];
        return localAggregates.has(written) && /시작.+커밋.+롤백/.test(steps);
      })) note('TRANSACTION_SHAPE', `${as}: write each transaction as \`T<n>: <Aggregate> — 시작 … 커밋 … 롤백\``);
      if (isBlank(row['사용 인터페이스'])) serviceFailure('INTERFACE_USAGE_MISSING', `${as} must list its interfaces or state why none is needed`, as);
      for (const name of names(row['사용 인터페이스']).filter((item) => !noBehavior(item)).map(plainKey)) {
        if (!ports.has(name) || !ids(ports.get(name)['사용 메서드'], AS_ID).includes(as)) serviceFailure('INTERFACE_UNDECLARED', `${as} uses ${name} without a matching local interface contract`, as);
        if (!usedPorts.has(name)) usedPorts.set(name, new Set());
        usedPorts.get(name).add(as);
      }
    }
    for (const [name, port] of ports) {
      const users = ids(port['사용 메서드'], AS_ID);
      if (!users.length || users.some((as) => !usedPorts.get(name)?.has(as))) serviceFailure('INTERFACE_UNUSED', `${name} must name the local Application Service methods that use it`, name);
    }
  }
  for (const id of approvedContexts.keys()) if (!contextIds.has(id)) modelFailure('CONTEXT_MISSING', `${id} needs a BC section`, id);
  for (const id of business) if (!covered.has(id)) serviceFailure('BIZ_WITHOUT_APPLICATION_METHOD', `${id} needs an Application Service method or an exclusively external owner`, id);
  // Do not guess an owner from the rule's wording. Aggregate design owns the missing
  // ownership decision; Domain Service may only own rules explicitly assigned there.
  const outside = new Set(contexts.flatMap((context) => (context.outside ?? []).flatMap((row) => ids(row['모델에 넣지 않은 규칙'], RULE_ID))));
  for (const id of rules) if (!ruleOwners.has(id) && !outside.has(id)) fail(WORKTREE_STAGE.AGGREGATE_DESIGN, 'RULE_OWNER_UNASSIGNED', `${id} has no explicit model and method owner. Decide its owner from the approved domain model before continuing; do not assign it by inference.`, id);
  return errors;
}

export const checkTacticalDesign = (input) => result(tacticalDesignErrors(input));

// The errors with the section that owns each; `result` turns every section into the one public stage.
function tacticalDesignErrors({ requirements, tacticalDesign, bizItems = null, notes = [], contextMap = null, planSetId = null }) {
  const contexts = readContextDesign(tacticalDesign);
  if (contexts) return checkContextDesign(requirements, contexts, bizItems, notes, readContextAllocation(requirements, contextMap, planSetId).contexts);
  const errors = [];
  let owner = stageOfSection(1);
  const fail = (code, message, id) => errors.push({ code, message, ...(id ? { id } : {}), owner_stage: owner });
  const { business, rules } = parseRequirements(requirements, bizItems);
  const parts = sections(tacticalDesign);
  NUMBERED_SECTION_STAGES.forEach((stage, index) => { if (!parts[index + 1]) errors.push({ code: 'SECTION_MISSING', message: `${TACTICAL_DESIGN_DOCUMENT} has no \`## ${index + 1}.\` section; ${stage} must have filled it`, owner_stage: stage }); });
  if (errors.length) return errors;

  // 1. Every BIZ maps to a model or an external-system marker, and every INV and EX to an owning model.
  const models = new Set(rowsOf(parts[1], '모델', '종류').map((row) => clean(row['모델'])).filter(Boolean));
  const owners = new Map();
  for (const row of rowsOf(parts[1], '요구', '소유 모델')) {
    for (const id of ids(row['요구'], /\b(?:BIZ|INV|EX)-\d+\b/g)) owners.set(id, [...(owners.get(id) || []), ...(clean(row['소유 모델']).includes(EXTERNAL) ? [EXTERNAL] : []), ...names(row['소유 모델'])]);
  }
  const owned = (id) => (owners.get(id) || []).some((name) => name === EXTERNAL || !models.size || models.has(name));
  for (const id of business) if (!owned(id)) fail('BIZ_UNMAPPED', `${id} maps to no model or ${EXTERNAL} marker in section 1`, id);
  for (const id of rules) if (!owned(id)) fail('RULE_NO_OWNER', `${id} has no owning model in section 1`, id);

  // 2. Every INV and EX has an enforcing behaviour in 2.2, and a rule that spans Aggregates cites a sourced consistency decision.
  owner = stageOfSection(2);
  const decisions = new Map();
  for (const row of rowsOf(parts[2], 'CON')) {
    const [id] = ids(row['CON'], CON_ID);
    if (id) decisions.set(id, { kind: clean(field(row, /^일관성$/)), rules: ids(row['규칙'], RULE_ID), spanned: names(field(row, /^걸친 Aggregate$/)), source: clean(field(row, /출처/)) });
  }
  const enforcement = new Map();
  for (const row of rowsOf(parts[2], '요구', '강제 행위')) {
    for (const id of ids(row['요구'], RULE_ID)) enforcement.set(id, [...(enforcement.get(id) || []), { enforced: !noBehavior(row['강제 행위']), spanned: unique(names(row['Aggregate'])), cited: ids(row['일관성 범위'], CON_ID) }]);
  }
  const judged = new Set();
  for (const id of rules) {
    const rows = enforcement.get(id) || [];
    if (!rows.some((row) => row.enforced)) fail('RULE_NO_ENFORCEMENT', `${id} has no enforcing behaviour in section 2.2`, id);
    // A rule's decisions are the ones its 2.2 rows cite and the ones that list it; it spans what those rows and decisions name.
    const cited = unique([...rows.flatMap((row) => row.cited), ...[...decisions].filter(([, decision]) => decision.rules.includes(id)).map(([con]) => con)]);
    const known = cited.filter((con) => decisions.has(con));
    const spanned = unique([...rows.flatMap((row) => row.spanned), ...known.flatMap((con) => decisions.get(con).spanned)]);
    if (spanned.length < 2) continue;
    if (!known.length) fail('CROSS_AGGREGATE_NO_DECISION', `${id} spans ${spanned.join(', ')} ${cited.length ? `and cites ${cited.join(', ')}, which section 2.3 does not declare` : 'without a consistency decision (일관성 범위 must name a CON row of 2.3)'}`, id);
    for (const con of known.filter((item) => !judged.has(item))) {
      judged.add(con);
      const { kind, source } = decisions.get(con);
      if (!/^(즉시|최종)/.test(kind)) fail('DECISION_KIND_INVALID', `${con} has consistency "${kind}"; use 즉시 or 최종`, con);
      if (!DECISION_SOURCE.test(source)) fail('DECISION_NO_SOURCE', `${con} has no source: cite the user's answer (answers.json <question_id>), an INV/EX/AC/BIZ ID, 요청 원문, CAND-xx 채택 or 사용자 수정 지시; an agent proposal alone is not a source`, con);
    }
  }

  // 3. A transaction boundary changes at most one Aggregate: the Aggregates a segment names, longest name first.
  owner = stageOfSection(4);
  const aggregates = unique([
    ...rowsOf(parts[2], 'Aggregate', 'Root').map((row) => clean(row['Aggregate'])),
    ...rowsOf(parts[2], '요구', '강제 행위').flatMap((row) => names(row['Aggregate'])),
    ...[...decisions.values()].flatMap((decision) => decision.spanned),
  ].filter((name) => name && !isBlank(name))).sort((a, b) => b.length - a.length);
  for (const row of rowsOf(parts[4], 'AS', '트랜잭션 경계')) {
    for (const segment of clean(row['트랜잭션 경계']).split(/[;；]|(?=\bT\d+\s*:)/)) {
      let text = segment.replace(/[(（][^)）]*[)）]/g, ' ').replace(/^[\s,，]*(?:T\d+\s*:)?/, '').split('—')[0];
      if (/^\s*없음/.test(text)) continue;
      const touched = aggregates.filter((name) => { const hit = text.includes(name); if (hit) text = text.split(name).join(' '); return hit; });
      if (touched.length > 1) fail('MULTI_AGGREGATE_TRANSACTION', `${clean(row['AS'])} transaction "${segment.trim()}" changes ${touched.join(', ')}; one transaction changes exactly one Aggregate`, clean(row['AS']));
    }
  }

  // 4. Saga and Outbox are chosen only on integration rows tied to an eventual-consistency decision.
  owner = stageOfSection(5);
  for (const row of rowsOf(parts[5], 'INT')) {
    const saga = clean(field(row, /Saga|Outbox/i));
    if (isBlank(saga) || /^(해당 )?없음(\s|$|[—–-])/.test(saga)) continue;
    if (!ids(field(row, /일관성/), CON_ID).some((con) => /^최종/.test(decisions.get(con)?.kind || ''))) fail('SAGA_WITHOUT_EVENTUAL', `${clean(row['INT'])} chooses ${saga} but cites no eventual-consistency (최종) decision of section 2.3; Saga and Outbox are considered only for such rules`, clean(row['INT']));
  }

  // 5. Context-boundary records one sourced boundary decision per relationship exercised by this plan set.
  owner = TACTICAL_DESIGN_STAGES.at(-1);
  const boundaryRows = rowsOf(parts[6], '상류 BC', '하류 BC', '관계 패턴', '코드 의존', '경계 강제', '근거·출처');
  for (const row of boundaryRows) {
    const fields = ['상류 BC', '하류 BC', '관계 패턴', '코드 의존', '경계 강제', '데이터 소유·타입 경계', '근거·출처'];
    for (const name of fields) if (isBlank(row[name])) fail('BOUNDARY_DECISION_INCOMPLETE', `Context-boundary row ${clean(row['상류 BC'])} → ${clean(row['하류 BC'])} has no ${name}`, `${clean(row['상류 BC'])} → ${clean(row['하류 BC'])}`);
  }
  const hasBoundaryTable = parseTables(parts[6]).some((table) => ['상류 BC', '하류 BC', '관계 패턴', '코드 의존', '경계 강제', '데이터 소유·타입 경계', '근거·출처'].every((name) => table.header.includes(name)));
  if (!hasBoundaryTable) fail('BOUNDARY_TABLE_MISSING', 'Section 6 must include the context-boundary decision table, including when it records 해당 없음 and why');
  else if (!boundaryRows.length) fail('BOUNDARY_DECISION_MISSING', 'Section 6 must contain at least one sourced relationship decision or an explicit 해당 없음 row with its rationale');
  const boundaryPairs = new Set(boundaryRows.map((row) => `${clean(row['상류 BC'])} → ${clean(row['하류 BC'])}`));
  for (const row of rowsOf(parts[5], 'INT', '상류 BC', '하류 BC')) {
    const pair = `${clean(row['상류 BC'])} → ${clean(row['하류 BC'])}`;
    if (!boundaryPairs.has(pair)) fail('INTEGRATION_BOUNDARY_MISSING', `${clean(row['INT'])} (${pair}) has no matching context-boundary decision`, clean(row['INT']));
  }
  return errors;
}

// The earliest stage comes first: the stage to reopen is the first one a finding names.
const SECTION_ORDER = [WORKTREE_STAGE.REQUIREMENTS_FIX, WORKTREE_STAGE.DOMAIN_MODEL, WORKTREE_STAGE.AGGREGATE_DESIGN, WORKTREE_STAGE.APPLICATION_SERVICE, WORKTREE_STAGE.CONTEXT_BOUNDARY, ...TACTICAL_DESIGN_STAGES];
const stageOrder = (stage) => SECTION_ORDER.indexOf(stage);
const canonicalOwners = (errors) => errors.map((error) => (error.owner_stage ? { ...error, owner_stage: canonicalStageId(error.owner_stage) } : error));
const result = (errors) => ({ ok: errors.length === 0, errors: canonicalOwners([...errors].sort((a, b) => stageOrder(a.owner_stage) - stageOrder(b.owner_stage))) });

// A stakeholder-analysis that decided to skip the requirements flow lets every later stage of the flow record the skip and
// write nothing, so there is no tactical-design.md to check. The template's own `판정: 실행 | 생략` line is not a skip.
const SKIPPED_ANALYSIS = /^\s*(?:[-*]\s*)?판정\s*:\s*생략\s*$/m;
export const stakeholderAnalysisSkipped = (text) => SKIPPED_ANALYSIS.test(String(text));

export async function planSetDocument(root, planSetId, name, draftExecutionId) {
  const path = specArtifactPath(planSetId, name);
  await assertWorkspaceTarget(root, path);
  if (draftExecutionId) {
    const { readStageDocument } = await import('./stage-documents.mjs');
    const draft = await readStageDocument(root, path, draftExecutionId);
    return { path, text: draft?.toString('utf8') ?? null };
  }
  try { return { path, text: await readFile(join(root, path), 'utf8') }; }
  catch (error) { if (error.code === 'ENOENT') return { path, text: null }; throw error; }
}

// CONTEXT-MAP.md relations carry a `전달 방식` token; a bounded context's `사용 인터페이스` row may name its `제공 컨텍스트`
// and `전달 방식`. A relation is wrong when it stays `미정` or omits the token a contract for the same context pair declares.
// Only declared cells holding fixed tokens are read; documents without the columns are skipped.
// The context-map delivery rule lives in TRACEABILITY_RULES (`context-map-delivery`); this runs that one rule.
export const DELIVERY_TOKENS = [...TRACEABILITY_RULES.find((rule) => rule.id === 'context-map-delivery').tokens];
export function checkContextDelivery(contextMap, contexts) {
  const errors = [];
  checkTraceability({ contextMap, contexts, fail: (code, message, owner_stage, id) => errors.push({ code, id, owner_stage, message }) }, ['context-map-delivery']);
  return errors;
}

export async function readContextMap(root, draftExecutionId) {
  if (draftExecutionId) {
    const { readStageDocument } = await import('./stage-documents.mjs');
    const draft = await readStageDocument(root, 'CONTEXT-MAP.md', draftExecutionId);
    if (draft) return draft.toString('utf8');
  }
  try { return await readFile(join(root, 'CONTEXT-MAP.md'), 'utf8'); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

// The gate on the plan set's documents of a workspace: what the command and the runner both run.
export async function checkWorkspaceTacticalDesign({ root, planSetId, stage = FINAL_TACTICAL_STAGE, draftExecutionId, crossDocument = true }) {
  const document = (name) => planSetDocument(root, planSetId, name, draftExecutionId);
  const analysis = await document('stakeholder-analysis.md');
  if (analysis.text !== null && stakeholderAnalysisSkipped(analysis.text)) return { ok: true, skipped: true, errors: [] };
  const requirements = await document('requirements.md');
  const tacticalDesign = await document(TACTICAL_DESIGN_DOCUMENT);
  if (stage !== FINAL_TACTICAL_STAGE && tacticalDesign.text === null && requirements.text !== null) {
    const legacy = await document(LEGACY_TACTICAL_DESIGN_DOCUMENT);
    if (Object.keys(sections(legacy.text)).length) return { ok: true, skipped: true, errors: [] };
  }
  const missing = [[requirements, WORKTREE_STAGE.REQUIREMENTS_FIX], [tacticalDesign, TACTICAL_DESIGN_STAGES[0]]].filter(([document]) => document.text === null);
  if (missing.length) return result(missing.map(([document, stage]) => ({ code: 'DOCUMENT_MISSING', message: `${document.path} does not exist; write it at this exact path (resolve it with harness-spec-path.mjs) before the stage returns completed`, owner_stage: stage })));
  const contexts = readContextDesign(tacticalDesign.text);
  // Older numbered plan sets have their original completion gate and no component-table ownership contract.
  if (!contexts && stage !== FINAL_TACTICAL_STAGE) {
    if (Object.keys(sections(tacticalDesign.text)).length || !/^## 2\. 업무\s*$/m.test(requirements.text)) return { ok: true, skipped: true, errors: [] };
    return result([{ code: 'CONTEXT_DESIGN_FORMAT_MISSING', message: `${TACTICAL_DESIGN_DOCUMENT} must use the Context component template and its marker`, owner_stage: canonicalStageId(WORKTREE_STAGE.DOMAIN_MODEL) }]);
  }
  const notes = [];
  const errors = tacticalDesignErrors({ requirements: requirements.text, tacticalDesign: tacticalDesign.text, bizItems: readBizItems(root, planSetId, { markdown: requirements.text }), notes, contextMap: await readContextMap(root, draftExecutionId), planSetId });
  recordFormatNotes(root, draftExecutionId, notes.map((item) => ({ ...item, path: tacticalDesign.path })));
  // Without a draft and without a committed text nothing tells which rows are new, so none is judged.
  const before = contexts && (await committedText(root, tacticalDesign.path) ?? (draftExecutionId ? (await planSetDocument(root, planSetId, TACTICAL_DESIGN_DOCUMENT)).text ?? '' : null));
  if (typeof before === 'string' && oversizedRows({ before, text: tacticalDesign.text }).length) {
    errors.push(...oversizedRows({ before, text: tacticalDesign.text, earlier: await earlierTexts(root, tacticalDesign.path) }));
  }
  const diagrams = stage === WORKTREE_STAGE.AGGREGATE_DESIGN || stage === FINAL_TACTICAL_STAGE ? (contexts || []).filter(needsClassDiagram) : [];
  for (const context of diagrams) {
    const source = await document(classDiagramPath(context.id, 'puml'));
    if (!/^\s*@startuml\b/m.test(source.text ?? '')) errors.push({
      code: 'CLASS_DIAGRAM_ARTIFACT_INVALID', message: `Write ${source.path} as a PlantUML source starting with @startuml`, id: context.id, owner_stage: WORKTREE_STAGE.AGGREGATE_DESIGN,
    });
  }
  if (stage === FINAL_TACTICAL_STAGE) errors.push(...await brokenRelativeLinks({ root, path: tacticalDesign.path, text: tacticalDesign.text }));
  // Cross-document traceability rules run at stage finish only; a section self-check (crossDocument: false) is per-document.
  if (stage === FINAL_TACTICAL_STAGE && crossDocument) errors.push(...checkContextDelivery(await readContextMap(root, draftExecutionId), contexts));
  // A section check shows what this and the earlier sections own; what a later section still has to write is not an error yet.
  return result(stage === FINAL_TACTICAL_STAGE ? errors : errors.filter((error) => stageOrder(error.owner_stage) <= stageOrder(stage)));
}

// A relative markdown link `[text](path)` of the design document must name an existing file. URLs, anchors and code are ignored,
// and so are links into the plan set itself (sibling drafts may not be published yet).
export async function brokenRelativeLinks({ root, path, text, owner_stage = FINAL_TACTICAL_STAGE }) {
  const prose = String(text).replace(/^(```|~~~)[^\n]*\n[\s\S]*?^\1[^\n]*$/gm, '').replace(/`[^`\n]*`/g, '');
  const found = [];
  for (const [, target] of prose.matchAll(/\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g)) {
    const file = decodeURI(target.split('#')[0].split('?')[0]);
    if (!file || /^[a-z][a-z0-9+.-]*:/i.test(file) || file.startsWith('/')) continue;
    const absolute = resolve(root, dirname(path), file);
    const inside = relative(resolve(root), absolute);
    if (inside.startsWith('..') || isAbsolute(inside)) { found.push({ code: 'RELATIVE_LINK_BROKEN', message: `${path} links to ${target}, which leaves the workspace; fix the relative path`, owner_stage }); continue; }
    if (inside.startsWith(dirname(path) + '/')) continue;
    try { await access(absolute); } catch { found.push({ code: 'RELATIVE_LINK_BROKEN', message: `${path} links to ${target}, which resolves to ${inside} and does not exist; fix the relative path from ${dirname(path)}`, owner_stage }); }
  }
  return found;
}

// A model cell may carry a parenthesised gloss that method cells leave out; both spellings name the same model.
const bareModelName = (value) => clean(value).replace(/\s*[(（][^)）]*[)）]/g, '').trim();
// domain-model declares the models and methods that aggregate-design assigns rules to, so its result names one declared
// method for every approved rule. The coverage lives only in the stage result; one finding per code lists every rule.
export function checkRuleCoverage({ requirements, contexts, coverage }) {
  const approved = unique(parseRequirements(requirements).rules);
  const found = new Map();
  const report = (code, rule, detail = rule) => found.set(code, [...(found.get(code) || []), { rule, detail }]);
  const seen = new Set();
  // result.rule_coverage copies the document's 규칙 책임 rows: a rule that has a row there is covered by that row.
  const documented = new Set(contexts.flatMap((context) => [...(context.rules ?? []).flatMap((row) => ids(row['규칙'], RULE_ID)), ...(context.outside ?? []).flatMap((row) => ids(row['모델에 넣지 않은 규칙'], RULE_ID))]));
  for (const entry of Array.isArray(coverage) ? coverage : []) {
    const rule = clean(entry?.rule_id);
    if (!approved.includes(rule)) { report('RULE_COVERAGE_RULE_UNKNOWN', rule || '(empty)'); continue; }
    if (seen.has(rule)) report('RULE_COVERAGE_DUPLICATE', rule);
    seen.add(rule);
    const context = contexts.find((item) => item.id === clean(entry.context));
    if (!context) { report('RULE_COVERAGE_CONTEXT_UNKNOWN', rule, `${rule} → ${clean(entry.context)}`); continue; }
    const model = context.models.find((row) => clean(row['모델']) === clean(entry.model))
      || context.models.find((row) => bareModelName(row['모델']) === bareModelName(entry.model));
    if (documented.has(rule)) continue;
    if (!model) { report('RULE_COVERAGE_MODEL_UNKNOWN', rule, `${rule} → ${context.id}/${clean(entry.model)}`); continue; }
    if (noBehavior(entry.method) || !declaresMethod(model, entry.method)) {
      report('RULE_COVERAGE_METHOD_UNKNOWN', rule, `${rule} → ${context.id}/${clean(entry.model)}.${methodName(entry.method)}`);
    }
  }
  for (const rule of approved) if (!seen.has(rule) && !documented.has(rule)) report('RULE_COVERAGE_MISSING', rule);
  return [...found].map(([code, items]) => ({
    code, id: unique(items.map((item) => item.rule)).join(', '), owner_stage: canonicalStageId(WORKTREE_STAGE.DOMAIN_MODEL),
    message: `${RULE_COVERAGE_MESSAGES[code]}: ${unique(items.map((item) => item.detail)).join(', ')}`,
  }));
}

// The first tactical-design submission lists every approved rule; later ones list only the rules whose model or method changed,
// and the rest is carried from the latest earlier output. The worker's own entries win and no rule repeats. A carried entry
// that no longer names a BC, model and method of `contexts` (the current document) is dropped, so its rule reads as missing.
export function mergeRuleCoverage({ requirements, coverage, previous, contexts = null }) {
  if (!Array.isArray(previous) || !previous.length) return coverage;
  const approved = unique(parseRequirements(requirements).rules);
  const own = Array.isArray(coverage) ? coverage : [];
  const seen = new Set(own.map((entry) => clean(entry?.rule_id)));
  const current = (entry) => !contexts || checkRuleCoverage({ requirements, contexts, coverage: [entry] }).every((error) => error.code === 'RULE_COVERAGE_MISSING');
  const carried = [];
  for (const entry of previous) {
    const rule = clean(entry?.rule_id);
    if (!approved.includes(rule) || seen.has(rule) || !current(entry)) continue;
    seen.add(rule);
    carried.push(entry);
  }
  return carried.length ? [...own, ...carried] : coverage;
}

// The runner's copy of the merged coverage of one execution. The worker rewrites output.json after a rejection, not this file.
export const RULE_COVERAGE_SNAPSHOT = 'rule-coverage.json';

// The carry source of the runner gate and of `harness-domain-model-check.mjs --result`: the latest tactical-design output of
// this plan set that listed coverage, whether it was completed, rejected or failed. An earlier submission of the running
// execution is read from its snapshot only, because its output.json is the submission being checked.
export async function loadCarriedCoverage({ root, session_directory = null, stages, executionId }) {
  if (!(await requiresRuleCoverage(root, { execution_id: executionId, session_directory }))) return null;
  const { readSkillSessionJson } = await import('./stage-runtime.mjs');
  const entry = stages?.[mergedStageId(FINAL_TACTICAL_STAGE)];
  const earlier = [...(entry?.attempts || []), entry].filter((item) => item?.execution_id && item.execution_id !== executionId).reverse();
  // An unreadable or missing file only means this source supplies nothing; a rule left uncovered is reported by the gate.
  const read = (path) => readSkillSessionJson({ root, session_directory, path }).catch(() => null);
  for (const item of [{ execution_id: executionId }, ...earlier]) {
    const directory = `runtime/executions/${item.execution_id}`;
    let coverage = (await read(`${directory}/${RULE_COVERAGE_SNAPSHOT}`))?.rule_coverage;
    if (!coverage?.length && item.execution_id !== executionId) {
      coverage = (item.result_ref ? (await read(item.result_ref))?.rule_coverage : null) || (await read(`${directory}/output.json`))?.result?.rule_coverage;
    }
    if (Array.isArray(coverage) && coverage.length) return { execution_id: item.execution_id, coverage };
  }
  return null;
}

// Runs prepared before rule_coverage existed keep a stored output schema without it and finish without coverage.
async function requiresRuleCoverage(root, input) {
  if (!input.execution_id) return false;
  const { readSkillSessionJson } = await import('./stage-runtime.mjs');
  try {
    const schema = await readSkillSessionJson({ root, session_directory: input.session_directory, path: `runtime/executions/${input.execution_id}/return.schema.json` });
    return Boolean(schema?.properties?.result?.properties?.rule_coverage);
  } catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}

// Use the stored stage identity and plan set when accepting a successful result.
export async function evaluateTacticalDesignGate({ root, input, envelope, draftExecutionId }) {
  const stage = input?.skill;
  const planSetId = input?.context?.plan_set_id;
  if (!TACTICAL_DESIGN_STAGES.includes(stage) || envelope?.status !== 'completed' || envelope?.code !== 'OK' || !planSetId) return null;
  if (input.context?.event_storming) {
    const { eventStormingStep } = await import('../stakeholders/event-storming-phase.mjs');
    const step = eventStormingStep(root, planSetId), written = (await planSetDocument(root, planSetId, 'event-storming.md', draftExecutionId)).text;
    const message = step && step !== 'done' ? `event storming is not confirmed by the user yet (next step: ${step}); run harness-event-storming.mjs run and follow its next` : step && !written ? 'event-storming.md is not written; run harness-event-storming.mjs write --document <the draft path>' : null;
    if (message) return { stage, ok: false, errors: [{ code: 'EVENT_STORMING_OPEN', path: `docs/specs/${planSetId}/event-storming.md`, message, owner_stage: stage }] };
  }
  if (input.context?.event_storming || input.context?.design_by_part) {
    const { openDesignPart } = await import('./design-parts.mjs');
    const part = openDesignPart(root, planSetId);
    if (part) return { stage, ok: false, errors: [{ code: 'DESIGN_PART_OPEN', path: `docs/specs/${planSetId}/${TACTICAL_DESIGN_DOCUMENT}`, message: `the user has not seen ${part} yet; run harness-design-part.mjs pause --part ${part} and return its question`, owner_stage: stage }] };
  }
  const verdict = await checkWorkspaceTacticalDesign({ root, planSetId, stage, draftExecutionId });
  // A caller that records only the status and code has no result to read the coverage from.
  if (!stageCovers(stage, WORKTREE_STAGE.DOMAIN_MODEL) || verdict.skipped || !envelope.result || !(await requiresRuleCoverage(root, input))) return { stage, ...verdict };
  const requirements = await planSetDocument(root, planSetId, 'requirements.md', draftExecutionId);
  const tacticalDesign = await planSetDocument(root, planSetId, TACTICAL_DESIGN_DOCUMENT, draftExecutionId);
  const contexts = requirements.text === null || tacticalDesign.text === null ? null : readContextDesign(tacticalDesign.text);
  if (!contexts) return { stage, ...verdict };
  const errors = canonicalOwners([...verdict.errors, ...checkRuleCoverage({ requirements: requirements.text, contexts, coverage: envelope.result.rule_coverage })]);
  return { stage, ...verdict, ok: errors.length === 0, errors };
}

// What the caller does with a rejection. A finding of the returning stage's own section is repaired by that stage; a finding
// that names an earlier stage is a settled section the stage may not edit, so the stage blocks and the earlier stage reopens.
export function gateFailureInstruction(verdict) {
  const earlier = unique(verdict.errors.map((error) => mergedStageId(error.owner_stage))).filter((stage) => stage !== mergedStageId(verdict.stage));
  const scope = verdict.stage === FINAL_TACTICAL_STAGE ? `the whole ${TACTICAL_DESIGN_DOCUMENT}` : `the sections and artifacts owned by ${verdict.stage}`;
  const uncovered = verdict.errors.some((error) => error.code.startsWith('RULE_COVERAGE_'));
  const coverageHelp = !uncovered ? '' : `. ${verdict.carry_source ? `Rules left out of result.rule_coverage are carried from execution ${verdict.carry_source}; add only the rules these errors name and those whose model or method you changed` : 'No earlier output supplies rule_coverage, so list every approved rule'}. Save the submission JSON and run harness-domain-model-check.mjs --workspace-root <absolute workspace root> --result <result JSON path> before submitting it`;
  const head = `The runner ran the tactical design gate (harness-domain-model-check.mjs) once on ${scope} for ${verdict.stage} and it failed. Nothing was committed or recorded, and the stage is still running.`;
  if (!earlier.length) return `${head} Return these errors to the same subagent so it repairs its own section and decision rows of ${TACTICAL_DESIGN_DOCUMENT} (never requirements.md or an earlier section only to make the gate pass) and rewrites its output file if its summary or artifacts change${coverageHelp}, then run finish again.`;
  return `${head} Errors whose owner_stage is ${earlier.join(', ')} are in sections of earlier stages, which are settled input and are not repaired by ${verdict.stage}. Return the errors to the same subagent so it returns blocked / DEPENDENCY_INCOMPLETE with result.owner_stage ${earlier[0]} (the earliest stage to reopen) and result.dependency_gap holding these errors as the evidence, without editing any earlier section, restores ${TACTICAL_DESIGN_DOCUMENT} to the content it had when the stage started, which is its committed content (the restart needs a clean tree) and rewrites its output file, then run finish again. The orchestrator then reopens ${earlier[0]} itself with --reopen-for and re-runs the stale stages in order, without asking the user.`;
}

export class TacticalGateError extends Error {
  constructor(verdict) {
    super(`Tactical design gate failed for ${verdict.stage}: ${verdict.errors.map((error) => `${error.code}${error.id ? ` (${error.id})` : ''} [${error.owner_stage}] ${error.message}`).join('; ')}`);
    this.name = 'TacticalGateError';
    this.verdict = verdict;
  }
}

export async function assertTacticalDesignGate(options) {
  const verdict = await evaluateTacticalDesignGate(options);
  if (verdict && !verdict.ok) throw new TacticalGateError(verdict);
  return verdict;
}
