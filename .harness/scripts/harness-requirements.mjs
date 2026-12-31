#!/usr/bin/env node
// ADR-016 D5: regenerates the BIZ part of docs/specs/<plan-set-id>/requirements.md from requirements.json.
// Usage: node .harness/scripts/harness-requirements.mjs render --plan-set-id <id> [--root <dir>]
//        node .harness/scripts/harness-requirements.mjs gap-rows --draft <requirements.md> --out <json path> [--execution-id <id> --root <dir>]
//        node .harness/scripts/harness-requirements.mjs draft --execution-id <id> [--root <dir>]
//        node .harness/scripts/harness-requirements.mjs show --execution-id <id> --ids INV-01,BIZ-02 [--root <dir>]
//        node .harness/scripts/harness-requirements.mjs revise --execution-id <id> --input <edits.json> [--root <dir>]
//        node .harness/scripts/harness-requirements.mjs verify --execution-id <id> [--no-domain-change] [--final] [--root <dir>]
// draft creates the execution's requirements draft from the previous draft or the canonical files (never overwrites).
// verify renders that draft, writes the gap review rows and runs the requirements-fix and bounded-context checks in one call.
// show prints the activities of some rules with their review rows. revise makes the draft, puts exact replacements into it and runs
// verify --final --no-domain-change: a small change in one call.
// --final also runs the requirements gates that receive/finish run (without keeping their records) and says whether they pass.
import { isReaderLayout, layoutProblems, withoutRuleLinks } from '../src/workflow/requirements-layout.mjs';
import { migrateRequirementsJson, renderRequirementsMarkdown, requirementsJsonPath } from '../src/workflow/requirements-json.mjs';

