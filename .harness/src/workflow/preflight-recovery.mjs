// A legacy implementation worker could report this specific, now-removed E2E-manifest prerequisite.
// Rechecking the real preflight is mandatory; a worker retry still validates its own runtime.
export function canRetryLegacyPreflight({ stageId, entry, pending, input, alreadyRetried, probeStatus, probe }) {
  const id = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
  return stageId === 'tactical-code' && entry?.status === 'blocked' && entry.code === 'ENVIRONMENT_UNAVAILABLE'
    && pending?.stage_id === stageId && pending.unblock === true && !pending.questions?.length
    && typeof pending.summary === 'string' && pending.summary.includes('project_preparation_required')
    && pending.summary.includes('.harness/agents/execution.json')
    && id.test(input?.context?.plan_id || '') && id.test(input?.context?.plan_set_id || '')
    && !alreadyRetried && probeStatus === 0 && probe?.valid === true && probe.project_readiness?.status === 'pass';
}
