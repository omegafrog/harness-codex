// tactical-design reviews once in full (rule check and per-id contract review side by side) and from then on works on the
// findings ledger of review-ledger.mjs: one fix, one recheck of the changed sentences, no further round. A later execution takes over the
// ledger of the last reviewed text, so its first review already is such a recheck; only a design that changed widely is read in full again.
import { readFile, readdir, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { designRuleStatus, judgedRulesSince, ruleShards } from './design-rule-check.mjs';
import { addFindings, changesOf, designLedgerPath, readDocumentTexts, newLedger, settleLedger, writeLedger } from './review-ledger.mjs';
import { reviewCriteriaDigest } from './review-criteria-digest.mjs';
import { sessionOutputPath } from './session-output.mjs';

// Above this much changed text a recheck saves little and the per-id procedures of the first review are worth their cost.
export const CARRY_MAX_CHANGE_BYTES = 60 * 1024;

const readJson = async (path) => { try { return JSON.parse(await readFile(path, 'utf8')); } catch { return null; } };
const designDocuments = async (args) => readDocumentTexts(await (await import('./tactical-contract-review.mjs')).tacticalContractReviewDocuments({ ...args, mode: 'design' }));

// A rule conflict becomes an open finding like any other; the reviewer that rechecks it gets the quotes and the requirement.
const conflictFinding = ({ rule, conflicts }, designPath) => ({
  category: 'blocking', owner_stage: 'tactical-design', summary: `[RULE ${rule.id}] The design states this rule differently from requirements.md or from another place in the design.`,
  evidence: rule.statements.map((item) => `${designPath}:${item.line}`).join('; '),
  rationale: `Requirement: ${rule.requirement} | Conflict: ${(conflicts || []).flatMap((item) => item.statements || []).map((s) => `${s.ref}: "${s.quote}"`).join(' <> ')}`,
});

const changeBytes = (baseline, texts) => { const { added, removed } = changesOf(baseline, texts); return [...added, ...removed].reduce((n, s) => n + Buffer.byteLength(s.text), 0); };

// The gap that reopened this execution, as an open finding, so that the recheck also answers whether it is closed.
async function reopenFinding({ root, executionId, design }) {
  const { findExecutionInput } = await import('./execution-input.mjs');
  const { input } = await findExecutionInput(root, executionId);
  const ref = input.context?.reopen?.owner_stage === 'tactical-design' && (input.input_refs || []).findLast((item) => item.kind === 'dependency_gap_result');
  const gap = ref && (await readJson(sessionOutputPath(root, ref.path, { create: false })))?.dependency_gap;
  return typeof gap === 'string' && gap.trim() ? [{ category: 'blocking', owner_stage: 'tactical-design', summary: `[REOPEN] ${gap.trim()}`, evidence: design, rationale: 'A later stage was blocked by this gap.' }] : [];
}

// The ledger of the last reviewed text of this plan set, taken over by a new execution; null when there is none that still holds.
async function carriedLedger({ root, planSetId, executionId, texts }) {
  const design = `docs/specs/${planSetId}/tactical-design.md`;
  const base = sessionOutputPath(root, 'runtime/executions', { create: false });
  const names = (await readdir(base).catch(() => [])).filter((name) => name !== executionId);
  const found = (await Promise.all(names.map(async (name) => { const path = join(base, name, 'design-ledger.json'); return stat(path).then((s) => ({ path, at: s.mtimeMs }), () => null); }))).filter(Boolean).sort((a, b) => b.at - a.at);
  let prior = null;
  for (const { path } of found) { const ledger = await readJson(path); if (ledger?.version === 1 && ledger.baseline?.[design]) { prior = ledger; break; } }
  if (!prior || changeBytes(prior.baseline, texts) > CARRY_MAX_CHANGE_BYTES) return null;
  const criteria = await reviewCriteriaDigest(root);
  if (prior.criteria_digest ? prior.criteria_digest !== criteria : !(await sameCriteriaAsBefore({ root, planSetId, executionId }))) return null;
  const ledger = { ...prior, criteria_digest: criteria, execution_id: executionId, carried_round: prior.round, opened_at: new Date().toISOString() };
  delete ledger.stop;
  // This execution has not corrected these findings yet: its first recheck may still be followed by one more correction.
  for (const f of ledger.findings) if (f.status === 'open') f.rechecks = -1;
  const known = ledger.findings.length;
  addFindings(ledger, await reopenFinding({ root, executionId, design }).catch(() => []), texts, executionId);
  for (const f of ledger.findings.slice(known)) f.rechecks = -1;
  return ledger;
}
// Whether an execution's design review was judged by other criteria than the installed ones; false when it has no recorded criteria.
export async function reviewedUnderOtherCriteria({ root, executionId }) {
  const ledger = await readJson(designLedgerPath(root, executionId));
  return Boolean(ledger?.criteria_digest) && ledger.criteria_digest !== await reviewCriteriaDigest(root);
}
// A ledger without a criteria digest: per-id results carry over only under unchanged criteria, so one that does proves them unchanged.
async function sameCriteriaAsBefore(args) {
  const { carryPlan, tacticalContractSnapshot, tacticalReviewAssignment } = await import('./tactical-contract-review.mjs');
  const plan = await carryPlan({ ...args, mode: 'design', assignment: await tacticalReviewAssignment({ ...args, mode: 'design', withFacts: false }), snapshot: await tacticalContractSnapshot({ ...args, mode: 'design' }) });
  return plan.carried_ids.length > 0;
}

// The ledger of this execution. It is created as soon as the contract review covers the current text (called when a reviewer stops,
// before one starts and by the gate), so a fix never costs a second full round. The draft may touch more rules than the worker was told
// to start rule reviewers for: `rules_open` keeps the unjudged ones, and each of them is judged once more, never the whole set again.
export async function ensureDesignLedger({ root, planSetId, executionId }) {
  const known = await readJson(designLedgerPath(root, executionId));
  const path = designLedgerPath(root, executionId);
  if (known?.version === 1) {
    if (known.carried_round !== known.round || changeBytes(known.baseline, await designDocuments({ root, planSetId, executionId })) <= CARRY_MAX_CHANGE_BYTES) return known;
    await rm(path, { force: true });
  }
  if (!(await startedReview({ root, executionId }))) {
    const carried = await carriedLedger({ root, planSetId, executionId, texts: await designDocuments({ root, planSetId, executionId }) });
    if (carried) {
      try { await writeLedger(root, planSetId, carried, { flag: 'wx' }); } catch (error) { if (error.code !== 'EEXIST') throw error; return readJson(path); }
      return carried;
    }
  }
  const rules = await designRuleStatus({ root, planSetId, executionId });
  const { tacticalContractReview } = await import('./tactical-contract-review.mjs');
  const review = await tacticalContractReview({ root, planSetId, executionId, firstRound: true });
  if (!review.ok && review.reason !== 'REVISE') return null;
  const findings = [...(review.ok ? [] : review.findings).map((f) => ({ ...f, category: 'blocking', summary: f.summary || f.dependency_gap, evidence: f.evidence || f.summary || f.dependency_gap })), ...[...rules.conflicts, ...rules.repeated].map((item) => conflictFinding(item, rules.paths.design))];
  const ledger = { ...newLedger({ criteria: await reviewCriteriaDigest(root), texts: await designDocuments({ root, planSetId, executionId }), findings, executionId }), mode: 'design', execution_id: executionId, rules_open: rules.pending.map((rule) => rule.id), opened_at: new Date().toISOString(), notes: review.ok ? review.findings : [] };
  // Of two reviewers that stop together, the first one's ledger stands.
  try { await writeLedger(root, planSetId, ledger, { flag: 'wx' }); } catch (error) { if (error.code !== 'EEXIST') throw error; return readJson(designLedgerPath(root, executionId)); }
  return ledger;
}

// Whether this execution already began a full first round; it then ends that round instead of taking over an older ledger.
async function startedReview({ root, executionId }) {
  const log = await readFile(sessionOutputPath(root, `runtime/executions/${executionId}/subagents.jsonl`, { create: false }), 'utf8').catch(() => '');
  return log.split('\n').filter(Boolean).some((line) => { try { const e = JSON.parse(line); return e.event === 'SubagentStart' && e.denied !== true && (e.required_ids?.length > 0 || e.rule_ids?.length > 0); } catch { return false; } });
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