import { copyFileSync, existsSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { committedRequirements, joinRequirements, REQUIREMENTS_REVIEW_DOCUMENT, requirementsReviewPath } from '../src/workflow/requirements-review.mjs';
import { copiedRules, formerDecisions, formerDecisionsPath, formerRequest, formProblems, isFormerLayout, longLines, misshapen, overlaps, rewriteMapPath, wordy } from '../src/workflow/requirements-rewrite.mjs';
import { applyEdits, recordUserEdits } from '../src/workflow/requirements-edits.mjs';
import { answeredQuestions, reviewSlice, shownEntries } from '../src/workflow/requirements-brief.mjs';
import { requirementsSkeleton } from '../src/workflow/strategic-map.mjs';
import * as documentGate from '../src/workflow/requirements-document-gate.mjs';
import { evaluateStakeholderAnalysisGate } from '../src/workflow/stakeholder-analysis-gate.mjs';
import { FORMAT_NOTES_FILE } from '../src/workflow/format-notes.mjs';
import { sessionOutputPath, stageExecutionPaths } from '../src/workflow/session-output.mjs';
import { nativeReceiveCommand } from '../src/workflow/stage-cli.mjs';
import { readSkillSessionJson } from '../src/workflow/stage-runtime.mjs';
import { findExecutionInput } from '../src/workflow/execution-input.mjs';
import { documentDraftRoot } from '../src/workflow/stage-documents.mjs';
import { cliContext } from '../src/workflow/cli-context.mjs';
import { sectionErrors } from './harness-check.mjs';

const { gapReviewScope, gapReviewDefaults, gapReviewRows, gapReviewCovered, requirementsRewrite, decidedByUser, formerReference, uncheckedAnswers, standingRules, rowsToRepair } = documentGate;

const [command, ...rest] = process.argv.slice(2);
const option = (name) => { const index = rest.indexOf(`--${name}`); return index >= 0 ? rest[index + 1] : undefined; };
const planSetId = option('plan-set-id');

// The report travels through every later call of the worker, so a long list gives way to its first entries and the number.
const FORM_SHOWN = 15;
// A few changed rules are reviewed from a file that holds them and what is tied to them; the request names no other document.
function writeSlice({ root, draft, review, out, text, biz, ids, answers }) {
  const analysis = join(root, 'docs/specs', basename(dirname(resolve(draft))), 'stakeholder-analysis.md');
  const slice = reviewSlice({ text, review: existsSync(review) ? readFileSync(review, 'utf8') : null, analysis: existsSync(analysis) ? readFileSync(analysis, 'utf8') : null, biz, ids, answered: answeredQuestions(root, answers) });
  if (!slice) return null;
  const path = join(dirname(out), 'gap-review-slice.md');
  writeFileSync(path, slice);
  return path;
}

async function writeGapRows({ draft, out, executionId, root }) {
  const review = join(dirname(draft), REQUIREMENTS_REVIEW_DOCUMENT);
  const text = joinRequirements(readFileSync(draft, 'utf8'), existsSync(review) ? readFileSync(review, 'utf8') : null);
  const all = gapReviewRows(text);
  // With an execution id only the BIZ without a reusable earlier review (unchanged content fingerprint) are listed.
  const open = executionId ? await gapReviewScope({ root, executionId, requirements: text }) : null, changed = open?.biz;
  // Nothing left to review is an empty list, not "all", but only when finish does not still ask this chain for a review.
  const scoped = Boolean(changed && all.length && (changed.length < new Set(all.map((row) => row.biz)).size || open.rows.length < all.length)
    && (changed.length || await gapReviewCovered({ root, executionId, requirements: text })));
  const rows = scoped ? open.rows : all;
  // The rules the agent decided alone that no review has classified in their present text.
  const defaults = open && (scoped || changed.length) ? open.defaults : gapReviewDefaults(text);
  // A document rewritten from the former layout: every former rule beside the entries that carry it, for the reviewer to compare.
  const former = executionId && root ? requirementsRewrite({ root, executionId, planSetId: basename(dirname(resolve(draft))), requirements: text }) : null;
  const touched = scoped ? new Set([...(open.changed_ids ?? []), ...changed]) : null;
  const rewritten = (former?.rows ?? []).filter(({ now }) => !touched || now.some((id) => touched.has(id)));
  const answers = executionId && root ? await uncheckedAnswers({ root, executionId }) : [];
  const slice = scoped && changed.length ? writeSlice({ root, draft, review, out, text: readFileSync(draft, 'utf8'), biz: changed, ids: open.changed_ids, answers }) : null;
  // A reviewer given only rows_path still learns which two files hold the document.
  // What the last completed run already held is no addition of this one.
  const standing = root ? standingRules({ root, planSetId: basename(dirname(resolve(draft))), requirements: text }) : null;
  const paths = { requirements_draft_path: resolve(draft), ...(existsSync(review) ? { requirements_review_path: resolve(review) } : {}) };
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, `${JSON.stringify({ scope: scoped ? 'changed' : 'all', ...(slice ? { slice_path: slice } : paths), ...(scoped ? { changed_biz: changed, ...(open.changed_ids ? { changed_ids: open.changed_ids } : {}) } : {}), rows, ...(defaults.length ? { defaults } : {}), ...(rewritten.length ? { rewritten } : {}), ...(!former && standing?.ids.length ? { standing: standing.ids, ...(standing.reworded.length ? { rewritten: standing.reworded.filter(({ id }) => !touched || touched.has(id)) } : {}) } : {}) }, null, 2)}\n`);
  const form = [...formProblems(text), ...longLines(text)], repair = rowsToRepair(text), due = !(scoped && !changed.length), waits = due && Boolean(form.length || repair.length);
  return { scope: scoped ? 'changed' : 'all', count: rows.length, out, ...paths, reviewer_needed: due && !waits, ...(waits ? { reviewer_waits_for: [...(repair.length ? repair : []), ...(form.length ? ['the entries named in form'] : [])] } : {}), ...(slice && !waits ? { reviewer_prompt: ['mode: review', `workspace_root: ${root}`, `rows_path: ${out}`, `slice_path: ${slice}`, ...(answers.length ? ['check_answers: true'] : [])].join('\n') } : {}), ...(former ? { rewrite: { map: rewriteMapPath(root, executionId), lost: former.lost, figures_missing: former.figures, left_out: former.left_out } } : {}), overlaps: overlaps(text), form, wordy: wordy(text) };
}

