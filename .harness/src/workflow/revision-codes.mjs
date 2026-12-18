// Which stage may return which revision code. Evidence: the stage GUIDEs and references (requirements, to-ticket, plan-review,
// implement, implement-wrapper, tactical-code, contract-review, sync-contracts, e2e-test fast path, code-review repair).
// A stage not listed here returns none of them; its unfinished work is finished or handed back with blocked/DEPENDENCY_INCOMPLETE.
export const REVISION_OWNER_STAGE = { SPEC_REVISION_REQUIRED: 'requirements', PLAN_REVISION_REQUIRED: 'to-ticket', IMPLEMENTATION_REVISION_REQUIRED: 'implement-wrapper' };
export const REVISION_ALLOWED = {
  requirements: ['SPEC_REVISION_REQUIRED'],
  'requirements-fix': ['SPEC_REVISION_REQUIRED'],
  'to-ticket': ['SPEC_REVISION_REQUIRED', 'PLAN_REVISION_REQUIRED'],
  'plan-review': ['SPEC_REVISION_REQUIRED'],
  implement: ['SPEC_REVISION_REQUIRED'],
  'implement-wrapper': ['SPEC_REVISION_REQUIRED', 'PLAN_REVISION_REQUIRED'],
  'tactical-code': ['IMPLEMENTATION_REVISION_REQUIRED'],
  'contract-review': ['IMPLEMENTATION_REVISION_REQUIRED'],
  'tactical-contract-review': ['IMPLEMENTATION_REVISION_REQUIRED'],
  'sync-contracts': ['IMPLEMENTATION_REVISION_REQUIRED'],
  'e2e-test': ['SPEC_REVISION_REQUIRED', 'IMPLEMENTATION_REVISION_REQUIRED'],
  'code-review': ['SPEC_REVISION_REQUIRED'],
};
export const isRevisionCode = (code) => Object.hasOwn(REVISION_OWNER_STAGE, code);
export const revisionAllowed = (stage, code) => !isRevisionCode(code) || (REVISION_ALLOWED[stage] ?? []).includes(code);
export const allowedRevisionCodes = (stage) => REVISION_ALLOWED[stage] ?? [];
export const disallowedRevisionFeedback = (stage, code) => `${code} is not a result of ${stage}: it would send the workflow back to ${REVISION_OWNER_STAGE[code]}. If your work is unfinished, finish it (run the required checks and reviews) and submit completed/OK; if an earlier stage really owns a gap, return blocked/DEPENDENCY_INCOMPLETE with owner_stage as your guide says.`;
export function disallowedRevisionErrors(stage, value) {
  for (const [path, item] of [['$.code', value], ['$.result.code', value?.result]]) {
    if (item && typeof item === 'object' && isRevisionCode(item.code) && !revisionAllowed(stage, item.code)) return [{ path, rule: 'revision_code_not_allowed', expected: disallowedRevisionFeedback(stage, item.code), value: item.code }];
  }
  return null;
}
