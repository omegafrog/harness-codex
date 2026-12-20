#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
const installed = new URL('../../.harness/src/workflow/plan-review.mjs', import.meta.url);
const { snapshotPlanSet, inspectPlanSet, inspectPlanSetImpact, updatePlanReview, planReviewExecutionId } = await import(installed.href);
const { resolveCommandContext } = await import(new URL('../../.harness/src/workflow/cli-context.mjs', import.meta.url).href);
function validateReviewRecord(review, options) {
  const allowed = new Set(['schema_version', 'attempt_id', 'plan_set_id', 'reviewer_id', 'verdict', 'findings']);
  if (!review || typeof review !== 'object' || Array.isArray(review)) throw new Error('Review record has an invalid shape');
  if (Object.keys(review).some((key) => !allowed.has(key))) throw new Error('Review record has an invalid shape');
  if (review.schema_version !== 1 || review.attempt_id !== options.attempt || review.plan_set_id !== options.planSetId) throw new Error('Review record target does not match the admitted attempt');
  const direct = ['reviewer_id', 'verdict', 'findings'].some((key) => Object.hasOwn(review, key));
  if (direct && (typeof review.reviewer_id !== 'string' || !review.reviewer_id.trim() || !['pass', 'revise', 'reject', 'blocked', 'incomplete'].includes(review.verdict) || !Array.isArray(review.findings))) throw new Error('Direct review requires reviewer_id, verdict and findings');
  return direct;
}
try {
  const [action, ...args] = process.argv.slice(2), options = {};
  for (let i = 0; i < args.length; i++) {
    const flag = args[i], value = args[++i];
    if (!['--root', '--plan-set', '--phase', '--plan', '--attempt', '--reason', '--reviews'].includes(flag) || !value) throw new Error('Invalid plan review arguments');
    options[flag === '--plan-set' ? 'planSetId' : flag === '--plan' ? 'planId' : flag.slice(2)] = value;
  }
  { const ctx = resolveCommandContext({ root: options.root, planSetId: options.planSetId }); options.root = ctx.root; options.planSetId = ctx.plan_set_id ?? undefined; }
  if (['snapshot', 'impact'].includes(action) || (action === 'check' && options.phase === 'planning')) options.executionId = await planReviewExecutionId(options.root);
  let result;
  if (['begin', 'record', 'abort', 'resolve'].includes(action)) {
    if (action === 'record') {
      const { sessionOutputPath } = await import(new URL('./session-output.mjs', installed).href);
      const supplied = options.reviews ? JSON.parse(await readFile(sessionOutputPath(options.root, options.reviews), 'utf8')) : null;
      const direct = supplied && validateReviewRecord(supplied, options);
      result = await updatePlanReview({ ...options, action, attemptId: options.attempt, review: direct ? supplied : { schema_version: 1, attempt_id: options.attempt, plan_set_id: options.planSetId }, requireNative: !direct, direct: !!direct });
    } else {
      result = await updatePlanReview({ ...options, action, attemptId: options.attempt });
    }
  } else if (action === 'snapshot') result = await snapshotPlanSet(options);
  else if (action === 'impact') result = await inspectPlanSetImpact(options);
  else if (action === 'check') result = await inspectPlanSet(options);
  else throw new Error('Usage: harness-plan-review.mjs begin|record|abort|resolve|snapshot|check|impact --root DIR --plan-set ID [--phase planning|dispatch|completion] [--plan ID] [--attempt ID] [--reviews SESSION-RELATIVE-JSON] [--reason TEXT]');
  if (result.status && result.status !== 'pass' && action !== 'record') process.exitCode = 1;
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
} catch (error) { process.stderr.write(`${error.message}\n`); process.exitCode = 1; }