function createDraft(root, input, executionId) {
  const planSetId = input.context?.plan_set_id ?? cliContext(root).plan_set_id;
  if (!planSetId) throw new Error(`Execution ${executionId} has no plan set id`);
  const draftRoot = input.context?.document_draft_root ?? documentDraftRoot(root, executionId);
  const markdown = `docs/specs/${planSetId}/requirements.md`, json = requirementsJsonPath(planSetId);
  const read = (base, path) => (base && existsSync(join(base, path)) ? readFileSync(join(base, path), 'utf8') : null);
  const created = [];
  // The document to replace is the committed one: a run that waits leaves its draft in the workspace. While that one is of the former
  // layout, every run gets what the user decided, and a prior draft that is empty or holds the former sentences is not continued.
  const former = formerReference(root, planSetId) ?? (committedRequirements(root, planSetId) === null && isFormerLayout(read(root, markdown)) ? read(root, markdown) : null);
  // A run that asked a question left its draft in the workspace, and its answer starts a run that names no prior draft.
  const prior = input.context?.previous_document_draft_root ?? (former !== null ? root : null), priorText = read(prior, markdown);
  const continued = former === null || isReaderLayout(priorText ?? '') && !copiedRules(former, priorText).length && !misshapen(priorText);
  // A resumed execution continues from the prior draft, never from the older canonical file.
  const sources = [continued ? prior : null, former === null ? root : null].filter(Boolean);
  if (former !== null) writeFileSync(formerDecisionsPath(root, executionId), formerDecisions(former, decidedByUser(former)));
  if (former !== null && continued) {
    const answered = dirname(input.context?.previous_result_ref ?? '');
    const map = prior === root ? join(root, '.io', answered, 'rewrite-map.json') : join(prior, '../../rewrite-map.json');
    if (existsSync(map) && !existsSync(rewriteMapPath(root, executionId))) copyFileSync(map, rewriteMapPath(root, executionId));
  }
  for (const path of [markdown, json, requirementsReviewPath(planSetId)]) {
    const target = join(draftRoot, path);
    const source = sources.map((base) => join(base, path)).find((file) => existsSync(file));
    if (existsSync(target) || !source) continue;
    mkdirSync(dirname(target), { recursive: true });
    // The worker edits bare ids; the runner links them again when the document is final.
    if (path === markdown) writeFileSync(target, withoutRuleLinks(readFileSync(source, 'utf8')));
    else copyFileSync(source, target);
    created.push(path);
  }
  // A new feature has no document yet: the header and the user's request are written here, the rest is the worker's.
  if (!existsSync(join(draftRoot, markdown))) {
    const target = join(draftRoot, markdown);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, requirementsSkeleton(planSetId, (former !== null && formerRequest(former)) || input.scope));
    created.push(markdown);
  }
  if (migrateRequirementsJson(draftRoot, planSetId)) created.push(json);
  return { planSetId, root: draftRoot, created, paths: { ...(former !== null ? { start: continued ? 'continued' : 'new', former_decisions: formerDecisionsPath(root, executionId), rewrite_map: rewriteMapPath(root, executionId) } : {}), requirements_md: join(draftRoot, markdown), requirements_json: existsSync(join(draftRoot, json)) ? join(draftRoot, json) : null } };
}

// The gates record accepted gap reviews and format notes; a check before submission must leave both as they were.
async function withoutGateRecords(root, executionId, run) {
  const files = [
    sessionOutputPath(root, `runtime/executions/${executionId}/gap-review-accepted.json`, { create: false }),
    sessionOutputPath(root, `runtime/executions/${executionId}/gap-review-carried.json`, { create: false }),
    join(stageExecutionPaths(root, executionId, { create: false }).directory, FORMAT_NOTES_FILE),
  ].map((path) => ({ path, before: existsSync(path) ? readFileSync(path) : null }));
  try { return await run(); } finally {
    for (const { path, before } of files) {
      if (before !== null) writeFileSync(path, before);
      else rmSync(path, { force: true });
    }
  }
}

async function receiveCommand(root, input, executionId) {
  try {
    const session_directory = input.context?.control_session_directory || input.session_directory;
    const document = await readSkillSessionJson({ root, session_directory, path: input.context?.workflow_ref ? 'runtime/orchestrator/workflow.json' : 'runtime/orchestrator/state.json' });
    const stage = (document.state || document).stages?.[input.context?.stage_id || input.skill];
    return stage?.execution_id === executionId && stage.native_agent_id ? nativeReceiveCommand(executionId, stage.native_agent_id) : null;
  } catch { return null; }
}

