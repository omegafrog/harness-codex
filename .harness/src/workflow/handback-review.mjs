// A ticket worker that hands work back to a completed ticket reports findings about that ticket's code. The owner must then
// settle every finding, so a finding that misreads the documents makes it build something the documents forbid. Before the
// handback is accepted, an independent read-only helper compares each finding with the documents and the code. Harness reads
// the helper's own recorded final message, never the worker's account of it, and checks the quoted sentence in the document.
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { handbackFindings } from './handback-gaps.mjs';
import { stageExecutionPaths } from './session-output.mjs';

export const HANDBACK_REVIEWER = 'code_researcher';
const VERDICTS = ['confirmed', 'refuted', 'not_a_finding'];
const flat = (text) => String(text ?? '').replace(/\s+/g, ' ').trim();
export const findingKey = (owner, text) => createHash('sha256').update(`${owner}\n${flat(text)}`).digest('hex').slice(0, 12);

// A ticket of the batch deferred to another ticket hands work back the same way, in a completed or failed result too.
// Only a deferral to a ticket outside the batch counts; deferredOwners() keeps those that are completed.
const deferralsOf = (raw, batchIds = []) => (Array.isArray(raw?.result?.deferred_tickets) ? raw.result.deferred_tickets : [])
  .filter((entry) => typeof entry?.owner_ticket === 'string' && entry.owner_ticket && (entry.owner_stage ?? 'tactical-code') === 'tactical-code' && !batchIds.includes(entry.owner_ticket));

export function handbackClaims(raw, { deferredTo = [] } = {}) {
  const result = raw?.result;
  const blocked = raw?.status === 'blocked' && raw?.code === 'DEPENDENCY_INCOMPLETE' && result?.owner_stage === 'tactical-code';
  const owners = blocked ? [result.owner_ticket, ...(Array.isArray(result.other_dependency_gaps) ? result.other_dependency_gaps : []).map((entry) => entry?.owner_ticket)] : [];
  return [...new Set([...owners, ...deferredTo].filter((owner) => typeof owner === 'string' && owner))]
    .flatMap((owner) => handbackFindings(raw, owner).map(({ text }) => ({ key: findingKey(owner, text), owner, text })));
}

const batchOf = (input) => (input?.context?.plan_ids?.length ? input.context.plan_ids : [input?.context?.plan_id].filter(Boolean));

// The completed tickets a deferral of this result names; none when the plan set cannot be read.
async function deferredOwners({ root, input, raw }) {
  const named = [...new Set(deferralsOf(raw, batchOf(input)).map((entry) => entry.owner_ticket))];
  if (!named.length) return [];
  const { ticketReadiness } = await import('./tactical-tickets.mjs');
  const tickets = await ticketReadiness({ root, planSetId: input.context?.plan_set_id }).catch(() => []);
  return named.filter((owner) => tickets.find((ticket) => ticket.plan_id === owner)?.status === 'completed');
}

// After the result is accepted: each deferral to a completed ticket whose findings the review confirmed (or could not
// review) is queued in pending-ticket-gaps.json under the deferred ticket. Its next launch then resumes the owner first
// with those findings (tactical-tickets.mjs redirectToIncompletePrerequisite), instead of running into the same gap again.
export async function queueDeferredHandbacks({ root, input, raw }) {
  const deferredTo = await deferredOwners({ root, input, raw });
  if (!deferredTo.length) return [];
  const { directory } = stageExecutionPaths(root, input.execution_id, { create: false });
  const record = await readFile(join(directory, 'handback-review.json'), 'utf8').then(JSON.parse, () => null);
  if (!record) return [];
  const kept = (owner, text) => record.unreviewed || record.verdicts?.[findingKey(owner, text)]?.verdict === 'confirmed';
  const queued = [];
  for (const entry of deferralsOf(raw, batchOf(input)).filter((item) => deferredTo.includes(item.owner_ticket) && typeof item.ticket === 'string')) {
    const texts = handbackFindings({ result: { deferred_tickets: [entry] } }, entry.owner_ticket).map(({ text }) => text).filter((text) => kept(entry.owner_ticket, text));
    if (texts.length) queued.push({ ticket: entry.ticket, owner_ticket: entry.owner_ticket, gap: texts.join(' ') });
  }
  if (!queued.length) return [];
  const path = join(root, '.io/runtime/orchestrator/pending-ticket-gaps.json');
  const current = await readFile(path, 'utf8').then(JSON.parse, () => ({}));
  for (const { ticket, owner_ticket, gap } of queued) {
    const key = `${input.context.plan_set_id}/${ticket}`;
    current[key] = [...(Array.isArray(current[key]) ? current[key] : []).filter((item) => item?.owner_ticket !== owner_ticket), { owner_ticket, gap }];
  }
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify(current, null, 2));
  // The redirect only launches the owner; the gap itself reaches the owner's implementer through its own queue.
  const { recordOwnerGaps } = await import('./stage-reopen.mjs');
  await recordOwnerGaps({ root, planSetId: input.context.plan_set_id, entries: queued.map(({ owner_ticket, gap }) => ({ owner_ticket, gap })) });
  return queued;
}

// The answers in the recorded final messages of this execution's helpers; a later answer about the same finding wins.
async function recordedAnswers(directory) {
  const lines = (await readFile(join(directory, 'subagents.jsonl'), 'utf8').catch(() => '')).split('\n').filter(Boolean);
  const answers = new Map();
  let finished = 0;
  for (const line of lines) {
    let event;
    try { event = JSON.parse(line); } catch { continue; }
    if (event.agent_type !== HANDBACK_REVIEWER || event.event !== 'SubagentStop' || typeof event.result !== 'string') continue;
    finished += 1;
    let list;
    try { list = JSON.parse(event.result.slice(event.result.indexOf('{'), event.result.lastIndexOf('}') + 1)).handback_review; } catch { continue; }
    for (const answer of Array.isArray(list) ? list : []) if (typeof answer?.key === 'string' && VERDICTS.includes(answer.verdict)) answers.set(answer.key, answer);
  }
  return { answers, finished };
}

