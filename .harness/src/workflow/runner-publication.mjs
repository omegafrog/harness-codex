// ADR-016 D3c: tracker publication is a runner step after to-ticket, not a spawned worker.
// The tracker module is loaded lazily: worktree-stages imports this file, and a static import would form a cycle.

const TO_TICKET = 'to-ticket';
const LEGACY = 'tracker-publish';

// E2E addendum: publication.addendum carries its own status, valid only for the addendum to-ticket execution.
const addendumStatus = (entry) => { const a = entry?.publication?.addendum; return a && a.to_ticket_execution_id && a.to_ticket_execution_id === entry.execution_id ? a.status : null; };

export function publicationDone(stages) {
  const legacy = stages?.[LEGACY];
  if (legacy?.status === 'completed' && legacy.code === 'OK' && !legacy.stale) return true;
  const entry = stages?.[TO_TICKET];
  const publication = entry?.publication;
  if (addendumStatus(entry) === 'completed') return !entry.stale; // E2E addendum: the old record stays for the existing tickets
  return Boolean(entry && !entry.stale && publication?.status === 'completed'
    && publication.to_ticket_execution_id === entry.execution_id);
}

export function publicationApproved(stages) {
  const entry = stages?.[TO_TICKET];
  if (addendumStatus(entry) === 'approved') return !entry.stale;
  return Boolean(entry && !entry.stale && entry.publication?.status === 'approved'
    && entry.publication.to_ticket_execution_id === entry.execution_id);
}

export function migrateTrackerPublishStage(stages, now = new Date().toISOString()) {
  const legacy = stages?.[LEGACY];
  if (!legacy) return stages;
  const { [LEGACY]: _removed, ...next } = stages;
  const toTicket = next[TO_TICKET];
  if (!toTicket) return next;
  const base = { to_ticket_execution_id: toTicket.execution_id, migrated_from: LEGACY, migrated_at: now };
  if (legacy.status === 'completed' && legacy.code === 'OK') {
    next[TO_TICKET] = { ...toTicket, publication: { status: 'completed', published_issues: legacy.published_issues ?? legacy.result?.published_issues ?? [], completed_at: legacy.finished_at ?? now, ...base } };
  } else if (legacy.status) {
    next[TO_TICKET] = { ...toTicket, publication: { status: 'approved', approval_answer: legacy.approval_answer ?? null, ...base } };
  }
  return next;
}

const tracker = (name) => async (...args) => (await import('../tracker/publication.mjs'))[name](...args);
const DEFAULTS = { preparePublicationDrafts: tracker('preparePublicationDrafts'), updatePublication: tracker('updatePublication'), activatePublication: tracker('activatePublication') };

export async function runPublication({ root, planSetId, toTicketExecutionId, deps = {}, now = () => new Date().toISOString() }) {
  const api = { ...DEFAULTS, ...deps };
  const events = [];
  try {
    const drafts = await api.preparePublicationDrafts({ root, planSetId });
    const items = [];
    for (const draft of drafts) {
      const result = await api.updatePublication({ root, planSetId, planId: draft.plan_id, action: 'publish' });
      items.push({ plan_id: draft.plan_id, status: result?.status ?? 'published' });
      events.push({ type: 'publication_item', plan_id: draft.plan_id, status: result?.status ?? 'published', at: now() });
    }
    const activation = await api.activatePublication({ root, planSetId });
    events.push({ type: 'publication_completed', plan_set_id: planSetId, at: now() });
    return { ok: true, events, record: { status: 'completed', to_ticket_execution_id: toTicketExecutionId, items, published_issues: activation?.published_issues ?? [], completed_at: now() } };
  } catch (error) {
    events.push({ type: 'publication_failed', message: error.message, at: now() });
    return { ok: false, events, gate_error: { code: 'PUBLICATION_FAILED', why: `Tracker publication for ${planSetId} failed: ${error.message}`, fix: 'Resolve the tracker error (gh auth, repository, drafts), then run `next` again to retry publication.' } };
  }
}

