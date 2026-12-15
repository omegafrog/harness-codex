// Decides whether an incomplete tactical-code ticket is retried autonomously.
// Record: { execution_id, head, count }; a legacy string value counts as one retry without a known head.
export const MAX_INCOMPLETE_RETRIES = 3;

export function normalizeIncompleteRecord(record) {
  if (!record) return { execution_id: null, head: null, count: 0 };
  if (typeof record === 'string') return { execution_id: record, head: null, count: 1 };
  return { execution_id: record.execution_id ?? null, head: record.head ?? null, count: Number(record.count) || 0 };
}

export function incompleteRetryDecision({ record, head }) {
  const current = normalizeIncompleteRecord(record);
  if (current.count >= MAX_INCOMPLETE_RETRIES) return false;
  if (current.count === 0) return true;
  return Boolean(head && current.head && head !== current.head);
}