// not_a_finding needs no quote; the other verdicts stand only on a sentence that is really in the named document.
async function quoted(root, answer) {
  if (answer.verdict === 'not_a_finding') return true;
  const path = resolve(root, String(answer.document ?? ''));
  if (!relative(root, path).startsWith(`docs${sep}`) || flat(answer.quote).length < 10) return false;
  return flat(await readFile(path, 'utf8').catch(() => '')).includes(flat(answer.quote));
}

function reviewAssignment({ root, planSetId, blockedIds, claims }) {
  const plans = join(root, 'docs/plans', planSetId);
  return [
    '# Review of findings about a completed ticket', '',
    `The worker of ${blockedIds.join(', ')} says that a completed ticket is wrong or incomplete. Its claims are below; they are unverified. Decide each one yourself from the documents and the current code. Change no file.`, '',
    ...claims.map(({ key, owner, text }) => `- key ${key}, about ticket ${owner} (${join(plans, `${owner}.md`)}): ${text}`), '',
    `Documents: ${blockedIds.map((id) => join(plans, `${id}.md`)).join(', ')}, ${join(root, 'docs/implementation', planSetId)}/ and ${join(root, 'docs/specs', planSetId)}/. The ticket and design documents decide, not the claim and not what the code happens to do.`, '',
    'Verdicts:',
    '- confirmed: a document sentence requires this of the named ticket, and the current code does not do it.',
    '- refuted: the code already does it, or a document says otherwise, or the documents assign it to another ticket (also when that is the blocked ticket). A claim with several parts is refuted when one part is wrong; name that part in reason. A rule about reading or searching data does not require that data can be written or published that way.',
    '- not_a_finding: the text states no defect (for example a summary or a request).', '',
    'Your final message is exactly one JSON object and nothing else, with one entry per key. quote is one sentence copied verbatim from the document; document is its path relative to the workspace root:',
    '{"handback_review":[{"key":"<key>","verdict":"confirmed|refuted|not_a_finding","document":"docs/...","quote":"...","reason":"what the code does, with file and line"}]}', '',
  ].join('\n');
}

// null when the handback may be accepted, else { gate, message, instruction } for the worker.
// spawnFailed: true when the host could not start a helper, null when that is unknown.
export async function handbackReviewRejection({ root, input, raw, spawnFailed = null }) {
  const claims = handbackClaims(raw, { deferredTo: await deferredOwners({ root, input, raw }).catch(() => []) });
  if (!claims.length) return null;
  const { directory } = stageExecutionPaths(root, input.execution_id, { create: false });
  const recordPath = join(directory, 'handback-review.json'), assignmentPath = join(directory, 'handback-review.md');
  const record = await readFile(recordPath, 'utf8').then(JSON.parse, () => ({}));
  const { answers, finished } = await recordedAnswers(directory);
  const open = [], refuted = [], verdicts = {};
  for (const claim of claims) {
    const answer = answers.get(claim.key);
    if (!answer || !await quoted(root, answer)) { open.push(claim); continue; }
    verdicts[claim.key] = { verdict: answer.verdict, ...(answer.verdict === 'not_a_finding' ? {} : { document: answer.document, quote: flat(answer.quote) }), ...(answer.reason ? { reason: flat(answer.reason).slice(0, 600) } : {}) };
    if (answer.verdict === 'refuted') refuted.push(claim);
  }
  const requests = Number(record.requests) || 0;
  const unavailable = open.length && !finished && requests > 0 && (spawnFailed === true || (spawnFailed === null && requests > 1));
  await mkdir(dirname(recordPath), { recursive: true });
  const save = (extra) => writeFile(recordPath, `${JSON.stringify({ requests, ...extra, verdicts }, null, 2)}\n`);
  if (unavailable) { await save({ unreviewed: true }); return null; }
  if (open.length) {
    await save({ requests: requests + 1 });
    const planSetId = input.context.plan_set_id;
    const blockedIds = batchOf(input);
    await writeFile(assignmentPath, reviewAssignment({ root, planSetId, blockedIds, claims: open }));
    const message = `${open.length} finding(s) about a completed ticket have no independent review with a sentence that is in the named document: ${open.map(({ key, text }) => `${key} (${text})`).join('; ')}`;
    return { gate: 'handback_review_check', message, instruction: `Start one ${HANDBACK_REVIEWER} helper with fork_turns "none" and exactly this message: "Read ${assignmentPath} and answer it. Your final message is the JSON object it asks for." Wait for it, then submit the same result again. Do not write the verdicts yourself: Harness reads the helper's own final message. If no helper can be started, submit again.` };
  }
  await save({});
  if (refuted.length || Object.values(verdicts).every(({ verdict }) => verdict === 'not_a_finding')) {
    const message = refuted.length ? `the independent review refuted ${refuted.map(({ key, owner, text }) => `"${text}" about ${owner} (${verdicts[key].document}: "${verdicts[key].quote}"${verdicts[key].reason ? `; ${verdicts[key].reason}` : ''})`).join('; ')}` : 'the independent review found no defect in the text handed back';
    return { gate: 'handback_review_check', message, instruction: 'Take each refuted finding out of dependency_gap, other_dependency_gaps and deferred_tickets, and keep the confirmed ones word for word, so that they need no new review. Follow the quoted document in your own ticket. When no confirmed finding is left, no prerequisite blocks this assignment: implement it and return completed.' };
  }
  return null;
}
