// ADR-016 D14: to-ticket writes docs/plans/<plan-set-id>/tickets.json; ticket ids and dependencies come from it. A
// ticket is completed by its implementation commit (tactical-tickets.mjs) or when every BIZ item it covers passes.
import { TICKET_BATCH_LIMIT } from './ticket-batch.mjs';
import { existsSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { gateError } from './gate-error.mjs';
import { requirementsJsonPath } from './requirements-json.mjs';
import { validPublicPrerequisite } from './ticket-test-check.mjs';

export const TICKETS_JSON_SCHEMA_VERSION = 1;
export const TICKETS_JSON = 'tickets.json';
const TICKET_FIELDS = ['id', 'title', 'biz_ids', 'depends_on', 'done_when'];
const OPTIONAL_TICKET_FIELDS = ['public_prerequisites'];
const TICKET_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const nonEmpty = (value) => typeof value === 'string' && value.trim() !== '';

export const ticketsJsonPath = (planSetId) => `docs/plans/${planSetId}/${TICKETS_JSON}`;
export const isTicketsJsonPath = (path) => typeof path === 'string' && /^docs\/plans\/[A-Za-z0-9][A-Za-z0-9._-]*\/tickets\.json$/.test(path);

// `requirements` (a parsed requirements.json) is optional; without it the BIZ checks are skipped.
export function validate(json, { path = TICKETS_JSON, requirements = null } = {}) {
  const errors = [];
  const add = (code, where, why, fix) => errors.push(gateError({ code, path, id: where || undefined, why: `${path}${where ? ` ${where}` : ''}: ${why}`, fix: `Edit ${path}${where ? ` at ${where}` : ''}: ${fix}` }));
  const invalid = (where, why, fix) => add('TICKETS_JSON_INVALID', where, why, fix);
  if (!json || typeof json !== 'object' || Array.isArray(json)) { invalid('', 'the document is not a JSON object', 'write { schema_version, plan_set_id, tickets: [...] }'); return errors; }
  if (json.schema_version !== TICKETS_JSON_SCHEMA_VERSION) invalid('schema_version', `schema_version is ${JSON.stringify(json.schema_version)}`, `set schema_version to ${TICKETS_JSON_SCHEMA_VERSION}`);
  if (!nonEmpty(json.plan_set_id)) invalid('plan_set_id', 'plan_set_id is missing', 'set plan_set_id to the plan set id of this docs/plans directory');
  if (!Array.isArray(json.tickets) || !json.tickets.length) { invalid('tickets', 'tickets is not a non-empty array', 'give tickets as an array of ticket objects'); return errors; }
  const ids = new Set();
  const stringList = (value) => Array.isArray(value) && value.every(nonEmpty);
  for (const [index, ticket] of json.tickets.entries()) {
    const where = nonEmpty(ticket?.id) ? ticket.id : `tickets[${index}]`;
    if (!ticket || typeof ticket !== 'object' || Array.isArray(ticket)) { invalid(where, 'the ticket is not an object', `give the ticket the fields ${TICKET_FIELDS.join(', ')}`); continue; }
    const extra = Object.keys(ticket).filter((key) => !TICKET_FIELDS.includes(key) && !OPTIONAL_TICKET_FIELDS.includes(key));
    if (extra.length) invalid(where, `the ticket has unknown field(s) ${extra.join(', ')}`, `keep only ${TICKET_FIELDS.join(', ')}`);
    if (!TICKET_ID.test(ticket.id ?? '')) invalid(where, `id ${JSON.stringify(ticket.id)} is not a ticket id`, 'use letters, digits, ".", "_" or "-"');
    else if (ids.has(ticket.id)) invalid(where, `id ${ticket.id} is used twice`, 'give each ticket its own id');
    ids.add(ticket.id);
    if (!nonEmpty(ticket.title)) invalid(where, 'title is missing', 'write a one-line title');
    if (!stringList(ticket.biz_ids) || !ticket.biz_ids.length) invalid(where, 'biz_ids is not a non-empty list of BIZ ids', 'list the BIZ ids this ticket implements');
    if (!stringList(ticket.depends_on)) invalid(where, 'depends_on is not a list of ticket ids', 'give depends_on as a list (empty when none)');
    if (ticket.public_prerequisites !== undefined) {
      const edges = ticket.public_prerequisites;
      if (!Array.isArray(edges) || edges.length > 12 || edges.some((edge) => !validPublicPrerequisite(edge)) || new Set(edges.map((edge) => edge.producer + ':' + edge.symbol)).size !== edges.length) invalid(where, 'public_prerequisites contains malformed or duplicate proof declarations', 'give at most 12 unique { producer, symbol, test: { runner, file, name } } declarations');
      else if (!Array.isArray(ticket.depends_on) || edges.some((edge) => edge.producer === ticket.id || !ticket.depends_on.includes(edge.producer))) invalid(where, 'a public prerequisite does not name a direct producer dependency', 'name an actual producer in depends_on or omit that obligation');
    }
    if (!stringList(ticket.done_when) || !ticket.done_when.length) invalid(where, 'done_when is not a non-empty list', 'list the observable completion conditions');
  }
  if (errors.length) return errors;
  for (const ticket of json.tickets) for (const need of ticket.depends_on) {
    if (!ids.has(need) || need === ticket.id) add('TICKETS_DEPENDENCY_UNKNOWN', ticket.id, `depends_on names ${need}, which is not another ticket`, 'name only other ticket ids of this file');
  }
  const cycle = findCycle(json.tickets);
  if (cycle) add('TICKETS_DEPENDENCY_CYCLE', cycle[0], `depends_on forms a cycle ${cycle.join(' -> ')}`, 'remove one dependency of the cycle');
  if (requirements && Array.isArray(requirements.items)) {
    const biz = requirements.items.map((item) => item?.id).filter(nonEmpty);
    const covered = new Set();
    for (const ticket of json.tickets) for (const id of ticket.biz_ids) {
      covered.add(id);
      if (!biz.includes(id)) add('TICKETS_BIZ_UNKNOWN', ticket.id, `biz_ids names ${id}, which requirements.json does not define`, 'name only BIZ ids of requirements.json');
    }
    for (const id of biz) if (!covered.has(id)) add('TICKETS_BIZ_UNCOVERED', '', `${id} of requirements.json is covered by no ticket`, `add ${id} to the biz_ids of the ticket that implements it`);
  }
  return errors;
}

function findCycle(tickets) {
  const needs = new Map(tickets.map((ticket) => [ticket.id, ticket.depends_on.filter((id) => id !== ticket.id)]));
  const state = new Map();
  const stack = [];
  const visit = (id) => {
    state.set(id, 1); stack.push(id);
    for (const next of needs.get(id) ?? []) {
      if (state.get(next) === 1) return [...stack.slice(stack.indexOf(next)), next];
      if (!state.has(next) && needs.has(next)) { const found = visit(next); if (found) return found; }
    }
    state.set(id, 2); stack.pop();
    return null;
  };
  for (const id of needs.keys()) if (!state.has(id)) { const found = visit(id); if (found) return found; }
  return null;
}

const readJson = async (path) => { try { return JSON.parse(await readFile(path, 'utf8')); } catch (error) { if (error.code === 'ENOENT') return null; throw error; } };
export const readTicketsJson = (root, planSetId) => readJson(join(root, ticketsJsonPath(planSetId)));
export const readRequirementsJson = (root, planSetId) => readJson(join(root, requirementsJsonPath(planSetId)));

// True when every biz_id has passes:true. Returns null when requirements.json is absent.
export function ticketDone(ticket, requirements) {
  if (!requirements || !Array.isArray(requirements.items)) return null;
  const passes = new Map(requirements.items.map((item) => [item.id, item.passes === true]));
  return ticket.biz_ids.every((id) => passes.get(id) === true);
}

// The runner is synchronous, while the authoritative readiness check reads tracker state asynchronously.
// Use the same check as the launch gate, including for older plans without requirements.json.
export function nextReadyTicketForRunner(root, planSetId) {
  if (!planSetId) throw new Error('Plan set ID is required to select a ready ticket');
  const moduleUrl = new URL('./tactical-tickets.mjs', import.meta.url).href;
  const script = 'const {ticketReadiness}=await import(process.argv[1]); const tickets=await ticketReadiness({root:process.argv[2],planSetId:process.argv[3]}); process.stdout.write(JSON.stringify(tickets.filter(t=>t.ready).map(t=>t.plan_id)));';
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script, moduleUrl, root, planSetId], { cwd: root, encoding: 'utf8', timeout: 120000, maxBuffer: 1024 * 1024 });
  if (child.error || child.status !== 0) throw new Error(`Ticket readiness could not be checked: ${child.error?.message || child.stderr?.trim() || `exit ${child.status}`}`);
  let ready;
  try { ready = JSON.parse(child.stdout); } catch { throw new Error('Ticket readiness returned invalid output'); }
  if (!Array.isArray(ready) || ready.some((id) => typeof id !== 'string' || !TICKET_ID.test(id))) throw new Error('Ticket readiness returned invalid ticket IDs');
  // Plan sets without tickets.json keep running one ticket at a time.
  if (!existsSync(join(root, ticketsJsonPath(planSetId)))) return ready[0] ?? null;
  // Several ready non-frontend tickets are one batch ("a,b,c"); a frontend ticket is always built alone.
  const frontend = (id) => {
    try { return /^frontend:\s*true\s*$/m.test(readFileSync(join(root, 'docs/plans', planSetId, `${id}.md`), 'utf8').match(/^---\n([\s\S]*?)\n---/)?.[1] || ''); } catch { return false; }
  };
  if (!ready.length || frontend(ready[0])) return ready[0] ?? null;
  return ready.filter((id) => !frontend(id)).slice(0, TICKET_BATCH_LIMIT).join(',');
}

// ADR-016 D14: a completed to-ticket finish needs a valid tickets.json; a missing or invalid file is a gate rejection.
export async function evaluateTicketsJsonGate({ root, input, envelope, planSetId }) {
  if (input?.skill !== 'to-ticket' || envelope?.status !== 'completed' || !planSetId) return null;
  const path = ticketsJsonPath(planSetId);
  const reject = (why, fix) => ({ ok: false, stage: 'to-ticket', errors: [gateError({ code: 'TICKETS_JSON_INVALID', path, why, fix })] });
  let tickets;
  try { tickets = await readTicketsJson(root, planSetId); } catch (error) {
    return reject(`${path} is not valid JSON (${error.message})`, `Write ${path} again as one valid JSON document`);
  }
  if (!tickets) return reject(`${path} is missing`, `Write ${path} as { schema_version: ${TICKETS_JSON_SCHEMA_VERSION}, plan_set_id, tickets: [{ id, title, biz_ids, depends_on, done_when }] } with one entry per ticket`);
  const requirements = await readRequirementsJson(root, planSetId).catch(() => null);
  const errors = validate(tickets, { path, requirements });
  return errors.length ? { ok: false, stage: 'to-ticket', errors } : { ok: true };
}