async function submissionReport({ root, input, executionId, draft }) {
  const { planSetId } = draft;
  const review = join(draft.root, requirementsReviewPath(planSetId));
  const requirements = joinRequirements(readFileSync(draft.paths.requirements_md, 'utf8'), existsSync(review) ? readFileSync(review, 'utf8') : null);
  const gateInput = { ...input, context: { ...input.context, plan_set_id: planSetId } };
  const args = { root, input: gateInput, envelope: { status: 'completed', code: 'OK' }, draftExecutionId: executionId };
  return withoutGateRecords(root, executionId, async () => {
    const { errors: evidence, accepted, carried } = await documentGate.gapReviewEvidenceDetail({ root, executionId, requirements, planSetId, draftExecutionId: executionId });
    const carry = carried ?? await documentGate.carriedGapReview?.({ root, executionId, requirements }) ?? null;
    const errors = [];
    for (const evaluate of [evaluateStakeholderAnalysisGate, documentGate.evaluateRequirementsDocumentGate]) {
      const verdict = await evaluate(args);
      if (verdict && !verdict.ok) errors.push(...verdict.errors);
    }
    const owed = errors.some(({ code }) => code === 'GAP_REVIEW_INCOMPLETE');
    const status = carry ? 'carried'
      // No errors and no accepted record: no hook log to judge (the gate is lenient there), so no review is confirmed.
      : !evidence.length ? (accepted ? 'accepted' : 'missing')
      : evidence.some((item) => item.review === 'missing') ? 'missing'
      : 'findings_open';
    // Evidence the gate did not ask for (unchanged document, or other errors come first) is still reported as the review status.
    return { gap_review: { status, carry, required_by_gate: owed, open: evidence.map(({ message }) => message) }, errors };
  });
}

