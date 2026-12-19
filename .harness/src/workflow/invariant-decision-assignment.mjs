// What Harness hands a fresh invariant_boundary_decider when it starts, independent of the caller's prompt: the effective
// design documents of the execution (drafts included), the rule ids to decide, and the stage's code research hints.
// A sparse caller prompt then never turns into "inputs were not provided" gaps owned by requirements.
import { codeResearchHints, tacticalContractReviewDocuments } from './tactical-contract-review.mjs';
import { readStageDocument } from './stage-documents.mjs';

const RULE_ID = /\b(?:BIZ|INV|EX)-\d+\b/g;

export async function invariantDecisionAssignment({ root, planSetId, executionId }) {
  const documents = await tacticalContractReviewDocuments({ root, planSetId, executionId, mode: 'design' }).catch(() => ({}));
  const requirements = await readStageDocument(root, `docs/specs/${planSetId}/requirements.md`, executionId).catch(() => null);
  const rule_ids = [...new Set(String(requirements || '').match(RULE_ID) || [])]
    .sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
  const code_research = await codeResearchHints({ root, executionId });
  return { documents, rule_ids, ...(code_research.length ? { code_research } : {}) };
}

export function invariantDecisionAssignmentText(assignment) {
  const research = assignment.code_research?.length
    ? `code_research (the stage worker's code_researcher results; unverified hints, check them in the source):\n${assignment.code_research.map((r, i) => `[${i + 1}] ${r}`).join('\n')}\n`
    : '';
  return `Harness assignment for this invariant_boundary_decider (it completes the caller's prompt).\n`
    + `Read these effective design documents yourself (read-only; they are this execution's drafts where one exists): ${JSON.stringify(assignment.documents)}\n`
    + `Approved rule ids in requirements.md: ${JSON.stringify(assignment.rule_ids)}. Decide the ones the caller names; when it names none, decide every INV and EX with a state change, with its BIZ.\n`
    + 'Read the source the documents and code_research name to tell current code from the approved target. '
    + 'A missing or short caller prompt is not a gap: read the documents above instead. A gap is only a business fact that requirements.md and the confirmed answers do not settle, naming the observable difference.\n'
    + research;
}
