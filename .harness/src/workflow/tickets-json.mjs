// ADR-016 D14: to-ticket writes docs/plans/<plan-set-id>/tickets.json; ticket ids and dependencies come from it. A
// ticket is completed by its implementation commit (tactical-tickets.mjs) or when every BIZ item it covers passes.
import { TICKET_BATCH_LIMIT } from './ticket-batch.mjs';
import { existsSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { gateError } from './gate-error.mjs';
import { requirementsJsonPath } from './requirements-json.mjs';

export const TICKETS_JSON_SCHEMA_VERSION = 1;
export const TICKETS_JSON = 'tickets.json';
const TICKET_FIELDS = ['id', 'title', 'biz_ids', 'depends_on', 'done_when', 'provides', 'application_services'];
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
    const extra = Object.keys(ticket).filter((key) => !TICKET_FIELDS.includes(key));
    if (extra.length) invalid(where, `the ticket has unknown field(s) ${extra.join(', ')}`, `keep only ${TICKET_FIELDS.join(', ')}`);
    if (!TICKET_ID.test(ticket.id ?? '')) invalid(where, `id ${JSON.stringify(ticket.id)} is not a ticket id`, 'use letters, digits, ".", "_" or "-"');
    else if (ids.has(ticket.id)) invalid(where, `id ${ticket.id} is used twice`, 'give each ticket its own id');
    ids.add(ticket.id);
    if (!nonEmpty(ticket.title)) invalid(where, 'title is missing', 'write a one-line title');
    if (!stringList(ticket.biz_ids) || (!ticket.biz_ids.length && ticket.id !== 'e2e')) invalid(where, 'biz_ids is not a non-empty list of BIZ ids', 'list the BIZ ids this ticket implements');
    if (!stringList(ticket.depends_on)) invalid(where, 'depends_on is not a list of ticket ids', 'give depends_on as a list (empty when none)');
    if (ticket.provides !== undefined && (!stringList(ticket.provides))) invalid(where, 'provides is not a list of non-empty contract names', 'list the exact names of the public contracts this ticket creates or changes (empty list when none)');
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
  // A ticket without BIZ items (the final `e2e` ticket) is completed only by its implementation commit, never vacuously.
  if (!ticket.biz_ids?.length) return false;
  const passes = new Map(requirements.items.map((item) => [item.id, item.passes === true]));
  return ticket.biz_ids.every((id) => passes.get(id) === true);
}

// The runner is synchronous, while the authoritative readiness check reads tracker state asynchronously.
// Use the same check as the launch gate, including for older plans without requirements.json.
export function nextReadyTicketForRunner(root, planSetId) {
  if (!planSetId) throw new Error('Plan set ID is required to select a ready ticket');
  const moduleUrl = new URL('./tactical-tickets.mjs', import.meta.url).href;
  // A frontend ticket is built by the separate frontend-design workflow; tactical-code may take it only after its visual
  // review, the same check the launch applies (assertFrontendTicketOrder). Until then it is not offered to tactical-code.
  const orderUrl = new URL('./stage-input.mjs', import.meta.url).href;
  const script = [
    'const [moduleUrl, root, planSetId, orderUrl] = process.argv.slice(1);',
    'const {ticketReadiness}=await import(moduleUrl);',
    'const ready=(await ticketReadiness({root,planSetId})).filter(t=>t.ready).map(t=>t.plan_id);',
    'let startable=ready;',
    'try {',
    '  const {assertFrontendTicketOrder}=await import(orderUrl); const fs=await import("node:fs"); const path=await import("node:path");',
    '  let state={stages:{}}; try { state=JSON.parse(fs.readFileSync(path.join(root,".io/runtime/orchestrator/state.json"),"utf8")); } catch {}',
    '  const frontend=(id)=>{ try { return /^frontend:\\s*true\\s*$/m.test(fs.readFileSync(path.join(root,"docs/plans",planSetId,id+".md"),"utf8").match(/^---\\n([\\s\\S]*?)\\n---/)?.[1]||""); } catch { return false; } };',
    '  startable=[]; for (const id of ready) { if (!frontend(id)) { startable.push(id); continue; } try { await assertFrontendTicketOrder({root,session:null,state,stageId:"tactical-code",planSetId,planId:id}); startable.push(id); } catch {} }',
    '} catch { startable=ready; }',
    'process.stdout.write(JSON.stringify(startable));',
  ].join('\n');
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script, moduleUrl, root, planSetId, orderUrl], { cwd: root, encoding: 'utf8', timeout: 120000, maxBuffer: 1024 * 1024 });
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
  if (!errors.length) errors.push(...await applicationServiceErrors({ root, planSetId, tickets, path }));
  return errors.length ? { ok: false, stage: 'to-ticket', errors } : { ok: true };
}

// Ticket size is counted, not estimated: each ticket lists the tactical-design Application Service ids (AS-nn) it
// implements, every one is owned by exactly one ticket, and a ticket not implemented yet owns at most this many.
export const MAX_TICKET_APPLICATION_SERVICES = 2;
export async function applicationServiceErrors({ root, planSetId, tickets, path = ticketsJsonPath(planSetId) }) {
  const design = await readFile(join(root, 'docs/specs', planSetId, 'tactical-design.md'), 'utf8').catch(() => '');
  const defined = [...new Set([...design.matchAll(/^\|\s*(AS-\d+)\s*\|/gm)].map((match) => match[1]))];
  if (!defined.length) return [];
  const errors = [];
  const add = (code, where, why, fix) => errors.push(gateError({ code, path, id: where || undefined, why: `${path}${where ? ` ${where}` : ''}: ${why}`, fix: `Edit ${path}${where ? ` at ${where}` : ''}: ${fix}` }));
  // An implemented ticket keeps its size: `refresh` means its document changed after its implementation commit, not that it is new.
  let completed = new Set();
  try {
    const { ticketReadiness } = await import('./tactical-tickets.mjs');
    completed = new Set((await ticketReadiness({ root, planSetId })).filter((ticket) => ticket.status === 'completed' || ticket.refresh).map((ticket) => ticket.plan_id));
  } catch { /* nothing is exempt */ }
  const owner = new Map();
  for (const ticket of tickets.tickets) {
    const ids = ticket.application_services;
    if (!Array.isArray(ids) || ids.some((id) => typeof id !== 'string')) { add('TICKETS_AS_INVALID', ticket.id, 'application_services is not a list of AS ids', 'list the tactical-design Application Service ids (AS-nn) this ticket implements, [] when none'); continue; }
    for (const id of ids) {
      if (!defined.includes(id)) add('TICKETS_AS_UNKNOWN', ticket.id, `application_services names ${id}, which tactical-design.md does not define`, 'name only AS ids of the tactical-design Application Service table');
      else if (owner.has(id)) add('TICKETS_AS_DUPLICATE', ticket.id, `${id} is already owned by ${owner.get(id)}`, 'give each AS id to exactly one ticket');
      else owner.set(id, ticket.id);
    }
    if (!completed.has(ticket.id) && ids.length > MAX_TICKET_APPLICATION_SERVICES) add('TICKETS_TOO_LARGE', ticket.id, `it implements ${ids.length} Application Services (${ids.join(', ')}); a ticket implements at most ${MAX_TICKET_APPLICATION_SERVICES}`, `split it by its INV·EX·AC groups so each ticket implements at most ${MAX_TICKET_APPLICATION_SERVICES}`);
  }
  for (const id of defined) if (!owner.has(id)) add('TICKETS_AS_UNCOVERED', '', `${id} of tactical-design.md is implemented by no ticket`, `add ${id} to the application_services of the ticket that implements it`);
  return errors;
}
