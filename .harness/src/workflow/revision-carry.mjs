// A relaunch of an interrupted user revision (retry after cancel or pause, automatic relaunch after a failed execution, take-over)
// keeps the revision: the predecessor carried user_revision and its request is still unfinished, because a later completed
// execution would have made the predecessor completed, not interrupted. Returns the feedback to relaunch with, or null.
export async function carriedRevisionFeedback({ userRevision, interrupted, previousInput, stageId, revisionStages, feedback, readPreviousFeedback }) {
  if (userRevision || !interrupted || previousInput?.context?.user_revision !== true || !revisionStages.has(stageId)) return null;
  if (feedback !== null) return feedback;
  const stored = await readPreviousFeedback().catch(() => null);
  return typeof stored?.feedback === 'string' && stored.feedback.trim() ? stored.feedback : null;
}