async function verify({ root, input, executionId, draft, noDomainChange, final }) {
  const { planSetId } = draft;
  const checks = {};
  let renderedChanged = false;
  if (draft.paths.requirements_json) {
    const rendered = renderRequirementsMarkdown(draft.root, planSetId, { links: false });
    renderedChanged = rendered.changed;
    if (rendered.errors.length) checks.render = rendered.errors;
  }
  const gapRows = await writeGapRows({ draft: draft.paths.requirements_md, out: join(root, '.io/runtime/executions', executionId, 'gap-review-rows.json'), executionId, root });
  for (const section of ['requirements-fix', 'bounded-context']) {
    checks[section] = await sectionErrors({ root, section, planSetId, request: input.scope ?? null, draftRoot: draft.root });
  }
  // The empty proposal is the documented answer for "no common definition changes"; only the worker can say so.
  const proposal = join(root, '.io/runtime/executions', executionId, 'domain-sync-proposal.json');
  if (noDomainChange && !existsSync(proposal)) writeFileSync(proposal, '{"schema_version":1,"links":{},"changes":[]}\n');
  const present = existsSync(proposal);
  const failed = Object.keys(checks).filter((key) => checks[key].length);
  const next = [
    failed.length ? `Fix the errors of ${failed.join(', ')} in requirements.md of the draft (an older document without rule headings: its BIZ fields in requirements.json) and run verify again. bounded-context errors are expected until that section is written.`
      : gapRows.reviewer_waits_for ? 'Repair what gap_rows.reviewer_waits_for names and run verify again; only then start the reviewer, so that it reads the final text once.'
      : gapRows.reviewer_needed ? 'Checks pass. Run the gap review with rows_path = gap_rows.out unless a review already covers these rows.' : 'Checks pass. No gap review reviewer is needed: earlier reviews cover every BIZ (a verify-mode run after user answers is still owed).',
    ...(present ? [] : [`${proposal} is missing and bounded-context completion needs it: write it, or if no common definition changes run verify with --no-domain-change.`]),
  ].join(' ');
  const report = { command: 'verify', draft: draft.paths, rendered_changed: renderedChanged, gap_rows: { scope: gapRows.scope, count: gapRows.count, out: gapRows.out, requirements_draft_path: gapRows.requirements_draft_path, requirements_review_path: gapRows.requirements_review_path, reviewer_needed: gapRows.reviewer_needed, ...(gapRows.reviewer_waits_for ? { reviewer_waits_for: gapRows.reviewer_waits_for } : {}), ...(gapRows.reviewer_prompt ? { reviewer_prompt: gapRows.reviewer_prompt } : {}) }, ...(gapRows.rewrite ? { rewrite: gapRows.rewrite } : {}), ...(gapRows.overlaps.length ? { overlaps: gapRows.overlaps } : {}), ...(gapRows.wordy.length ? { wordy: gapRows.wordy } : {}), ...(gapRows.form.length ? { form: gapRows.form.slice(0, FORM_SHOWN), ...(gapRows.form.length > FORM_SHOWN ? { form_total: gapRows.form.length, form_rest: 'run the form command for each BIZ' } : {}) } : {}), checks, domain_sync_proposal: { path: proposal, present }, next };
  if (!final) {
    console.log(JSON.stringify(report));
    return failed.length ? 1 : 0;
  }
  const submission = await submissionReport({ root, input, executionId, draft });
  const form = gapRows.form, ready = !failed.length && present && !submission.errors.length && !form.length;
  const receive = await receiveCommand(root, input, executionId);
  console.log(JSON.stringify({ ...report, gap_review: submission.gap_review, ready, errors: submission.errors, receive_command: receive,
    next: ready ? 'The requirements gates pass: write the stage output and submit it; receive_command is what receives it.'
      : `Not ready: fix errors${failed.length ? `, the errors of ${failed.join(', ')}` : ''}${present ? '' : ', the missing domain-sync-proposal.json'}${form.length ? ', the entries named in form' : ''} and run verify --final again.` }));
  return ready ? 0 : 1;
}
if (command === 'gap-rows') {
  const draft = option('draft'); const out = option('out');
  if (!draft || !out) { console.error('Usage: node .harness/scripts/harness-requirements.mjs gap-rows --draft <requirements.md> --out <json path>'); process.exit(2); }
  console.log(JSON.stringify({ command: 'gap-rows', ...await writeGapRows({ draft, out, executionId: option('execution-id'), root: option('root') ?? process.cwd() }) }));
  process.exit(0);
}
if (command === 'form') {
  // One activity as soon as it is written, before the next one repeats its mistakes.
  const executionId = option('execution-id'), biz = option('biz'), root = resolve(option('root') ?? process.cwd());
  if (!executionId) { console.error('Usage: node .harness/scripts/harness-requirements.mjs form --execution-id <id> [--biz BIZ-01,BIZ-02] [--root <dir>]'); process.exit(2); }
  const { input } = await findExecutionInput(root, executionId);
  const text = readFileSync(createDraft(root, input, executionId).paths.requirements_md, 'utf8'), form = (biz ? biz.split(',') : [undefined]).flatMap((id) => [...formProblems(text, { biz: id }), ...longLines(text, { biz: id })]);
  console.log(JSON.stringify({ command, biz, form, layout: layoutProblems(text), wordy: wordy(text), next: form.length ? 'Correct these before writing the next activity.' : 'The form holds. Write the next activity the same way.' }));
  process.exit(0);
}
if (['draft', 'verify', 'show', 'revise'].includes(command)) {
  const executionId = option('execution-id');
  if (!executionId) { console.error(`Usage: node .harness/scripts/harness-requirements.mjs ${command} --execution-id <id> [--root <dir>]`); process.exit(2); }
  try {
    const root = resolve(option('root') ?? process.cwd());
    const { input } = await findExecutionInput(root, executionId);
    const draft = createDraft(root, input, executionId);
    if (command === 'draft') { console.log(JSON.stringify({ command, draft: draft.paths, created: draft.created })); process.exit(0); }
    if (command === 'show') {
      const text = shownEntries({ root, planSetId: draft.planSetId, draftRoot: draft.root, ids: (option('ids') ?? '').split(',').map((id) => id.trim()).filter(Boolean) });
      console.log(text ?? 'None of these ids stands in the requirements.');
      process.exit(text ? 0 : 1);
    }
    if (command === 'revise') {
      const { edits } = JSON.parse(readFileSync(resolve(option('input') ?? ''), 'utf8')), files = { requirements: draft.paths.requirements_md, review: join(draft.root, requirementsReviewPath(draft.planSetId)) };
      const problems = applyEdits({ files, edits });
      if (problems.length) { console.log(JSON.stringify({ command, edited: false, problems, next: 'Nothing was written. Correct these and run revise again with all edits.' })); process.exit(1); }
      recordUserEdits({ root, executionId, edits });
      process.exit(await verify({ root, input, executionId, draft, noDomainChange: true, final: true }));
    }
    process.exit(await verify({ root, input, executionId, draft, noDomainChange: rest.includes('--no-domain-change'), final: rest.includes('--final') }));
  } catch (error) { console.error(JSON.stringify({ command, error: error.message })); process.exit(2); }
}
if (command !== 'render' || !planSetId) {
  console.error('Usage: node .harness/scripts/harness-requirements.mjs render --plan-set-id <id> [--root <dir>]\n       node .harness/scripts/harness-requirements.mjs gap-rows --draft <requirements.md> --out <json path>\n       node .harness/scripts/harness-requirements.mjs draft|verify --execution-id <id> [--final] [--root <dir>]');
  process.exit(2);
}
const result = renderRequirementsMarkdown(option('root') ?? process.cwd(), planSetId);
console.log(JSON.stringify({ command: 'render', plan_set_id: planSetId, ...result }, null, 2));
process.exit(result.errors.length ? 1 : 0);
