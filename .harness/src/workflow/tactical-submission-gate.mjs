import { designSignatureMismatches, signatureMessage } from './signature-check.mjs';
import { readDocumentTexts } from './review-ledger.mjs';
// The tactical review and invariant decision gates of a tactical-design / interface submission. `finish` runs them as the hard
// backstop after the worker ended; `receive` runs them while the worker is still present, so it repairs in place instead of
// a new execution restarting the worker and every helper. Returns { rejection, review }: rejection is null when acceptable.
import { tacticalContractReview, tacticalContractReviewDocuments, tacticalContractDocuments } from './tactical-contract-review.mjs';
import { invariantDecisionCoverage } from './invariant-decision-assignment.mjs';
import { resolveStageDocument } from './stage-documents.mjs';
import { designRuleRejection } from './design-rule-check.mjs';
import { designConsistencyMissing } from './design-consistency-sweep.mjs';

export const tacticalReviewRequired = (input) => input.skill === 'tactical-design' ? input.context?.tactical_design_review_required === true : input.skill === 'interface' && Boolean(input.context?.tactical_contract_review_required);

// phase 'early': an unfinished review behind a DEPENDENCY_INCOMPLETE gap, and unfinished decider shares (tactical-design).
// phase 'review': the completed submission's review result.
// phase 'consistency' (receive only, after 'review' passed): interface still lacks a consistency review of its current documents;
// `finish` would only notice it after the worker ended and restart the whole stage.
export async function tacticalSubmissionGate({ root, session, planSetId, executionId, input, raw, phase }) {
  if (!['interface', 'tactical-design'].includes(input.skill) || !planSetId) return { rejection: null, review: null };
  const stage = input.skill;
  if (phase === 'early') {
    if (raw.status === 'blocked' && raw.code === 'DEPENDENCY_INCOMPLETE' && tacticalReviewRequired(input)) {
      const review = await tacticalContractReview({ root, planSetId, executionId }).catch(() => null);
      if (review?.unfinished) return { review, rejection: { gate: stage === 'interface' ? 'tactical_contract_review' : 'tactical_design_review', stage, errors: [{ code: 'TACTICAL_CONTRACT_REVIEW_UNFINISHED', message: review.message, reason: review.reason }], instruction: `Do not return a gap from an unfinished review. ${review.message} Then act on the merged result of the finish gate: fix your own findings, or return blocked / DEPENDENCY_INCOMPLETE for verified findings an earlier owner owns.` } };
    }
    if (stage === 'tactical-design' && !(raw.status === 'blocked' && raw.code === 'ENVIRONMENT_UNAVAILABLE')) {
      const coverage = await invariantDecisionCoverage({ session, executionId }).catch(() => null);
      if (coverage?.started && coverage.missing.length) {
        const detail = coverage.missing.map((k) => `share ${k}${coverage.undecided[k]?.length ? ` (undecided: ${coverage.undecided[k].join(', ')})` : ''}`).join('; ');
        return { review: null, rejection: { gate: 'invariant_boundary_decision', stage, errors: [{ code: 'INVARIANT_DECISION_UNFINISHED', message: `Invariant boundary decider shares are unfinished: ${detail} of ${coverage.shard_count}.` }], instruction: `Start one fresh invariant_boundary_decider per unfinished share (shares ${coverage.missing.join(', ')}) in parallel; Harness hands each its share. A decider gap about its own unfinished reading is not a design gap. Fill the Aggregate and rule-owner tables from the complete decisions, then submit again.` } };
      }
    }
    return { rejection: null, review: null };
  }
  if (!(raw.status === 'completed' && raw.code === 'OK' && tacticalReviewRequired(input))) return { rejection: null, review: null };
  if (phase === 'consistency') {
    const missing = stage === 'interface' ? await designConsistencyMissing({ root, planSetId, executionId }) : null;
    if (!missing) return { rejection: null, review: null };
    const instruction = `${missing.running ? 'A design_consistency_reviewer is still running: wait until it ends, and start another one only if you changed a document after it started.' : 'Start 1 fresh design_consistency_reviewer on the current documents and wait until it ends.'} Do not edit a document while it runs. Fix what it reports in your own documents, then submit the same result again.`;
    return { review: null, rejection: { gate: 'design_consistency_check', stage, errors: [{ code: missing.reason, reason: missing.reason, message: missing.message }], instruction } };
  }
  if (stage === 'tactical-design') {
    const message = await designSignatureProblem({ root, planSetId, executionId });
    if (message) return { review: null, rejection: { gate: 'design_signature_check', stage, errors: [{ code: 'DESIGN_SIGNATURE_MISMATCH', reason: 'REVISE', message }], instruction: 'Fix every listed line in one batch, then run the reviewers and submit again.' } };
  }
  // Rule check and contract review are one round: both are reported together so that one fix covers them.
  const review = await tacticalContractReview({ root, planSetId, executionId });
  // Once the first round is complete its ledger holds the rule conflicts too.
  const rules = stage === 'tactical-design' && !review.ledger ? await designRuleRejection({ root, planSetId, executionId }) : null;
  if (review.ok) return rules ? { rejection: rules, review: null } : { rejection: null, review };
  if (stage === 'tactical-design') {
    const instruction = review.ledger ? 'Follow the gate message. Start only the reviewers it names; no design_consistency_reviewer and no full review runs again in this execution. After the one fix and recheck, return requirements findings as blocked / DEPENDENCY_INCOMPLETE with owner_stage requirements, all in one dependency_gap.' : review.reason === 'REVISE'
      ? `Fix the findings owned by tactical-design sections (requirements.md is not yours) in your draft, then finish again; a fresh tactical_contract_reviewer runs again on the changed draft. Messaging a reviewer that already finished does not clear its finding; if a shard has had only one full reviewer on this snapshot, one fresh tactical_contract_reviewer may give a second opinion for a finding you believe is wrong. If a finding is owned by requirements, do not edit: return blocked / DEPENDENCY_INCOMPLETE with owner_stage requirements and the dependency_gap. Findings: ${JSON.stringify(review.findings)}`
      : 'Run the fresh tactical_contract_reviewer (mode design) on the current tactical-design draft and source, with only workspace_root, plan_set_id and execution_id in its prompt. If you change the draft afterwards the review is STALE and must run again. harness-contract-review.mjs is not the tactical review path.';
    return { review, rejection: { gate: 'tactical_design_review', stage, errors: [...(rules?.errors || []), { code: 'TACTICAL_DESIGN_REVIEW_REQUIRED', message: review.message, reason: review.reason, findings: review.findings }], instruction: rules ? `${rules.instruction} ${instruction}` : instruction } };
  }
  const dataPath = tacticalContractDocuments(planSetId).find((path) => path.endsWith('/data.md'));
  const effectiveData = dataPath ? await resolveStageDocument(root, dataPath, executionId) : null;
  return { review, rejection: { gate: 'tactical_contract_review', stage, errors: [{ code: 'TACTICAL_CONTRACT_REVIEW_REQUIRED', message: review.message, reason: review.reason, findings: review.findings }], instruction: `Follow the gate message. When it asks for a reviewer, start a fresh tactical_contract_reviewer for the bundles it names${effectiveData ? ` (the effective data.md is at ${effectiveData})` : ''}. Correct this stage's findings with one interface_section_writer with section "fix"; return upstream or still-open findings as blocked / DEPENDENCY_INCOMPLETE with their owner stage, which needs no passed review.` } };
}

// What a Codex worker still present must do instead of returning REVIEW_REQUIRED to the runner (it can start helpers itself).
export const CODEX_REVIEW_INSTRUCTION = 'Do not return action_required / REVIEW_REQUIRED: you can start tactical_contract_reviewer helpers yourself. Finish the review in this execution: start the reviewers the assignment names (and any the gate names), fix your own findings, re-review the changed draft, then submit completed, or blocked with the owner of a verified finding.';

// Method disagreements inside tactical-design.md, found by code before any reviewer is used.
export async function designSignatureProblem({ root, planSetId, executionId }) {
  const documents = await tacticalContractReviewDocuments({ root, planSetId, executionId, mode: 'design' });
  const found = designSignatureMismatches(await readDocumentTexts(documents));
  return found.length ? signatureMessage(found) : null;
}
