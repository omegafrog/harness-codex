// What a user's change request asked for, item by item. Nothing compared the request with the submitted document: a worker that
// left most of the named rows as they were could only submit "completed" (failed was refused), and nobody saw the difference.
// The worker lists each thing the request asks for; Harness checks the part that can be read from the document (a named row
// that is said to be done has changed) and lets an honest "not done" end the execution.
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { RERUN_FEEDBACK } from './answer-text.mjs';
import { committedText, designRows } from './design-row-size.mjs';
import { planSetDocument } from './domain-model-gate.mjs';

export const requestItemsOf = (raw) => raw?.result?.request_items ?? raw?.request_items ?? null;
export const unfinishedItems = (raw) => (requestItemsOf(raw) || []).filter((entry) => entry?.status === 'not_done');

const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const mentions = (text, name) => new RegExp(`(?<![A-Za-z0-9_-])${escape(name)}(?![A-Za-z0-9_-])`).test(text);

export function requestItemErrors({ request, items, before, after }) {
  const list = Array.isArray(items) ? items : [];
  if (!list.length) return [{ code: 'REQUEST_ITEMS_MISSING', message: 'result.request_items is empty: list what the user\'s request asks for and the state of each item.' }];
  const errors = list.filter((entry) => entry.status === 'not_done').map((entry) => ({ code: 'REQUEST_ITEM_NOT_DONE', message: `${entry.item}: ${entry.reason || 'not done'}` }));
  for (const entry of list) if (entry.status === 'already_met' && !String(entry.reason || '').trim()) errors.push({ code: 'REQUEST_ITEM_REASON_MISSING', message: `${entry.item}: say where the document already says so.` });
  const texts = (rows) => { const map = new Map(); for (const row of rows) map.set(row.name, `${map.get(row.name) || ''}${row.text}\n`); return map; };
  const old = texts(designRows(before)), now = texts(designRows(after));
  // Only names written in Latin letters can be told apart from ordinary words of a request.
  const named = [...new Set([...old.keys(), ...now.keys()])].filter((name) => /^[A-Za-z][\w-]{3,}$/.test(name) && mentions(request, name));
  for (const name of named) {
    const own = list.filter((entry) => mentions(`${entry.item} ${entry.reason || ''}`, name));
    if (!own.length) errors.push({ code: 'REQUEST_ITEM_UNLISTED', message: `The request names ${name}, and no item does.` });
    else if (own.every((entry) => entry.status === 'done') && old.get(name) === now.get(name)) errors.push({ code: 'REQUEST_ITEM_UNCHANGED', message: `${name} is listed as done, but its row is the same as before.` });
  }
  return errors;
}

// The request of a user revision; null for every other execution, a plain rerun included.
export async function userRequest({ session, executionId, input }) {
  if (input?.skill !== 'tactical-design' || input.context?.user_revision !== true) return null;
  const read = (name) => readFile(join(session, 'runtime/executions', executionId, name), 'utf8').then(JSON.parse, () => null);
  const request = (await read('feedback.json'))?.feedback;
  if (typeof request !== 'string' || !request.trim() || request === RERUN_FEEDBACK) return null;
  // A run prepared before the field existed has no place to put the items.
  return (await read('return.schema.json'))?.properties?.result?.properties?.request_items ? request : null;
}

export async function requestItemsRejection({ root, session, planSetId, executionId, input, raw }) {
  if (raw.status !== 'completed' || raw.code !== 'OK') return null;
  const request = await userRequest({ session, executionId, input });
  if (request === null) return null;
  const document = await planSetDocument(root, planSetId, 'tactical-design.md', executionId);
  const errors = requestItemErrors({ request, items: requestItemsOf(raw), before: await committedText(root, document.path) ?? '', after: document.text ?? '' });
  if (!errors.length) return null;
  return { gate: 'user_request_items', stage: input.skill, errors, instruction: 'Do what the user asked and is not done yet, and correct result.request_items. If you cannot finish an item, submit failed / EXECUTION_ERROR with that item as not_done and the reason; it is accepted.' };
}
