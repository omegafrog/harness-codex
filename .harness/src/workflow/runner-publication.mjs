// ADR-016 D3c: tracker publication is a runner step after to-ticket, not a spawned worker.
import { preparePublicationDrafts, updatePublication, activatePublication } from '../tracker/publication.mjs';

const TO_TICKET = 'to-ticket';
const LEGACY = 'tracker-publish';

export function publicationDone(stages) {
  const legacy = stages?.[LEGACY];
  if (legacy?.status === 'completed' && legacy.code === 'OK') return true;
  const entry = stages?.[TO_TICKET];
  const publication = entry?.publication;
  return Boolean(entry && !entry.stale && publication?.status === 'completed'
    && publication.to_ticket_execution_id === entry.execution_id);
}

export function publicationApproved(stages) {
  const entry = stages?.[TO_TICKET];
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

const DEFAULTS = { preparePublicationDrafts, updatePublication, activatePublication };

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
