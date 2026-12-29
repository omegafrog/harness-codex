// The exact reviewers a tactical-design or interface worker must start now, all in one parallel round: how many design_consistency_reviewers
// and how many tactical_contract_reviewers for which shards. One source for the Codex launch line, the Claude repair message and the denial texts.
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { sessionOutputPath } from './session-output.mjs';
import { carriedAssignment, completeShards, reviewShardCount, tacticalContractReviewDocuments, tacticalContractSnapshot, tacticalReviewAssignment } from './tactical-contract-review.mjs';
import { RERUN_FEEDBACK } from './answer-text.mjs';
import { designRuleStatus, ruleShards } from './design-rule-check.mjs';

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

export function reviewStartText({ ruleCheckPending, shardsToStart }) {
  const steps = [];
  if (ruleCheckPending > 0) steps.push(`exactly ${plural(ruleCheckPending, 'design_consistency_reviewer')}`);
  if (shardsToStart.length) steps.push(`exactly ${plural(shardsToStart.length, 'tactical_contract_reviewer')} (review shard${shardsToStart.length === 1 ? '' : 's'} ${shardsToStart.join(', ')}; Harness assigns each its shard)`);
  if (!steps.length) return 'No reviewer is needed; submit your complete result again.';
  const together = steps.length > 1 ? ' together as one review round' : ' in parallel';
  return `Start ${steps.join(' and ')}${together} and start no more. Wait until all of them stop, then fix everything they report in one batch.${shardsToStart.length ? ' Only if you edited after they stopped, start exactly 1 more tactical_contract_reviewer: it rechecks every changed line. Start none when a finding is owned by an earlier stage; submit instead.' : ''}`;
}

// What a tactical-design worker reads at launch when it continues from an already reviewed text; null when a full first round is due.
export async function designRecheckLine({ root, planSetId, executionId, feedback = null }) {
  const { ensureDesignLedger } = await import('./design-review-ledger.mjs');
  const ledger = await ensureDesignLedger({ root, planSetId, executionId }).catch(() => null);
  if (!ledger) return null;
  const open = ledger.findings.filter((f) => f.status === 'open');
  if (feedback === RERUN_FEEDBACK && !open.length) return 'Independent review: the current text is already reviewed and unchanged, so start no reviewer. Only if a self-check or a gate makes you edit, start exactly 1 tactical_contract_reviewer after all edits: Harness hands it the changed sentences';
  return `Independent review: the last reviewed text of this design is the baseline, so only what you change is reviewed. ${open.length ? `Open findings to close with your edits:\n${open.map((f) => `- ${f.id} (${f.owner_stage}): ${f.summary}`).join('\n')}\n` : ''}Make all edits first, in every place that states the changed contract or rule, and run the section self-checks. Then start exactly 1 tactical_contract_reviewer, or the number the context-boundary self-check prints when the change is large (all in parallel), and no design_consistency_reviewer: Harness hands each its changed sentences, the rules they state and the open findings. Do not edit while they run. Fix what it reports in one batch and start one more only if you edited`;
}

// The interface review runs per bundle: the open findings and changed sentences since the last reviewed text, or the whole text when there is none.
async function interfaceReview({ root, planSetId, executionId }) {
  const range = await import('./range-review.mjs');
  const book = await import('./review-ledger.mjs');
  const { reviewCriteriaDigest } = await import('./review-criteria-digest.mjs');
  const documents = await tacticalContractReviewDocuments({ root, planSetId, executionId, mode: 'interface' });
  const texts = await book.readDocumentTexts(documents);
  const log = await readFile(sessionOutputPath(root, `runtime/executions/${executionId}/subagents.jsonl`), 'utf8').catch((error) => { if (error.code === 'ENOENT') return ''; throw error; });
  const logged = log.split('\n').filter(Boolean).flatMap((line) => { try { return [JSON.parse(line)]; } catch { return []; } });
  const events = logged.filter((e) => e.event !== 'RangeCoverage'), coverage = logged.filter((e) => e.agent_type === 'range_review_coverage');
  const ledger = await book.ensureLedger({ root, planSetId, executionId, criteria: await reviewCriteriaDigest(root), events, coverage });
  if (ledger) {
    const { pending } = await book.settleLedger({ root, planSetId, executionId, ledger, texts, events, coverage, checkStop: range.checkRangeReview, maxBytes: range.BUNDLE_MAX_BYTES });
    return { ledger, pending };
  }
  const state = await range.rangeGateState({ root, planSetId, executionId, bundles: await range.buildBundles({ documents }), events, coverage });
  return { ledger: null, pending: [...new Set([...state.missing, ...state.gaps.map((g) => g.k), ...state.invalid.map((i) => i.k)])].sort((a, b) => a - b) };
}

// Work that a refused submission used to name one item at a time, told before the first submission.
async function interfaceFollowUp({ root, planSetId }) {
  const { documentedTestCommands, unknownTestCommands } = await import('./test-commands.mjs');
  const technology = await readFile(join(root, 'docs/implementation', planSetId, 'technology.md'), 'utf8').catch(() => '');
  const commands = unknownTestCommands(root, documentedTestCommands(technology));
  return `When every contract reviewer has ended without a blocking finding, start the 1 design_consistency_reviewer at once; do not submit first.${commands.length ? ` While reviewers run, run each of these test commands once (arguments that narrow it to one test may follow) and report it in result.test_runs: ${commands.map((command) => `\`${command}\``).join(', ')}.` : ''}`;
}

