// ADR-016 D4: the cross-document traceability rules (BIZ ↔ AS ↔ API ↔ UI fields, caller) declared as data,
// evaluated by one checker over the structure model. Each rule names its documents, columns and error codes;
// the evaluators below read only table structure (columns, ids), never wording.
import { clean, ids, isBlank, parseTables } from './structure-model.mjs';
import { TACTICAL_DESIGN_DOCUMENT, TACTICAL_DESIGN_STAGES, WORKTREE_STAGE } from './worktree-stages.mjs';

const unique = (items) => [...new Set(items)];
const AS_ID = /\bAS-\d+\b/g;
const BIZ_ID = /\bBIZ-\d+\b/g;
const REQUIREMENT_ID = /\b(?:BIZ|INV|EX|AC)-\d+\b/g;
const TRACE = /근거|추적|trace/i;

// The implementation-design documents: the key column that marks a traced table, and the item each row names.
export const DOCUMENTS = Object.freeze({
  api: { name: 'api.md', owner: WORKTREE_STAGE.TACTICAL_API, key: (header) => header.some((name) => /method/i.test(name) && /path/i.test(name)), item: (row, header) => clean(row[header.find((name) => /method/i.test(name) && /path/i.test(name))]), kind: 'API endpoint', needsUseCase: true },
  data: { name: 'data.md', owner: WORKTREE_STAGE.TACTICAL_DATA, key: (header) => header.includes('저장 상태'), item: (row) => `${clean(row['소유 컨텍스트'] || '')} ${clean(row['저장 상태'])}`.trim(), kind: 'stored entity', skip: (row) => /^(?:없음|해당 없음)(?:\s|$|[—–-])/.test(clean(row['저장 상태'])) || isBlank(row['저장 상태']) },
  ui: { name: 'ui.md', legacy: 'ui-handoff.md', owner: WORKTREE_STAGE.FRONTEND_DESIGN_BRIEF, key: (header) => header.includes('화면'), item: (row) => clean(row['화면']), kind: 'screen' },
});

// The rule table. `kind` selects the evaluator; everything else is the rule's data.
export const TRACEABILITY_RULES = Object.freeze([
  // Every row of an implementation-design document cites declared use cases (AS) / requirements (BIZ, INV, EX, AC).
  Object.freeze({ id: 'design-item-cites', kind: 'cites', documents: Object.freeze(['api', 'data', 'ui']), code: 'UNTRACED_ITEM' }),
  // An endpoint's `호출 주체` labels are the `업무 주체` actors of the BIZ it traces (directly or through an AS).
  Object.freeze({ id: 'api-caller-actor', kind: 'actor', document: 'api', column: '호출 주체', code: 'CALLER_NOT_BIZ_ACTOR' }),
  // A screen's `필요 응답 필드` for an AS appear in the `응답 필드` of an endpoint tracing the same AS.
  Object.freeze({ id: 'ui-response-fields', kind: 'fields', from: Object.freeze({ document: 'ui', key: 'AS', column: '필요 응답 필드' }), to: Object.freeze({ document: 'api', column: '응답 필드' }), code: 'UI_FIELD_NOT_IN_RESPONSE', unknownCode: 'UI_FIELD_UNKNOWN_AS' }),
  // A CONTEXT-MAP.md relation's `전달 방식` is not `미정` and names every token a bounded context's `사용 인터페이스`
  // contract (its `제공 컨텍스트` and `전달 방식`) declares for the same context pair.
  Object.freeze({ id: 'context-map-delivery', kind: 'delivery', document: 'CONTEXT-MAP.md', column: '전달 방식', provider: '제공 컨텍스트', tokens: Object.freeze(['동기 조회', '비동기 이벤트', '없음', '미정']), owner: TACTICAL_DESIGN_STAGES.at(-1), code: 'CONTEXT_MAP_DELIVERY_MISMATCH' }),
]);

const traceColumn = (header) => header.find((name) => TRACE.test(name));
const keyedTables = (kind, text, ...columns) => parseTables(text || '').filter(({ header }) => DOCUMENTS[kind].key(header) && columns.every((name) => header.includes(name)));

