// tactical-design reviews once in full (rule check and per-id contract review side by side) and from then on works on the
// findings ledger of review-ledger.mjs: one fix, one recheck of the changed sentences, no further round. The ledger belongs to one
// execution; a new execution starts again from the per-rule and per-id results that still fit its text.
import { readFile } from 'node:fs/promises';
import { designRuleStatus, judgedRulesSince, ruleShards } from './design-rule-check.mjs';
import { addFindings, designLedgerPath, readDocumentTexts, newLedger, settleLedger, writeLedger } from './review-ledger.mjs';
import { sessionOutputPath } from './session-output.mjs';

const readJson = async (path) => { try { return JSON.parse(await readFile(path, 'utf8')); } catch { return null; } };
const designDocuments = async (args) => readDocumentTexts(await (await import('./tactical-contract-review.mjs')).tacticalContractReviewDocuments({ ...args, mode: 'design' }));

// A rule conflict becomes an open finding like any other; the reviewer that rechecks it gets the quotes and the requirement.
const conflictFinding = ({ rule, conflicts }, designPath) => ({
  category: 'blocking', owner_stage: 'tactical-design', summary: `[RULE ${rule.id}] The design states this rule differently from requirements.md or from another place in the design.`,
  evidence: rule.statements.map((item) => `${designPath}:${item.line}`).join('; '),
  rationale: `Requirement: ${rule.requirement} | Conflict: ${(conflicts || []).flatMap((item) => item.statements || []).map((s) => `${s.ref}: "${s.quote}"`).join(' <> ')}`,
});

// The ledger of this execution. It is created as soon as the contract review covers the current text (called when a reviewer stops,
// before one starts and by the gate), so a fix never costs a second full round. The draft may touch more rules than the worker was told
// to start rule reviewers for: `rules_open` keeps the unjudged ones, and each of them is judged once more, never the whole set again.
export async function ensureDesignLedger({ root, planSetId, executionId }) {
  const known = await readJson(designLedgerPath(root, executionId));
  if (known?.version === 1) return known;
  const rules = await designRuleStatus({ root, planSetId, executionId });
  const { tacticalContractReview } = await import('./tactical-contract-review.mjs');
  const review = await tacticalContractReview({ root, planSetId, executionId, firstRound: true });
  if (!review.ok && review.reason !== 'REVISE') return null;
  const findings = [...(review.ok ? [] : review.findings).map((f) => ({ ...f, category: 'blocking', summary: f.summary || f.dependency_gap, evidence: f.evidence || f.summary || f.dependency_gap })), ...[...rules.conflicts, ...rules.repeated].map((item) => conflictFinding(item, rules.paths.design))];
  const ledger = { ...newLedger({ criteria: null, texts: await designDocuments({ root, planSetId, executionId }), findings, executionId }), mode: 'design', execution_id: executionId, rules_open: rules.pending.map((rule) => rule.id), opened_at: new Date().toISOString(), notes: review.ok ? review.findings : [] };
  // Of two reviewers that stop together, the first one's ledger stands.
  try { await writeLedger(root, planSetId, ledger, { flag: 'wx' }); } catch (error) { if (error.code !== 'EEXIST') throw error; return readJson(designLedgerPath(root, executionId)); }
  return ledger;
}

// Takes the judgements of the rules left open into the ledger and returns the rules still unjudged.
async function settleOpenRules({ root, planSetId, executionId, ledger, texts }) {
  if (!ledger.rules_open?.length) return [];
  const status = await designRuleStatus({ root, planSetId, executionId });
  const judged = await judgedRulesSince({ root, planSetId, executionId, ids: ledger.rules_open, since: ledger.opened_at });
  const conflicts = Object.values(judged).filter((result) => result.verdict === 'conflict').flatMap((result) => status.rules.filter((rule) => rule.id === result.id).map((rule) => ({ rule, ...result })));
  const left = ledger.rules_open.filter((id) => !judged[id] && status.pending.some((rule) => rule.id === id));
  if (left.length !== ledger.rules_open.length) {
    addFindings(ledger, conflicts.map((item) => conflictFinding(item, status.paths.design)), texts, executionId);
    ledger.rules_open = left;
    await writeLedger(root, planSetId, ledger);
  }
  return status.pending.filter((rule) => left.includes(rule.id));
}

// What is still to do on an existing ledger: { state, bundles, pending, gaps, invalid, openRules, ruleReviewers }.
export async function settleDesignLedger({ root, planSetId, executionId, ledger }) {
  const range = await import('./range-review.mjs');
  const { liveReviewerEvents } = await import('./tactical-contract-review.mjs');
  const log = await readFile(sessionOutputPath(root, `runtime/executions/${executionId}/subagents.jsonl`, { create: false }), 'utf8').catch(() => '');
  const all = log.split('\n').filter(Boolean).flatMap((line) => { try { return [JSON.parse(line)]; } catch { return []; } });
  const texts = await designDocuments({ root, planSetId, executionId });
  const openRules = await settleOpenRules({ root, planSetId, executionId, ledger, texts });
  const settled = await settleLedger({ root, planSetId, executionId, ledger, texts, events: liveReviewerEvents(all.filter((e) => e.agent_type === 'tactical_contract_reviewer')),
    coverage: all.filter((e) => e.agent_type === 'range_review_coverage'), checkStop: range.checkRangeReview, maxBytes: range.BUNDLE_MAX_BYTES });
  return { ...settled, openRules: openRules.map((rule) => rule.id), ruleReviewers: openRules.length ? ruleShards(openRules).length : 0 };
}