// A reviewed text and a small upstream change: one writer does it. An upstream change of unknown size is not small.
async function interfaceWriterLine({ root, planSetId, executionId, feedback }) {
  const { UPDATE_DELTA_MAX_BYTES, OLD_TECHNOLOGY, OLD_DATA } = await import('./interface-section-assignment.mjs');
  if (/Upstream document scope is incomplete/.test(String(feedback))) return '';
  const size = await stat(sessionOutputPath(root, `runtime/executions/${executionId}/upstream-delta.md`)).then((info) => info.size, () => 0);
  if (size > UPDATE_DELTA_MAX_BYTES) return '';
  const old = [];
  for (const [name, section, pattern] of [['technology', 'tactical-technology', OLD_TECHNOLOGY], ['data', 'tactical-data', OLD_DATA]]) {
    if (pattern.test(await readFile(join(root, 'docs/implementation', planSetId, `${name}.md`), 'utf8').catch(() => ''))) old.push(`${name}.md still has its old form: first start 1 interface_section_writer with section "${section}" (task name "${name}") to convert it and wait for it. `);
  }
  return `Writers: the documents are already written and reviewed and the upstream change is small. ${old.length ? `${old.join('')}Then start` : 'So start'} exactly 1 interface_section_writer with section "update" for all documents, not one per section.\n`;
}

const REST = 'If the gate then lists review bundles without a reviewer, start one per listed bundle.';
// What an interface worker reads at launch. Its edits come after this line, so it never states a count they would change.
export async function interfaceReviewLine({ root, planSetId, executionId, feedback = null }) {
  const { ledger, pending } = await interfaceReview({ root, planSetId, executionId });
  const followUp = await interfaceFollowUp({ root, planSetId });
  // A plain rerun: Harness adds a change note to the feedback when an upstream document changed, so this exact text means nothing did.
  if (feedback === RERUN_FEEDBACK && !ledger?.findings.some((f) => f.status === 'open')) {
    const reviewers = !ledger ? `start ${plural(Math.max(1, pending.length), 'tactical_contract_reviewer')} in parallel (Harness assigns each its bundle)` : pending.length ? 'start exactly 1 tactical_contract_reviewer' : 'start no tactical_contract_reviewer';
    return `This is a rerun without any requested change: start no interface_section_writer and edit no document. Run \`node .harness/scripts/harness-design-freeze-check.mjs --workspace-root ${root} --execution-id ${executionId}\`, then ${reviewers}. ${followUp} Start a fix writer only for what a gate names`;
  }
  if (!ledger) return `Independent review: after all edits, start ${plural(Math.max(1, pending.length), 'tactical_contract_reviewer')} in parallel; Harness assigns each its bundle. Wait until all of them stop. ${REST} ${followUp}`;
  const open = ledger.findings.filter((f) => f.status === 'open');
  return `${await interfaceWriterLine({ root, planSetId, executionId, feedback })}Independent review: only what changed since the last reviewed text is reviewed. ${open.length ? `Open findings:\n${open.map((f) => `- ${f.id} (${f.owner_stage}): ${f.summary}`).join('\n')}\n` : ''}After all edits, start exactly 1 tactical_contract_reviewer: Harness hands it the changed sentences and the open findings. ${REST} ${followUp}`;
}

export async function reviewStartPlan({ root, planSetId, executionId, mode }) {
  if (mode === 'interface') {
    try {
      const { pending } = await interfaceReview({ root, planSetId, executionId });
      return { ruleCheckPending: 0, shardsToStart: pending, text: reviewStartText({ ruleCheckPending: 0, shardsToStart: pending }) };
    } catch { return { ruleCheckPending: 0, shardsToStart: null, text: `Start one tactical_contract_reviewer; Harness assigns its bundle. ${REST}` }; }
  }
  let ruleCheckPending = 0;
  if (mode === 'design') {
    const { ensureDesignLedger, settleDesignLedger } = await import('./design-review-ledger.mjs');
    const ledger = await ensureDesignLedger({ root, planSetId, executionId }).catch(() => null);
    if (ledger) {
      const { pending, ruleReviewers } = await settleDesignLedger({ root, planSetId, executionId, ledger });
      return { ruleCheckPending: ruleReviewers, shardsToStart: pending, text: reviewStartText({ ruleCheckPending: ruleReviewers, shardsToStart: pending }) };
    }
    try {
      const { pending } = await designRuleStatus({ root, planSetId, executionId });
      if (pending.length) ruleCheckPending = Math.max(1, ruleShards(pending).length);
    } catch { /* an unreadable rule status leaves the contract-review plan alone */ }
  }
  let shardsToStart = [];
  let unknown = false;
  try {
    const full = await tacticalReviewAssignment({ root, planSetId, executionId, mode, withFacts: false });
    const snapshot = await tacticalContractSnapshot({ root, planSetId, executionId, mode });
    const { plan, assignment } = await carriedAssignment({ root, planSetId, executionId, mode, assignment: full, snapshot });
    const n = plan.carried_all ? 0 : reviewShardCount(assignment.required_ids);
    const done = await completeShards({ root, executionId, snapshot });
    shardsToStart = Array.from({ length: n }, (_, i) => i + 1).filter((k) => !done.has(k));
  } catch { unknown = true; }
  // An unreadable plan never says "no reviewer is needed": the worker starts one and Harness assigns or denies it with the exact rest.
  if (unknown) return { ruleCheckPending, shardsToStart: null, text: `Start ${ruleCheckPending > 0 ? `exactly ${plural(ruleCheckPending, 'design_consistency_reviewer')} and ` : ''}one tactical_contract_reviewer in parallel; Harness assigns its shard or tells you exactly what remains.` };
  return { ruleCheckPending, shardsToStart, text: reviewStartText({ ruleCheckPending, shardsToStart }) };
}