// The traced rows of a document: every row of a table that has the document's key column, with what each row cites.
export function tracedRows(kind, text) {
  const spec = DOCUMENTS[kind];
  const rows = [];
  for (const table of keyedTables(kind, text)) {
    const trace = traceColumn(table.header);
    for (const row of table.rows) {
      if (spec.skip?.(row)) continue;
      const cell = trace === undefined ? '' : row[trace];
      rows.push({ item: spec.item(row, table.header), hasColumn: trace !== undefined, useCases: ids(cell, AS_ID), requirements: ids(cell, REQUIREMENT_ID) });
    }
  }
  return rows;
}

// BIZ items come from the one accessor (requirements.json, else the requirements.md parser); `업무 주체` is item.actor.
export const actorOf = (item) => String(item?.actor ?? '');
const normalLabel = (label) => String(label).replaceAll('`', '').replace(/[(（][^)）]*[)）]/g, '').replace(/\s+/g, '').toLowerCase();
const actorLabels = (cell) => clean(cell).replace(/\([^)]*\)/g, '').split(/[,，、·]/).map((label) => label.trim()).filter((label) => label && !/^[-—–]$|^없음$/.test(label));
const FIELD = /[A-Za-z_][\w.]*/g;
const fields = (cell) => (clean(cell).match(FIELD) || []);
const normalField = (name) => name.replace(/_/g, '').toLowerCase();