// The orchestrator state files that carry the to-ticket entry (state.json, and workflow.json when it holds the state).
async function updateToTicket(root, change) {
  const { readFile, writeFile } = await import('node:fs/promises');
  const { join } = await import('node:path');
  let written = false;
  for (const name of ['state.json', 'workflow.json']) {
    const path = join(root, '.io/runtime/orchestrator', name);
    let raw;
    try { raw = JSON.parse(await readFile(path, 'utf8')); } catch { continue; }
    const state = raw?.state || raw;
    const entry = state?.stages?.[TO_TICKET];
    if (!entry) continue;
    state.stages[TO_TICKET] = change(entry);
    await writeFile(path, `${JSON.stringify(raw, null, 2)}\n`);
    written = true;
  }
  if (!written) throw new Error('No orchestrator state with a to-ticket entry was found');
}

// The user's transcript-verified publication approval: recorded on to-ticket, nothing is launched.
export async function recordPublicationApproval(root, { answer, now = new Date().toISOString() }) {
  await updateToTicket(root, (entry) => entry.publication?.addendum ? { ...entry, publication: { ...entry.publication, approval_answer: answer, addendum: { ...entry.publication.addendum, status: 'approved', to_ticket_execution_id: entry.execution_id, approval_answer: answer, approved_at: now } } } : { ...entry, publication: { status: 'approved', to_ticket_execution_id: entry.execution_id, approval_answer: answer, approved_at: now } });
}

// `next` runs this after an approved, unfinished publication: null when nothing is due, an ask on failure, else published.
export async function publishAfterApproval({ root, state, planSetId, deps = {} }) {
  const stages = state?.stages;
  if (!publicationApproved(stages) || publicationDone(stages)) return null;
  const executionId = stages[TO_TICKET].execution_id;
  if (stages[TO_TICKET].publication?.addendum) return publishAddendumStep({ root, planSetId, deps });
  const out = await runPublication({ root, planSetId, toTicketExecutionId: executionId, deps });
  if (!out.ok) {
    await updateToTicket(root, (entry) => ({ ...entry, publication: { ...entry.publication, last_error: out.gate_error, events: [...(entry.publication?.events || []), ...out.events] } }));
    return { kind: 'ask', stage_id: TO_TICKET, status: 'blocked', code: out.gate_error.code, gate_error: out.gate_error, summary: out.gate_error.why, questions: [], instruction: `Tell the user in Korean why publication failed and how to fix it (${out.gate_error.fix}), then run \`node .harness/scripts/harness.mjs next\` again.` };
  }
  await updateToTicket(root, (entry) => ({ ...entry, publication: { ...out.record, approval_answer: entry.publication?.approval_answer ?? null, events: [...(entry.publication?.events || []), ...out.events] } }));
  return { published: true, record: out.record };
}

// E2E addendum: only the `e2e` Issue is published; the carried record of the existing tickets is kept.
async function publishAddendumStep({ root, planSetId, deps }) {
  const { publishAddendum } = await import('../tracker/e2e-addendum-publication.mjs');
  const { clearAddendum } = await import('./e2e-addendum.mjs');
  try {
    const issue = await (deps.publishAddendum || publishAddendum)({ root, planSetId, deps: deps.tracker });
    await updateToTicket(root, (entry) => ({ ...entry, publication: { ...entry.publication, published_issues: [...(entry.publication.published_issues || []).filter((i) => i.plan_id !== issue.plan_id), { plan_id: issue.plan_id, url: issue.url }], addendum: { ...entry.publication.addendum, status: 'completed', to_ticket_execution_id: entry.execution_id, issue, completed_at: new Date().toISOString() } } }));
    clearAddendum(root);
    return { published: true, record: { status: 'completed', addendum: true } };
  } catch (error) {
    const gate_error = { code: 'PUBLICATION_FAILED', why: `E2E addendum publication for ${planSetId} failed: ${error.message}`, fix: 'Resolve the tracker error, then run `next` again to retry.' };
    return { kind: 'ask', stage_id: TO_TICKET, status: 'blocked', code: gate_error.code, gate_error, summary: gate_error.why, questions: [], instruction: `Tell the user in Korean why the E2E addendum publication failed and how to fix it (${gate_error.fix}), then run \`next\` again.` };
  }
}
