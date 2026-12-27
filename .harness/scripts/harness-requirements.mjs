#!/usr/bin/env node
// ADR-016 D5: regenerates the BIZ part of docs/specs/<plan-set-id>/requirements.md from requirements.json.
// Usage: node .harness/scripts/harness-requirements.mjs render --plan-set-id <id> [--root <dir>]
//        node .harness/scripts/harness-requirements.mjs gap-rows --draft <requirements.md> --out <json path> [--execution-id <id> --root <dir>]
//        node .harness/scripts/harness-requirements.mjs draft --execution-id <id> [--root <dir>]
//        node .harness/scripts/harness-requirements.mjs verify --execution-id <id> [--no-domain-change] [--root <dir>]
// draft creates the execution's requirements draft from the previous draft or the canonical files (never overwrites).
// verify renders that draft, writes the gap review rows and runs the requirements-fix and bounded-context checks in one call.
import { migrateRequirementsJson, renderRequirementsMarkdown, requirementsJsonPath } from '../src/workflow/requirements-json.mjs';

import { copyFileSync, existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { joinRequirements, REQUIREMENTS_REVIEW_DOCUMENT, requirementsReviewPath } from '../src/workflow/requirements-review.mjs';
import { changedBizIds, gapReviewRows } from '../src/workflow/requirements-document-gate.mjs';
import { findExecutionInput } from '../src/workflow/execution-input.mjs';
import { documentDraftRoot } from '../src/workflow/stage-documents.mjs';
import { cliContext } from '../src/workflow/cli-context.mjs';
import { sectionErrors } from './harness-check.mjs';

const [command, ...rest] = process.argv.slice(2);
const option = (name) => { const index = rest.indexOf(`--${name}`); return index >= 0 ? rest[index + 1] : undefined; };
const planSetId = option('plan-set-id');

async function writeGapRows({ draft, out, executionId, root }) {
  const review = join(dirname(draft), REQUIREMENTS_REVIEW_DOCUMENT);
  const text = joinRequirements(readFileSync(draft, 'utf8'), existsSync(review) ? readFileSync(review, 'utf8') : null);
  const all = gapReviewRows(text);
  // With an execution id only the BIZ without a reusable earlier review (unchanged content fingerprint) are listed.
  const changed = executionId ? await changedBizIds({ root, executionId, requirements: text }) : null;
  const scoped = changed && changed.length && changed.length < new Set(all.map((row) => row.biz)).size;
  const rows = scoped ? all.filter((row) => changed.includes(row.biz)) : all;
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, `${JSON.stringify(scoped ? { scope: 'changed', changed_biz: changed, rows } : { scope: 'all', rows }, null, 2)}\n`);
  return { scope: scoped ? 'changed' : 'all', count: rows.length, out };
}

function createDraft(root, input, executionId) {
  const planSetId = input.context?.plan_set_id ?? cliContext(root).plan_set_id;
  if (!planSetId) throw new Error(`Execution ${executionId} has no plan set id`);
  const draftRoot = input.context?.document_draft_root ?? documentDraftRoot(root, executionId);
  const markdown = `docs/specs/${planSetId}/requirements.md`, json = requirementsJsonPath(planSetId);
  // A resumed execution continues from the prior draft, never from the older canonical file.
  const sources = [input.context?.previous_document_draft_root, root].filter(Boolean);
  const created = [];
  for (const path of [markdown, json, requirementsReviewPath(planSetId)]) {
    const target = join(draftRoot, path);
    const source = sources.map((base) => join(base, path)).find((file) => existsSync(file));
    if (existsSync(target) || !source) continue;
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(source, target);
    created.push(path);
  }
  if (!existsSync(join(draftRoot, markdown))) throw new Error(`No ${markdown} to draft from`);
  if (migrateRequirementsJson(draftRoot, planSetId)) created.push(json);
  return { planSetId, root: draftRoot, created, paths: { requirements_md: join(draftRoot, markdown), requirements_json: existsSync(join(draftRoot, json)) ? join(draftRoot, json) : null } };
}

async function verify({ root, input, executionId, draft, noDomainChange }) {
  const { planSetId } = draft;
  const checks = {};
  let renderedChanged = false;
  if (draft.paths.requirements_json) {
    const rendered = renderRequirementsMarkdown(draft.root, planSetId);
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
    failed.length ? `Fix the errors of ${failed.join(', ')} in the draft (BIZ fields in requirements.json) and run verify again. bounded-context errors are expected until that section is written.` : 'Checks pass. Run the gap review with rows_path = gap_rows.out unless a review already covers these rows.',
    ...(present ? [] : [`${proposal} is missing and bounded-context completion needs it: write it, or if no common definition changes run verify with --no-domain-change.`]),
  ].join(' ');
  console.log(JSON.stringify({ command: 'verify', draft: draft.paths, rendered_changed: renderedChanged, gap_rows: { count: gapRows.count, out: gapRows.out }, checks, domain_sync_proposal: { path: proposal, present }, next }));
  return failed.length ? 1 : 0;
}
if (command === 'gap-rows') {
  const draft = option('draft'); const out = option('out');
  if (!draft || !out) { console.error('Usage: node .harness/scripts/harness-requirements.mjs gap-rows --draft <requirements.md> --out <json path>'); process.exit(2); }
  console.log(JSON.stringify({ command: 'gap-rows', ...await writeGapRows({ draft, out, executionId: option('execution-id'), root: option('root') ?? process.cwd() }) }));
  process.exit(0);
}
if (command === 'draft' || command === 'verify') {
  const executionId = option('execution-id');
  if (!executionId) { console.error(`Usage: node .harness/scripts/harness-requirements.mjs ${command} --execution-id <id> [--root <dir>]`); process.exit(2); }
  try {
    const root = resolve(option('root') ?? process.cwd());
    const { input } = await findExecutionInput(root, executionId);
    const draft = createDraft(root, input, executionId);
    if (command === 'draft') { console.log(JSON.stringify({ command, draft: draft.paths, created: draft.created })); process.exit(0); }
    process.exit(await verify({ root, input, executionId, draft, noDomainChange: rest.includes('--no-domain-change') }));
  } catch (error) { console.error(JSON.stringify({ command, error: error.message })); process.exit(2); }
}
if (command !== 'render' || !planSetId) {
  console.error('Usage: node .harness/scripts/harness-requirements.mjs render --plan-set-id <id> [--root <dir>]\n       node .harness/scripts/harness-requirements.mjs gap-rows --draft <requirements.md> --out <json path>\n       node .harness/scripts/harness-requirements.mjs draft|verify --execution-id <id> [--root <dir>]');
  process.exit(2);
}
const result = renderRequirementsMarkdown(option('root') ?? process.cwd(), planSetId);
console.log(JSON.stringify({ command: 'render', plan_set_id: planSetId, ...result }, null, 2));
process.exit(result.errors.length ? 1 : 0);