const contextSlug = (cell) => clean(cell).split(/[\s(]/)[0];
const pairKey = (a, b) => [a, b].sort().join(' ↔ ');

const EVALUATORS = {
  // ctx.contextMap: CONTEXT-MAP.md text; ctx.contexts: the bounded contexts of the design (each with `interfaces` rows).
  delivery(rule, ctx) {
    const squash = (text) => String(text).replaceAll('`', '').replace(/\s+/g, '');
    const tokensOf = (cell) => clean(cell).split(/\s*[,，/·]\s*/).map((piece) => rule.tokens.find((token) => squash(token) === squash(piece))).filter(Boolean);
    const contracts = new Map();
    for (const context of ctx.contexts || []) {
      for (const row of context.interfaces) {
        const provider = contextSlug(row[rule.provider]);
        const token = tokensOf(row[rule.column]).find((item) => item !== '미정');
        if (!provider || provider === context.id || !token) continue;
        const key = pairKey(context.id, provider);
        contracts.set(key, new Set([...(contracts.get(key) || []), token]));
      }
    }
    for (const table of parseTables(ctx.contextMap || '')) {
      if (!['Upstream', 'Downstream', rule.column].every((name) => table.header.includes(name))) continue;
      for (const row of table.rows) {
        const key = pairKey(contextSlug(row['Upstream']), contextSlug(row['Downstream']));
        const declared = contracts.get(key);
        if (!declared) continue;
        const tokens = tokensOf(row[rule.column]);
        const missing = [...declared].filter((token) => !tokens.includes(token));
        const unrecognized = !tokens.length && !isBlank(clean(row[rule.column]));
        if (unrecognized) { ctx.note?.(rule.code, `${rule.document} relation ${key} \`${rule.column}\` uses wording outside ${rule.tokens.join(', ')}: ${clean(row[rule.column]).slice(0, 80)}`, rule.document); continue; }
        if (tokens.includes('미정') || missing.length) ctx.fail(rule.code, `${rule.document} relation ${key} has \`${rule.column}\` ${clean(row[rule.column]) || '(empty)'}, but the bounded context contracts declare ${[...declared].join(', ')}; write one of ${rule.tokens.join(', ')} per contract (comma separated) without 미정`, rule.owner, key);
      }
    }
  },
  cites(rule, ctx) {
    for (const kind of rule.documents) {
      const spec = DOCUMENTS[kind];
      ctx.traced[kind] = tracedRows(kind, ctx.documents[kind]);
      for (const row of ctx.traced[kind]) {
        const label = `${spec.kind} \`${row.item}\` of ${spec.name}`;
        const how = row.hasColumn ? 'its `근거` cites' : `the table has no \`근거\` column, so it cites`;
        const soleUseCase = row.requirements.some((id) => /^BIZ-/.test(id) && [...ctx.useCases].filter(([, business]) => business.includes(id)).length === 1);
        const unknownUseCases = row.useCases.filter((id) => !ctx.useCases.has(id));
        const unknownRequirements = row.requirements.filter((id) => !ctx.known.has(id));
        if (unknownUseCases.length || unknownRequirements.length) ctx.fail(rule.code, `${label} cites ${[...unknownUseCases, ...unknownRequirements].join(', ')}, which ${TACTICAL_DESIGN_DOCUMENT} ${ctx.designLocation} / requirements.md does not declare. No scope is added after the requirements: remove the item`, spec.owner, row.item);
        else if (spec.needsUseCase ? !row.useCases.length && !soleUseCase : !row.useCases.length && !row.requirements.length) ctx.fail(rule.code, `${label}: ${how} no ${spec.needsUseCase ? `application-service use case (AS-xx of ${ctx.designLocation})` : 'use case (AS-xx) or requirement ID'}. Cite the use case that serves it, or remove the item: scope is never added after the requirements`, spec.owner, row.item);
      }
    }
  },
  actor(rule, ctx) {
    const spec = DOCUMENTS[rule.document];
    const actors = new Map(ctx.items.map((item) => [item.id, actorLabels(actorOf(item).split(':')[0])]));
    for (const table of keyedTables(rule.document, ctx.documents[rule.document], rule.column)) {
      const trace = traceColumn(table.header);
      for (const row of table.rows) {
        if (spec.skip?.(row) || trace === undefined) continue;
        const business = unique([...ids(row[trace], BIZ_ID), ...ids(row[trace], AS_ID).flatMap((as) => ctx.useCases.get(as) || [])]);
        const labelSets = business.map((id) => actors.get(id));
        if (!labelSets.length || labelSets.some((labels) => !labels?.length)) continue;
        const allowed = labelSets.flat();
        const allowedNormal = allowed.map(normalLabel);
        const stray = actorLabels(row[rule.column]).filter((label) => !allowedNormal.includes(normalLabel(label)));
        const item = spec.item(row, table.header);
        if (stray.length) ctx.note?.(rule.code, `${spec.name} endpoint `+'`'+item+'`'+` names caller ${stray.join(', ')}, which is not an 업무 주체 actor of ${business.join(', ')} (${unique(allowed).join(', ')})`, spec.name);
      }
    }
  },
  fields(rule, ctx) {
    const { from, to } = rule;
    const fromTables = keyedTables(from.document, ctx.documents[from.document], from.key, from.column);
    const toTables = keyedTables(to.document, ctx.documents[to.document], to.column);
    if (!fromTables.length || !toTables.length) return;
    const provided = new Map();
    for (const table of toTables) {
      const trace = traceColumn(table.header);
      if (trace === undefined) continue;
      for (const row of table.rows) {
        if (DOCUMENTS[to.document].skip?.(row)) continue;
        for (const as of ids(row[trace], AS_ID)) provided.set(as, new Set([...(provided.get(as) || []), ...fields(row[to.column]).map(normalField)]));
      }
    }
    for (const table of fromTables) {
      for (const row of table.rows) {
        const screen = DOCUMENTS[from.document].item(row, table.header);
        for (const as of ids(row[from.key], AS_ID)) {
          if (!ctx.useCases.has(as)) {
            ctx.fail(rule.unknownCode, `${DOCUMENTS[from.document].name} screen \`${screen}\` cites ${as}, which is not an Application Service method`, DOCUMENTS[from.document].owner, `${screen} / ${as}`);
            continue;
          }
          const missing = fields(row[from.column]).filter((field) => !provided.get(as)?.has(normalField(field)));
          if (missing.length) ctx.fail(rule.code, `${DOCUMENTS[from.document].name} screen \`${screen}\` needs ${missing.join(', ')} from ${as}, but no ${DOCUMENTS[to.document].name} endpoint tracing ${as} lists it under \`${to.column}\``, DOCUMENTS[to.document].owner, `${screen} / ${as}`);
        }
      }
    }
  },
};

// The one checker: evaluates the named rules (all by default) in table order. `ctx` carries the documents, BIZ items,
// the AS → BIZ map, the declared requirement ids and `fail(code, message, owner_stage, id)`; `ctx.traced` is filled by `cites`.
export function checkTraceability(ctx, ruleIds = null) {
  ctx.traced ??= {};
  for (const rule of TRACEABILITY_RULES) if (!ruleIds || ruleIds.includes(rule.id)) EVALUATORS[rule.kind](rule, ctx);
  return ctx.traced;
}
