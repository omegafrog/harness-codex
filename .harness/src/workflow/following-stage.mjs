// The stage after stageId in the main order; null for a stage outside it (never the first stage) or for the last one.
export function followingStage(sequence, stageId) {
  const at = sequence.indexOf(stageId);
  return at < 0 ? null : sequence[at + 1] ?? null;
}
