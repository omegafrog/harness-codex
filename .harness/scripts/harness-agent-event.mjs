#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { appendFile, lstat, mkdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { assertWorkspaceTarget } from '../../.harness/src/eval/case-workspace.mjs';
import { inspectActiveReviewAttempt, updateReviewAttempt } from '../../.harness/src/workflow/review-attempts.mjs';
import { lastHandbackMessage } from '../../.harness/src/workflow/subagent-transcript.mjs';
import { HELPER_RESULT_TYPES, assignHelperResult, helperResultText, helperResultSendBackReason } from '../../.harness/src/workflow/helper-result.mjs';
import { STAGE_DISPATCH_DIRECTORY, extractSubmission } from '../../.harness/src/workflow/claude-stage-dispatch.mjs';

// Interface only: whether the contract review still has something to say about the current documents. An error never holds a reviewer back.
async function contractReviewOpen(args) {
  try { return !(await (await import('../../.harness/src/workflow/tactical-contract-review.mjs')).tacticalContractReview(args)).ok; } catch { return false; }
}
async function forkedTranscript(path) {
  if (typeof path !== 'string' || !path) return false;
  const first = (await readFile(path, 'utf8').catch(() => '')).split('\n', 1)[0];
  try { return Boolean(JSON.parse(first)?.payload?.forked_from_id); } catch { return false; }
}

// SubagentStart can fire before Codex flushes session_meta; verify the identity and fresh context at Stop instead.
async function verifyTacticalReviewerTranscript(event, root) {
  try {
    if (!/^[0-9a-f-]{36}$/i.test(event.agent_id || '') || typeof event.agent_transcript_path !== 'string') return false;
    const sessions = await realpath(join(resolve(process.env.CODEX_HOME || join(process.env.HOME || '', '.codex')), 'sessions'));
    const path = await realpath(event.agent_transcript_path);
    if (!path.startsWith(`${sessions}${sep}`) || !basename(path).endsWith(`-${event.agent_id}.jsonl`)) return false;
    const first = JSON.parse((await readFile(path, 'utf8')).split('\n', 1)[0]);
    const meta = first?.type === 'session_meta' && first.payload;
    const spawn = meta?.source?.subagent?.thread_spawn;
    return meta?.id === event.agent_id && !meta.forked_from_id && meta.cwd === await realpath(root)
      && spawn?.agent_role === event.agent_type && [1, 2].includes(spawn.depth)
      && typeof meta.parent_thread_id === 'string' && spawn.parent_thread_id === meta.parent_thread_id;
  } catch { return false; }
}

// Claude Code can reach this script through both the project settings and a stage's --settings, and runs them
// concurrently. The first caller for an (event, agent) claims it with an exclusive marker; the others stop quietly.
let claimedMarker = null;
// A background Claude reviewer hands its JSON back through SubagentHandback and sends no final text.
function finalMessage(event) {
  if (event.hook_event_name !== 'SubagentStop') return event.last_assistant_message;
  const text = event.last_assistant_message;
  if (typeof text === 'string' && extractSubmission(text)) return text;
  const handback = lastHandbackMessage(event.agent_transcript_path);
  if (handback.trim() && (typeof text !== 'string' || !text.trim() || extractSubmission(handback))) return handback;
  return text;
}

async function claimEvent(directory, event) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  // A resumed worker stops once per turn. Key a Stop by its final message too, so a follow-up answer of the same agent is recorded while the
  // concurrent duplicate calls of one stop (same message) still collapse into one.
  const turn = event.hook_event_name === 'SubagentStop' && typeof finalMessage(event) === 'string' ? `-${createHash('sha256').update(finalMessage(event)).digest('hex').slice(0, 16)}` : '';
  const marker = join(directory, `.claimed-${event.hook_event_name}-${event.agent_id}${turn}`.replace(/[^A-Za-z0-9._-]/g, '_'));
  try { await writeFile(marker, '', { flag: 'wx', mode: 0o600 }); claimedMarker = marker; return true; } catch (error) { if (error.code === 'EEXIST') return false; throw error; }
}

// A reviewer sent back for a missing duty, or a writer sent back by its search record, may answer with the same words (or only change its result file). That is its next reply,
// unlike the concurrent duplicate call of one stop, which arrives at once.
const SAME_STOP_MS = Number(process.env.HARNESS_SAME_STOP_MS ?? 3000);
async function repeatsSentBackReply(path, event) {
  if (event.hook_event_name !== 'SubagentStop') return false;
  const stops = (await readFile(path, 'utf8').catch(() => '')).split('\n').filter(Boolean).flatMap((line) => { try { return [JSON.parse(line)]; } catch { return []; } }).filter((e) => e.event === 'SubagentStop' && e.agent_id === event.agent_id);
  return Boolean(stops.at(-1)?.no_duty || stops.at(-1)?.unsearched_terms?.length || stops.at(-1)?.unread_quotes?.length) && Date.now() - Date.parse(stops.at(-1).recorded_at) >= SAME_STOP_MS;
}

try {
  let text = '';
  for await (const chunk of process.stdin) text += chunk;
  if (text.length > 1024 * 1024) throw new Error('Subagent event is too large');
  const event = JSON.parse(text);
  if (!['SubagentStart', 'SubagentStop'].includes(event.hook_event_name) || typeof event.session_id !== 'string' || typeof event.agent_id !== 'string' || !event.agent_id || typeof event.agent_type !== 'string') throw new Error('Invalid Claude subagent event');
  const { nativeHookContext, recordNativeStageObservation } = await import('../../.harness/src/workflow/native-context.mjs');
  // A stage worker dispatched through `harness-stage:` is bound when it starts and its final message is recorded when it
  // stops (see claude-stage-dispatch.mjs); a format or gate error continues the same worker instead of ending it.
  // Codex workers reserve their slot in runtime/codex-dispatch at launch; the same hook binds and finishes them.
  const stageModule = process.env.HARNESS_STAGE_EXECUTION_ID || typeof event.cwd !== 'string' ? null : await import('../../.harness/src/workflow/claude-stage-dispatch.mjs');
  const stageDirectory = stageModule && [stageModule.STAGE_DISPATCH_DIRECTORY, stageModule.CODEX_STAGE_DISPATCH_DIRECTORY].find((name) => existsSync(join(event.cwd, '.io', name)));
  if (stageDirectory) {
    const stage = stageModule;
    if (await claimEvent(join(event.cwd, '.io', stageDirectory), { hook_event_name: stage.claimKey(event, event.cwd), agent_id: 'stage' })) {
      let handled;
      try { handled = event.hook_event_name === 'SubagentStart' ? await stage.bindStageWorker(event, stageDirectory) : await stage.finishStageWorker(event, stageDirectory); }
      catch (error) {
        // Fail visibly: the dispatch is marked harness_error so `next` reports a Harness defect instead of relaunching the stage.
        await stage.recordHookError(event, error, stageDirectory).catch(() => null);
        throw error;
      }
      if (handled) {
        await recordNativeStageObservation(event.cwd, event).catch(() => false);
        const output = handled.additionalContext ? { hookSpecificOutput: { hookEventName: 'SubagentStart', additionalContext: handled.additionalContext } } : handled.block ? { decision: 'block', reason: handled.block } : null;
        await new Promise((resolve) => output ? process.stdout.write(`${JSON.stringify(output)}\n`, resolve) : resolve());
        process.exit(0);
      }
      // Not a stage worker: release the claim so the reviewer and writer handling below claims the event itself.
      await rm(claimedMarker, { force: true });
      claimedMarker = null;
    } else process.exit(0);
  }
  if (!process.env.HARNESS_STAGE_EXECUTION_ID) await recordNativeStageObservation(typeof event.cwd === 'string' ? event.cwd : process.cwd(), event);
  const native = process.env.HARNESS_STAGE_EXECUTION_ID ? null : await nativeHookContext(typeof event.cwd === 'string' ? event.cwd : process.cwd(), [event.parent_agent_id, event.session_id].filter(Boolean), { childId: event.agent_id, agentType: event.agent_type, mainSession: !event.parent_agent_id && ['spec_adversarial_reviewer', 'plan_reviewer','plan_ticket_reviewer', 'contract_reviewer', 'requirements_gap_reviewer', 'tactical_contract_reviewer', 'design_consistency_reviewer'].includes(event.agent_type) });
  const session = process.env.HARNESS_SESSION_DIR || native?.session, executionId = process.env.HARNESS_STAGE_EXECUTION_ID || native?.executionId;
  if (native && !process.env.HARNESS_REVIEW_TICKET_ID && native.planSetId) process.env.HARNESS_REVIEW_TICKET_ID = native.planSetId;
  if (!executionId) {
    // The main orchestrator spawns the code reviewers itself. Record only those, in the worktree's own session,
    // so `harness-code-review.mjs assemble` takes reviewer identity and answers from the hook, not from the caller.
    if (!['standards_reviewer', 'spec_reviewer'].includes(event.agent_type)) process.exit(0);
    const recordFile = join(typeof event.cwd === 'string' ? event.cwd : process.cwd(), '.io/worktree.json');
    let worktree;
    try { worktree = JSON.parse(await readFile(recordFile, 'utf8')); } catch { process.exit(0); }
    if (!worktree?.session_directory || worktree.state !== 'active') process.exit(0);
    if (!await claimEvent(join(worktree.session_directory, 'runtime/orchestrator'), event)) process.exit(0);
    const orchestratorLog = 'runtime/orchestrator/subagents.jsonl';
    await assertWorkspaceTarget(worktree.session_directory, orchestratorLog);
    const target = join(worktree.session_directory, orchestratorLog);
    await mkdir(dirname(target), { recursive: true, mode: 0o700 });
    await appendFile(target, `${JSON.stringify({
      event: event.hook_event_name, session_id: event.session_id, agent_id: event.agent_id, agent_type: event.agent_type,
      // Codex may not have flushed the transcript when SubagentStart fires; check again when the reviewer stops.
      ...(await forkedTranscript(event.agent_transcript_path) ? { forked: true } : {}),
      ...(event.hook_event_name === 'SubagentStop' && typeof finalMessage(event) === 'string' ? { result: finalMessage(event) } : {}),
      recorded_at: new Date().toISOString(),
    })}\n`, { flag: 'a', mode: 0o600 });
    process.exit(0);
  }
  if (!session || !/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(executionId || '')) throw new Error('Harness execution session is unavailable');
  if (!await claimEvent(join(session, 'runtime/executions', executionId), event) && !await repeatsSentBackReply(join(session, 'runtime/executions', executionId, 'subagents.jsonl'), event)) process.exit(0);
  const relative = `runtime/executions/${executionId}/subagents.jsonl`;
  await assertWorkspaceTarget(session, relative);
  const path = join(session, relative);
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const prior = await lstat(path).catch((error) => error.code === 'ENOENT' ? null : Promise.reject(error));
  if (prior && (!prior.isFile() || prior.isSymbolicLink() || prior.nlink !== 1)) throw new Error('Unsafe subagent event log');
  let reviewerContext = null;
  let designStopBlock = null;
  const record = {
    event: event.hook_event_name,
    session_id: event.session_id,
    agent_id: event.agent_id,
    agent_type: event.agent_type,
    ...(event.agent_transcript_path ? { transcript_path: event.agent_transcript_path } : {}),
    ...(event.hook_event_name === 'SubagentStop' && typeof finalMessage(event) === 'string' ? { result: finalMessage(event) } : {}),
    recorded_at: new Date().toISOString(),
  };
  // A helper that was assigned a result file is read from that file; without one (old runs) its final message is the result.
  let replyText = finalMessage(event);
  let helperReply = null;
  if (HELPER_RESULT_TYPES.has(event.agent_type) && event.hook_event_name === 'SubagentStop') {
    const priorEvents = (await readFile(path, 'utf8').catch(() => '')).split('\n').filter(Boolean).map((line) => { try { return JSON.parse(line); } catch { return null; } });
    const assigned = priorEvents.findLast((e) => e?.event === 'SubagentStart' && e.agent_id === event.agent_id && e.result_path);
    helperReply = await helperResultText({ session, executionId, event, start: assigned, finalText: replyText });
    if (helperReply.status !== 'legacy') {
      record.result_path = helperReply.path;
      if (helperReply.oversize) record.reply_oversize = true;
      if (helperReply.status === 'ok') { record.final_message = record.result; record.result = replyText = helperReply.text; }
      const earlier = event.agent_type === 'tactical_contract_reviewer' ? priorEvents.findLast((e) => e?.event === 'SubagentStop' && e.agent_id === event.agent_id) : null;
      if (earlier) record.result = replyText = (await import('../../.harness/src/workflow/tactical-contract-review.mjs')).keepFindingOwners(earlier.result, record.result);
      else record.result_file_status = helperReply.file_status ? `${helperReply.file_status}_final_message_used` : helperReply.status;
    }
  }
  if (event.agent_type === 'tactical_contract_reviewer' || event.agent_type === 'design_consistency_reviewer') {
    const root = typeof event.cwd === 'string' ? event.cwd : process.cwd();
    const { findExecutionInput } = await import('../../.harness/src/workflow/execution-input.mjs');
    const { input } = await findExecutionInput(root, executionId);
    if (input.skill !== 'interface' && !(input.skill === 'tactical-design' && input.context?.tactical_design_review_required === true)) throw new Error('Tactical contract reviewer belongs only to tactical-design or interface');
    const { recordTacticalContractSnapshot, reuseFactsForThisEvent } = await import('../../.harness/src/workflow/tactical-contract-review.mjs');
    reuseFactsForThisEvent();
    const { planSetIdOf } = await import('../../.harness/src/workflow/execution-input.mjs');
    const planSetId = await planSetIdOf(input);
    record.contract_snapshot = await recordTacticalContractSnapshot({ root, planSetId, executionId, session, mode: input.skill === 'tactical-design' ? 'design' : 'interface' });
    if (await forkedTranscript(event.agent_transcript_path)) record.forked = true;
    const { ensureDesignLedger } = await import('../../.harness/src/workflow/design-review-ledger.mjs');
    const designLedger = event.hook_event_name === 'SubagentStart' && input.skill === 'tactical-design' && input.context?.tactical_contract_review_ledger === true
      ? await ensureDesignLedger({ root, planSetId, executionId }).catch(() => null) : null;
    // After the first round only the rules nobody judged yet are handed out.
    const openRuleIds = designLedger && event.agent_type === 'design_consistency_reviewer'
      ? (await (await import('../../.harness/src/workflow/design-review-ledger.mjs')).settleDesignLedger({ root, planSetId, executionId, ledger: designLedger })).openRules : null;
    // A review of a text whose self-check fails is spent on lines that change next. The checks take well under a second, so they run here on the text as it is now.
    const failing = event.hook_event_name === 'SubagentStart' && input.context?.self_check_before_review === true
      ? await (await import('../../.harness/scripts/harness-check.mjs')).failingSections({ root, planSetId, stageId: input.skill, draftRoot: input.context.document_draft_root ?? null, draftExecutionId: input.context.document_draft_root ? executionId : null }).catch(() => []) : [];
    if (failing.length) {
      record.denied = true;
      record.review_refused = 'SECTION_CHECK_FAILED';
      const reason = `${event.agent_type} was started too early: the self-check of these sections fails on the current text: ${failing.join(', ')}. Your caller: run node .harness/scripts/harness-check.mjs --section <section> --execution-id ${executionId} for each, fix what it prints, finish all edits, then start the reviewers again.`;
      reviewerContext = `Nothing is assigned to you, so do not read or review anything. End immediately and reply exactly ${JSON.stringify(event.agent_type === 'design_consistency_reviewer' ? { rules: [], conflicts: [], reason } : { verdict: 'incomplete', findings: [], reason })}`;
    } else if (openRuleIds && !openRuleIds.length) {
      record.denied = true;
      reviewerContext = `No rule is assigned to you, so do not review anything. End immediately and reply exactly ${JSON.stringify({ rules: [], conflicts: [], reason: 'The rule check of this execution is done. Changed sentences are rechecked by one tactical_contract_reviewer; submit the stage result to see what is left.' })}`;
    } else if (event.agent_type === 'tactical_contract_reviewer' && event.hook_event_name === 'SubagentStart' && input.context?.tactical_contract_review_ledger === true && (input.skill !== 'tactical-design' || designLedger)) {
      // tactical-design after its first round: only the recheck bundle of its ledger. Interface mode: one range bundle per reviewer; Harness writes the bundle file and the reviewer reads it completely.
      const range = await import('../../.harness/src/workflow/range-review.mjs');
      const { tacticalContractReviewDocuments, claimReviewShard } = await import('../../.harness/src/workflow/tactical-contract-review.mjs');
      const book = await import('../../.harness/src/workflow/review-ledger.mjs');
      const documents = await tacticalContractReviewDocuments({ root, planSetId, executionId, mode: designLedger ? 'design' : 'interface' });
      const texts = await book.readDocumentTexts(documents);
      const done = [];
      // A bundle is settled by an earlier result for the same digest or by a valid, completely read stop of this execution; a bundle whose reviewer stopped without one is handed out again.
      const logged = (await readFile(join(session, 'runtime/executions', executionId, 'subagents.jsonl'), 'utf8').catch(() => '')).split('\n').filter(Boolean).flatMap((line) => { try { return [JSON.parse(line)]; } catch { return []; } });
      const reviewEvents = logged.filter((e) => e.event !== 'RangeCoverage'); const coverage = logged.filter((e) => e.agent_type === 'range_review_coverage');
      const ledger = designLedger || await book.ensureLedger({ root, planSetId, executionId, criteria: await (await import('../../.harness/src/workflow/review-criteria-digest.mjs')).reviewCriteriaDigest(root), events: reviewEvents, coverage });
      const recheck = ledger ? await book.settleLedger({ root, planSetId, executionId, ledger, texts, events: reviewEvents, coverage, checkStop: range.checkRangeReview, maxBytes: range.BUNDLE_MAX_BYTES }) : null;
      const bundles = await range.writeBundles({ root, executionId, bundles: recheck ? recheck.bundles : await range.buildBundles({ documents }) });
      const settled = recheck ? null : await range.rangeGateState({ root, planSetId, executionId, bundles, events: reviewEvents, coverage });
      const open = new Set(recheck ? recheck.pending : [...settled.missing, ...settled.gaps.map((g) => g.k), ...settled.invalid.map((i) => i.k)]);
      for (const b of bundles) if (!open.has(b.k)) done.push(b.k);
      const claimed = bundles.length ? await claimReviewShard({ session, executionId, snapshot: record.contract_snapshot, agentId: event.agent_id, shardCount: bundles.length, done, second: [], prefer: [], single: true }) : null;
      const shard = claimed !== null && bundles[claimed - 1] && !done.includes(claimed) ? claimed : null;
      if (shard === null) {
        record.denied = true;
        reviewerContext = `No review bundle is assigned to you, so do not review anything. End immediately and reply exactly ${JSON.stringify({ verdict: 'incomplete', findings: [], reason: recheck && recheck.state.action !== 'recheck' ? `Start no more reviewers. ${recheck.state.open.length ? book.findingsMessage(recheck.state, planSetId) : 'The reviewed text has no open finding: submit the stage result.'}` : 'Every review bundle of the current design is settled or already with another reviewer; start no more, wait for the reviewers that run, then submit the stage result.' })}`;
      } else {
        const b = bundles[shard - 1];
        Object.assign(record, { range_bundle: b.k, range_bundle_digest: b.digest, range_bundle_path: b.path, range_bundle_lines: b.lines, range_bundle_toc_lines: b.toc_lines, shard, shard_count: bundles.length, review_mode: designLedger ? 'design' : 'interface' });
        if (b.recheck) Object.assign(record, { range_recheck: `${executionId}:${ledger.round}`, recheck_ids: b.finding_ids });
        await book.saveReviewedTexts(root, executionId, record.contract_snapshot, texts);
        reviewerContext = await range.rangeAssignmentText({ root, bundle: b, count: bundles.length, mode: record.review_mode });
      }
    } else if (event.agent_type === 'tactical_contract_reviewer' && event.hook_event_name === 'SubagentStart' && input.context?.tactical_contract_review_ledger === true) {
      // Harness, not the caller's prompt, hands the reviewer its documents, scope and the ids it must mark.
      const { tacticalReviewAssignment, tacticalReviewAssignmentText, shardAssignment, claimReviewShard, reviewShardCount, unverifiedShards, shardSettlement, allShardsSettled, completeShards, standingFindings, reviewerDenialReason } = await import('../../.harness/src/workflow/tactical-contract-review.mjs');
      const fullAssignment = await tacticalReviewAssignment({ root, planSetId, executionId, mode: input.skill === 'tactical-design' ? 'design' : 'interface', withFacts: false });
      const reviewMode = input.skill === 'tactical-design' ? 'design' : 'interface';
      // Ids whose design lines are unchanged since an earlier verified ok are carried and left out of the shards.
      const { carriedAssignment, designPassedIds, callerLabels, symbolFoundFor } = await import('../../.harness/src/workflow/tactical-contract-review.mjs');
      const { plan, assignment: shardable } = await carriedAssignment({ root, planSetId, executionId, mode: reviewMode, assignment: fullAssignment, snapshot: record.contract_snapshot });
      const shardCount = reviewShardCount(shardable.required_ids);
      // A shard whose reviewer left ids unverified is re-claimed with only those ids.
      const pending = await unverifiedShards({ root, executionId, snapshot: record.contract_snapshot }).catch(() => new Map());
      const { settled, second } = await shardSettlement({ root, executionId, snapshot: record.contract_snapshot }).catch(() => ({ settled: new Set(), second: new Set() }));
      const allSettled = allShardsSettled({ settled, shardCount, pending });
      const shard = allSettled || plan.carried_all ? null : await claimReviewShard({ session, executionId, snapshot: record.contract_snapshot, agentId: event.agent_id, shardCount, done: [...settled, ...second], second: [...second], prefer: [...pending].map(([k, value]) => ({ shard: k, attempt: value.attempt })) });
      if (shard === null) {
        record.denied = true;
        const complete = await completeShards({ root, executionId, snapshot: record.contract_snapshot }).catch(() => new Set());
        const allResults = Array.from({ length: shardCount }, (_, i) => i + 1).every((k) => complete.has(k)) && !(pending.size > 0);
        const standing = allResults && !plan.carried_all ? await standingFindings({ root, executionId, snapshot: record.contract_snapshot }) : [];
        const next = await (await import('../../.harness/src/workflow/review-start-line.mjs')).reviewStartPlan({ root, planSetId, executionId, mode: reviewMode }).then((p) => p.text).catch(() => '');
        const reason = `${reviewerDenialReason({ carriedAll: plan.carried_all, allResults, standing })}${next ? ` Next step: ${next}` : ''}`;
        reviewerContext = `No review shard is assigned to you, so do not review anything. End immediately and reply exactly ${JSON.stringify({ verdict: 'incomplete', findings: [], reason })}`;
      } else {
      const assignment = await shardAssignment({ root, assignment: shardable, shard, shardCount, only: pending.get(shard)?.ids ?? null });
      const assignmentRelative = `runtime/executions/${executionId}/tactical-review-assignment${shardCount > 1 ? `-${shard}` : ''}.json`;
      await assertWorkspaceTarget(session, assignmentRelative);
      const assignmentPath = join(session, assignmentRelative);
      await writeFile(assignmentPath, `${JSON.stringify(assignment, null, 2)}\n`, { mode: 0o600 });
      record.scope_mode = assignment.scope.review_mode === 'incremental' ? 'incremental' : assignment.scope.mode;
      record.known_requirement_ids = assignment.known_requirement_ids;
      record.required_ids = assignment.required_ids;
      if (assignment.reopen_scope_ids) record.reopen_scope_ids = assignment.reopen_scope_ids;
      record.criteria_digest = await (await import('../../.harness/src/workflow/review-criteria-digest.mjs')).reviewCriteriaDigest(root);
      record.checked_evidence = true;
      record.checked_paths = true;
      record.checked_procedures = 2;
      record.symbol_found = symbolFoundFor(assignment);
      record.review_mode = reviewMode;
      record.caller_labels = callerLabels(assignment.caller_locations);
      record.requirement_ids = assignment.requirement_ids;
      record.unchangeable_ids = assignment.unchangeable_ids;
      record.shard = shard;
      record.id_digests = plan.digests;
      record.id_digest_version = (await import('../../.harness/src/workflow/tactical-contract-review.mjs')).ID_DIGEST_VERSION;
      if (reviewMode === 'interface') {
        // Compare with design-mode digests: those reviews saw only the tactical design documents, not the interface ones.
        const { assignmentDigestSets, tacticalDesignReviewDocuments } = await import('../../.harness/src/workflow/tactical-contract-review.mjs');
        const keep = new Set(tacticalDesignReviewDocuments(planSetId));
        const designAssignment = { ...shardable, documents: Object.fromEntries(Object.entries(shardable.documents || {}).filter(([path]) => keep.has(path))) };
        const designDigests = await assignmentDigestSets({ root, planSetId, executionId, assignment: designAssignment }).catch(() => ({}));
        record.design_passed_ids = await designPassedIds({ root, snapshot: record.contract_snapshot, ledger: true, ids: shardable.required_ids, ...designDigests });
      }
      if (plan.carried_ids.length || plan.carried_traces.length) Object.assign(record, { carried_ids: plan.carried_ids, carried_checked: plan.carried_checked, carried_traces: plan.carried_traces });
      record.shard_count = shardCount;
      if (assignment.narrowed) record.narrowed = true;
      let bundle = null;
      if (reviewMode === 'design') {
        // One file with everything these ids need. If it cannot be built, the reviewer looks the lines up as before.
        try {
          const { designReviewBundle, bundleRanges } = await import('../../.harness/src/workflow/design-review-bundle.mjs');
          const granularity = await readFile(join(root, '.harness/internal-skills/tactical-contract-review/references/design-granularity.md'), 'utf8').catch(() => '');
          const { text } = await designReviewBundle({ root, assignment, preface: tacticalReviewAssignmentText(assignment, assignmentPath, { preface: true, granularity }) });
          const relative = `runtime/executions/${executionId}/review-bundles/design${shardCount > 1 ? `-${shard}` : ''}.md`;
          await assertWorkspaceTarget(session, relative);
          await mkdir(join(session, `runtime/executions/${executionId}/review-bundles`), { recursive: true, mode: 0o700 });
          await writeFile(join(session, relative), text, { mode: 0o600 });
          bundle = { path: join(session, relative), ranges: bundleRanges(text), tokens: Math.ceil(Buffer.byteLength(text) / 3000) * 1000 };
          record.review_bundle = relative;
        } catch (error) { record.review_bundle_error = String(error?.message || error).slice(0, 300); }
      }
      reviewerContext = tacticalReviewAssignmentText(assignment, assignmentPath, { bundle });
      }
    }
    if (event.agent_type === 'design_consistency_reviewer' && input.skill === 'tactical-design') {
      const { startDesignRuleReview, recordDesignRuleReview } = await import('../../.harness/src/workflow/design-rule-check.mjs');
      if (event.hook_event_name === 'SubagentStart' && record.denied) { /* answered above */ }
      else if (event.hook_event_name === 'SubagentStart') {
        const started = await startDesignRuleReview({ root, session, executionId, planSetId, agentId: event.agent_id, only: openRuleIds });
        Object.assign(record, started.fields);
        reviewerContext = started.context;
      } else {
        const start = (await readFile(path, 'utf8').catch(() => '')).split('\n').filter(Boolean).map((line) => { try { return JSON.parse(line); } catch { return null; } })
          .find((e) => e?.event === 'SubagentStart' && e.agent_id === event.agent_id && e.rule_ids);
        const verified = ['claude-code', 'antigravity'].includes(input.context?.provider) || await verifyTacticalReviewerTranscript(event, root);
        if (start && verified && !start.forked && !record.forked) record.rules_recorded = await recordDesignRuleReview({ root, planSetId, executionId, start, resultText: replyText, agentId: event.agent_id });
        // A reply that leaves assigned rules out goes back to the same reviewer (at most twice) instead of to a new one. Never breaks the hook.
        if (start && verified && !start.forked && !record.forked) {
          try {
            const { missingDesignRules, ruleLineRanges, designRuleReplyProblems, designRuleProblemText } = await import('../../.harness/src/workflow/design-rule-check.mjs');
            const { MAX_REVIEW_SEND_BACKS } = await import('../../.harness/src/workflow/tactical-contract-review.mjs');
            const missing = missingDesignRules({ start, resultText: replyText });
            const countPath = join(session, 'runtime/executions', executionId, 'reviewer-send-backs.json');
            const counts = (() => { try { return JSON.parse(readFileSync(countPath, 'utf8')) || {}; } catch { return {}; } })();
            if (missing.length && (counts[event.agent_id] || 0) < MAX_REVIEW_SEND_BACKS) {
              counts[event.agent_id] = (counts[event.agent_id] || 0) + 1;
              await writeFile(countPath, `${JSON.stringify(counts, null, 2)}\n`, { mode: 0o600 });
              const { startContextPath } = await import('../../.harness/src/workflow/start-context.mjs');
              const file = startContextPath(join(session, 'runtime/executions', executionId, 'start-context'), event.agent_id);
              const contextText = await readFile(file, 'utf8').catch(() => '');
              const problemText = designRuleProblemText(designRuleReplyProblems({ start, resultText: replyText, startContextText: contextText }), file);
              const where = ruleLineRanges({ text: contextText, ids: missing }).map((r) => `${r.id}: lines ${r.from}-${r.to}`).join('; ');
              const { subagentShellCalls } = await import('../../.harness/src/workflow/subagent-transcript.mjs');
              const cut = (subagentShellCalls(event.agent_transcript_path) || []).some((call) => call.truncated);
              designStopBlock = `${start.result_template ? `Fill only the missing slots in your result file ${join(session, start.result_path)} and keep what is already there; do not send the whole JSON again. ` : ''}Your reply leaves out or does not fully judge these assigned rules: ${missing.join(', ')}.${problemText ? `\n${problemText}\n` : ''}${cut ? ' An earlier read of your assignment was cut off ("tokens truncated"); output that is cut off does not count as read.' : ''}${where ? ` They are in ${file} (${where}): read each range with one call and no output cap smaller than the range.` : ''} Then reply again with the complete JSON for ALL your assigned rules, every rule with every one of its keys.`;
            }
          } catch { /* the check never breaks the hook */ }
        }
      }
    } else if (event.agent_type === 'design_consistency_reviewer' && event.hook_event_name === 'SubagentStart' && input.skill === 'interface' && input.context?.tactical_contract_review_ledger === true && await contractReviewOpen({ root, planSetId, executionId })) {
      // Every contract correction would make this review stale, so it runs last, on the documents that passed.
     
      record.denied = true;
      reviewerContext = `Nothing is assigned to you for review, so do not review anything. End immediately and reply exactly ${JSON.stringify({ conflicts: [], reason: 'Not reviewed: the contract review of these documents has not passed yet. Your caller: finish it first and submit the stage result; the gate asks for this reviewer when it is due.' })}`;
    } else if (event.agent_type === 'design_consistency_reviewer' && event.hook_event_name === 'SubagentStart') {
      const { checklistBlock } = await import('../../.harness/src/workflow/stage-references.mjs');
      // Harness hands the reviewer the execution's effective documents (drafts included), so it never guesses them or waits for its caller.
      const { designConsistencyReviewDocuments } = await import('../../.harness/src/workflow/tactical-contract-review.mjs');
      const documents = await designConsistencyReviewDocuments({ root, planSetId, executionId, mode: input.skill === 'tactical-design' ? 'design' : 'interface' }).catch(() => ({}));
      record.documents = Object.keys(documents);
      const assigned = Object.keys(documents).length ? `Harness assignment for this design_consistency_reviewer (it completes the caller's prompt): read these effective documents of the execution under review, drafts included, and compare only these: ${JSON.stringify(documents)}. Do not search .io for other drafts and do not wait for the caller to name documents.` : '';
      const { CONFLICT_DUTY_TEXT } = await import('../../.harness/src/workflow/stage-duties.mjs');
      reviewerContext = [assigned, CONFLICT_DUTY_TEXT, ...checklistBlock(root, 'design-consistency-review')].filter(Boolean).join('\n') || null;
    }
    if (event.hook_event_name === 'SubagentStop' && typeof record.result === 'string') {
      // A finding counts as blocking only when it names the unfulfilled duty of its owner stage (stage-duties.mjs).
      const logged = (await readFile(path, 'utf8').catch(() => '')).split('\n').filter(Boolean).flatMap((line) => { try { return [JSON.parse(line)]; } catch { return []; } });
      const start = logged.findLast((e) => e.event === 'SubagentStart' && e.agent_id === event.agent_id);
      const conflicts = event.agent_type === 'design_consistency_reviewer' && input.skill === 'interface';
      if (start && start.denied !== true && (conflicts || start.range_bundle_digest)) {
        const { dutySendBack, judgeConflictDuties, judgeFindingDuties } = await import('../../.harness/src/workflow/stage-duties.mjs');
        const judged = (conflicts ? judgeConflictDuties : judgeFindingDuties)(record.result);
        if (judged.missing.length && !logged.some((e) => e.event === 'SubagentStop' && e.agent_id === event.agent_id && e.no_duty)) {
          designStopBlock = dutySendBack(judged.missing);
          // Not a result yet: the gates read the next reply of this reviewer.
          record.no_duty = record.result;
          record.result = JSON.stringify({ sent_back: 'NO_STAGE_DUTY' });
        } else record.result = judged.text;
      }
    }
    if (event.hook_event_name === 'SubagentStop') record.provenance_verified = ['claude-code', 'antigravity'].includes(input.context?.provider) || await verifyTacticalReviewerTranscript(event, root);
  }
  if (event.agent_type === 'code_researcher' && event.hook_event_name === 'SubagentStart') {
    // Never breaks the hook: without an answer the research runs.
    try {
      const root = typeof event.cwd === 'string' ? event.cwd : process.cwd();
      const { findExecutionInput, planSetIdOf } = await import('../../.harness/src/workflow/execution-input.mjs');
      const { input } = await findExecutionInput(root, executionId);
      const reason = input.skill === 'tactical-design' ? await (await import('../../.harness/src/workflow/design-code-research.mjs')).researchRefusal({ root, session, planSetId: await planSetIdOf(input), executionId }) : null;
      if (reason) {
        record.denied = true;
        record.research_refused = 'NO_CHANGE_REQUESTED';
        reviewerContext = `Nothing is assigned to you, so do not read or search anything. End immediately and reply exactly: ${reason}`;
      }
    } catch {}
  }
  if (event.agent_type === 'invariant_boundary_decider' && event.hook_event_name === 'SubagentStart') {
    // Harness, not only the caller's prompt, hands the decider its documents and rule ids. Never breaks the hook.
    try {
      const root = typeof event.cwd === 'string' ? event.cwd : process.cwd();
      const { findExecutionInput } = await import('../../.harness/src/workflow/execution-input.mjs');
      const { input } = await findExecutionInput(root, executionId);
      const { planSetIdOf } = await import('../../.harness/src/workflow/execution-input.mjs');
      const planSetId = await planSetIdOf(input);
      const { domainModelChecked } = await import('../src/workflow/section-check-record.mjs');
      if (planSetId && input.skill === 'tactical-design' && !(await domainModelChecked(root, executionId))) {
        // No shard is claimed, so the decider started after the check gets the same share.
        record.denied = true;
        record.decision_refused = 'DOMAIN_MODEL_NOT_CHECKED';
        const reason = `invariant_boundary_decider was started too early: this execution has no passing domain-model section self-check. Your caller: run node .harness/scripts/harness-check.mjs --section domain-model --execution-id ${executionId}, fix what it prints until it passes, then start the decider again.`;
        reviewerContext = `No rule is assigned to you, so do not read or decide anything. End immediately and reply exactly ${JSON.stringify({ decisions: [], gaps: [], reason })}`;
      } else if (planSetId) {
        const { invariantDecisionAssignment, invariantDecisionAssignmentText, claimDecisionShard } = await import('../../.harness/src/workflow/invariant-decision-assignment.mjs');
        const full = await invariantDecisionAssignment({ root, planSetId, executionId });
        const shard = await claimDecisionShard({ session, executionId, agentId: event.agent_id, shardCount: full.shard_count });
        const assignment = shard === 1 ? full : await invariantDecisionAssignment({ root, planSetId, executionId, shard, shardCount: full.shard_count });
        record.rule_ids = assignment.rule_ids;
        record.biz_ids = assignment.biz_ids;
        record.decision_input_hash = full.input_hash;
        record.decision_rule_digests = Object.fromEntries(assignment.rule_ids.map((id) => [id, assignment.digests[id]]));
        record.decision_shard = shard;
        record.decision_shard_count = assignment.shard_count;
        reviewerContext = invariantDecisionAssignmentText(assignment);
      }
    } catch {}
  }
  if (event.agent_type === 'invariant_boundary_decider' && event.hook_event_name === 'SubagentStop') {
    try {
      const { decisionResultCheck } = await import('../../.harness/src/workflow/invariant-decision-assignment.mjs');
      const start = (await readFile(path, 'utf8').catch(() => '')).split('\n').filter(Boolean).map((line) => { try { return JSON.parse(line); } catch { return null; } })
        .find((e) => e?.event === 'SubagentStart' && e.agent_id === event.agent_id && e.decision_shard);
      if (start?.decision_rule_digests) record.decision_rule_digests = start.decision_rule_digests;
      if (start) Object.assign(record, (({ complete, undecided }) => ({ decision_complete: complete, undecided }))(decisionResultCheck(replyText, start)));
    } catch {}
  }
  let searchBlock = null;
  if (event.agent_type === 'interface_section_writer' && (event.hook_event_name === 'SubagentStart' || event.hook_event_name === 'SubagentStop')) {
    // Harness hands the section writer its documents, feedback and earlier sections' outputs; the prompt only names the section. Never breaks the hook.
    try {
      const root = typeof event.cwd === 'string' ? event.cwd : process.cwd();
      const mod = await import('../../.harness/src/workflow/interface-section-assignment.mjs');
      if (event.hook_event_name === 'SubagentStop') Object.assign(record, mod.sectionReplyCheck(finalMessage(event)));
      const { findExecutionInput, planSetIdOf } = await import('../../.harness/src/workflow/execution-input.mjs');
      const { input } = await findExecutionInput(root, executionId);
      const planSetId = await planSetIdOf(input);
      if (planSetId) {
        const events = (await readFile(path, 'utf8').catch(() => '')).split('\n').filter(Boolean).map((line) => { try { return JSON.parse(line); } catch { return null; } }).filter(Boolean);
        const search = await import('../../.harness/src/workflow/search-record.mjs');
        const claims = search.technologyClaims({ root, planSetId, draftRoot: input?.context?.document_draft_root || null });
        if (event.hook_event_name === 'SubagentStop') {
          const known = events.find((e) => e.event === 'SubagentStart' && e.agent_id === event.agent_id)?.technology_claims;
          const checked = search.searchRecordCheck({ section: record.section_result?.section, claims, known, transcriptPath: event.agent_transcript_path });
          if (checked) Object.assign(record, { unsearched_terms: checked.terms, unread_quotes: checked.quotes });
          if (checked && checked.terms.length + checked.quotes.length && events.filter((e) => e.event === 'SearchTermsSentBack' && e.agent_id === event.agent_id).length < search.MAX_SEARCH_SEND_BACKS) searchBlock = search.searchSendBack(checked);
        } else {
          record.technology_claims = claims;
          const assignment = mod.interfaceSectionAssignment({ planSetId, input, events, executionId, root });
          record.interface_sections = assignment.sections.map((s) => s.section);
          reviewerContext = mod.interfaceSectionAssignmentText(assignment);
          reviewerContext += `\n${await mod.interfaceFixText({ root, planSetId, executionId, events, draftRoot: input?.context?.document_draft_root || null })}`;
        }
      }
    } catch (error) { record.interface_section_error = String(error?.message || error).slice(0, 300); }
  }
  if (event.agent_type === 'plan_ticket_reviewer' && event.hook_event_name === 'SubagentStart') {
    // Harness hands the ticket reviewer its share of the pending tickets. Never breaks the hook.
    try {
      const root = typeof event.cwd === 'string' ? event.cwd : process.cwd();
      const { findExecutionInput } = await import('../../.harness/src/workflow/execution-input.mjs');
      const { input } = await findExecutionInput(root, executionId);
      const { planSetIdOf } = await import('../../.harness/src/workflow/execution-input.mjs');
      const planSetId = await planSetIdOf(input);
      if (planSetId) {
        const { snapshotPlanSet } = await import('../../.harness/src/workflow/plan-review.mjs');
        const { startPlanTicketReview } = await import('../../.harness/src/workflow/plan-ticket-review.mjs');
        const started = await startPlanTicketReview({ root, session, executionId, planSetId, agentId: event.agent_id, snapshotPlanSet });
        Object.assign(record, started.fields, { plan_set_id: planSetId });
        reviewerContext = started.context;
      }
    } catch (error) { record.plan_ticket_error = String(error?.message || error).slice(0, 300); }
  }
  if (event.agent_type === 'plan_ticket_reviewer' && event.hook_event_name === 'SubagentStop') {
    try {
      const root = typeof event.cwd === 'string' ? event.cwd : process.cwd();
      const start = (await readFile(path, 'utf8').catch(() => '')).split('\n').filter(Boolean).map((line) => { try { return JSON.parse(line); } catch { return null; } })
        .find((e) => e?.event === 'SubagentStart' && e.agent_id === event.agent_id && e.plan_ticket_shard);
      if (start && !(await forkedTranscript(event.agent_transcript_path))) {
        const { recordPlanTicketReview } = await import('../../.harness/src/workflow/plan-ticket-review.mjs');
        record.ticket_review_recorded = await recordPlanTicketReview({ root, planSetId: start.plan_set_id, executionId, start, resultText: replyText, agentId: event.agent_id });
      }
    } catch (error) { record.ticket_review_recorded = false; record.plan_ticket_error = String(error?.message || error).slice(0, 300); }
  }
  if (HELPER_RESULT_TYPES.has(event.agent_type) && event.hook_event_name === 'SubagentStart' && record.denied !== true) {
    try {
      const assigned = await assignHelperResult({ session, executionId, agentId: event.agent_id, agentType: event.agent_type });
      record.result_path = assigned.relative;
    if (event.agent_type === 'requirements_gap_reviewer') {
      const { reopenGap, reopenGapContext } = await import('../../.harness/src/workflow/requirements-document-gate.mjs');
      const gap = await reopenGap({ root: typeof event.cwd === 'string' ? event.cwd : process.cwd(), executionId });
      if (gap) reviewerContext = [reopenGapContext(gap), reviewerContext].filter(Boolean).join('\n\n');
    }
      // Where and how to answer comes first: the end of a long start context is only in a file, and reviewers that skipped it lost their result.
      let resultNote = assigned.context;
      if (record.agent_type === 'tactical_contract_reviewer' && record.review_mode === 'design' && record.required_ids) {
        // Every slot to judge is written ahead; if that fails the reviewer writes the whole file as before.
        try {
          const { reviewResultTemplate, reviewTemplateInstruction } = await import('../../.harness/src/workflow/tactical-contract-review.mjs');
          const template = reviewResultTemplate(record);
          await writeFile(assigned.absolute, template, { mode: 0o600, flag: 'wx' });
          record.result_template = createHash('sha256').update(template).digest('hex');
          resultNote += `\n${reviewTemplateInstruction(assigned.absolute)}`;
        } catch (error) { record.result_template_error = String(error?.message || error).slice(0, 300); }
      }
      if (record.agent_type === 'design_consistency_reviewer' && record.rule_ids?.length && record.rule_statements) {
        try {
          const template = (await import('../../.harness/src/workflow/design-rule-check.mjs')).ruleResultTemplate(record);
          await writeFile(assigned.absolute, template, { mode: 0o600, flag: 'wx' });
          record.result_template = createHash('sha256').update(template).digest('hex');
          resultNote += `\nThe result file ${assigned.absolute} already holds every rule and statement key as an empty slot. Fill the slots in that file and add any conflicts to "conflicts"; do not drop or rename a slot.`;
        } catch (error) { record.result_template_error = String(error?.message || error).slice(0, 300); }
      }
      reviewerContext = [resultNote, reviewerContext].filter(Boolean).join('\n\n');
    } catch (error) { record.result_path_error = String(error?.message || error).slice(0, 300); }
  }
  // Each reviewer profile that a stage runs inside its own review loop has one review-history scope.
  const reviewScopes = { spec_adversarial_reviewer: (id) => `spec-${id}-architecture`, plan_reviewer: (id) => `plan-${id}`, contract_reviewer: (id) => `contracts-${id}` };
  if (Object.hasOwn(reviewScopes, event.agent_type)) {
    const ticketId = process.env.HARNESS_REVIEW_TICKET_ID;
    const executionId = process.env.HARNESS_REVIEW_EXECUTION_ID || native?.executionId;
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(ticketId || '') || !/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(executionId || '')) throw new Error('Canonical review ticket or execution is unavailable');
    const scope = reviewScopes[event.agent_type](ticketId);
    record.review_scope = scope;
    let attempt = null;
    try { attempt = await inspectActiveReviewAttempt({ root: process.cwd(), scope }); }
    catch { attempt = null; }
    // A reviewer started outside an admitted attempt, or forked from the author's conversation, is
    // recorded as such and never bound; completion gates reject stages that used one.
    const forked = await forkedTranscript(event.agent_transcript_path);
    if (!attempt || forked) {
      record.admitted = false;
      if (forked) record.forked = true;
    } else if (event.hook_event_name === 'SubagentStart') {
      // The plan review snapshot is taken when its reviewer starts, so edits made after `begin` are reviewed, not aborted.
      if (scope.startsWith('plan-') && !attempt.native_review?.agent_id) {
        const { captureReviewSnapshotAtLaunch } = await import(new URL('../../.harness/src/workflow/plan-review.mjs', import.meta.url).href);
        try { const captured = await captureReviewSnapshotAtLaunch({ root: process.cwd(), planSetId: ticketId }); if (captured.refreshed) record.snapshot_captured_at_launch = captured.changed_paths; }
        catch (error) { record.snapshot_capture_error = error.message; }
      }
      // Claude Code claims the attempt before dispatch (PreToolUse admission); Codex has no such hook, so claim here.
      if (!attempt.native_review) await updateReviewAttempt({ root: process.cwd(), scope, action: 'claim', attemptId: attempt.attempt_id, reviewerId: event.agent_id, nativeAgentId: event.agent_id, parentSessionId: event.session_id, executionId });
      else if (attempt.native_review.parent_session_id !== event.session_id || attempt.native_review.execution_id !== executionId) throw new Error('Native reviewer session or execution does not match the admitted caller');
      await updateReviewAttempt({ root: process.cwd(), scope, action: 'bind-native', attemptId: attempt.attempt_id, nativeAgentId: event.agent_id, parentSessionId: event.session_id, transcriptPath: event.agent_transcript_path });
      record.review_attempt_id = attempt.attempt_id;
    } else if (attempt.native_review?.agent_id === event.agent_id) {
      const nativeReview = JSON.parse(finalMessage(event) || 'null');
      if (!nativeReview || Object.keys(nativeReview).sort().join(',') !== 'findings,verdict' || !['pass', 'revise', 'reject', 'blocked', 'incomplete'].includes(nativeReview.verdict) || !Array.isArray(nativeReview.findings)) throw new Error('Native reviewer final message must be exactly one JSON object with verdict and findings');
      await updateReviewAttempt({ root: process.cwd(), scope, action: 'stop-native', attemptId: attempt.attempt_id, nativeAgentId: event.agent_id, parentSessionId: event.session_id, nativeResult: finalMessage(event), nativeReview });
      record.review_attempt_id = attempt.attempt_id;
    } else if (attempt.native_review) throw new Error('Native reviewer event does not match the claimed reviewer');
    else record.admitted = false;
  }
  if (event.agent_type === 'requirements_gap_reviewer' && event.hook_event_name === 'SubagentStop') {
    // Content fingerprints of the draft and answers at the reviewer's stop: the gate reuses a review for a BIZ whose content did not change.
    const { reviewerStopExtras } = await import('../../.harness/src/workflow/requirements-document-gate.mjs');
    Object.assign(record, await reviewerStopExtras({ root: typeof event.cwd === 'string' ? event.cwd : process.cwd(), executionId }));
  }
  await appendFile(path, `${JSON.stringify(record)}\n`, { flag: 'a', mode: 0o600 });
  if (record.event === 'SubagentStart' && record.result_path) {
    // Codex write-guard events carry only the helper's thread id; this index lets the guard find its result file without scanning.
    try {
      const indexPath = join(session, 'runtime/helper-threads.json');
      let index = {};
      try { index = JSON.parse(await readFile(indexPath, 'utf8')) || {}; } catch { /* first helper */ }
      index[event.agent_id] = { agent_type: event.agent_type, result_path: record.result_path, execution_id: executionId };
      const temporary = `${indexPath}.${process.pid}.tmp`;
      await writeFile(temporary, `${JSON.stringify(index)}\n`, { mode: 0o600 });
      await rename(temporary, indexPath);
    } catch { /* the guard falls back to scanning subagents.jsonl */ }
  }
  // A ticket implementer that ends its turn with an item of its ticket missing is sent back at once (ticket-stop-check.mjs).
  // After the record: a check the hook timeout kills once left five reports unrecorded, and integration read an older one.
  let stopBlock = designStopBlock || searchBlock;
  if (searchBlock) await appendFile(path, `${JSON.stringify({ event: 'SearchTermsSentBack', agent_id: record.agent_id, agent_type: record.agent_type, terms: record.unsearched_terms, quotes: record.unread_quotes, recorded_at: new Date().toISOString() })}\n`, { flag: 'a', mode: 0o600 });
  if (record.agent_type === 'ticket_implementer' && record.event === 'SubagentStop') {
    try {
      const { ticketStopCheck } = await import('../../.harness/src/workflow/ticket-stop-check.mjs');
      const workspace = basename(session) === '.io' ? dirname(session) : (typeof event.cwd === 'string' ? event.cwd : process.cwd());
      stopBlock = (await ticketStopCheck({ root: workspace, executionId, directory: join(session, 'runtime/executions', executionId), result: record.result }))?.block || null;
    } catch { /* the check never breaks the hook */ }
    if (stopBlock) await appendFile(path, `${JSON.stringify({ event: 'TicketSentBack', agent_id: record.agent_id, agent_type: record.agent_type, recorded_at: new Date().toISOString() })}\n`, { flag: 'a', mode: 0o600 });
  }
  if (!stopBlock && record.agent_type === 'tactical_contract_reviewer' && record.event === 'SubagentStop') {
    // A checked_paths reviewer whose reply is invalid or leaves ok ids unproven is sent back in place, at most twice. Never breaks the hook.
    try {
      const events = (await readFile(path, 'utf8')).split('\n').filter(Boolean).map((line) => JSON.parse(line));
      const start = events.findLast((e) => e.agent_type === record.agent_type && e.event === 'SubagentStart' && e.agent_id === record.agent_id);
      if (start?.range_bundle_digest && start.denied !== true) {
        const range = await import('../../.harness/src/workflow/range-review.mjs');
        const { MAX_REVIEW_SEND_BACKS } = await import('../../.harness/src/workflow/tactical-contract-review.mjs');
        const workspace = basename(session) === '.io' ? dirname(session) : (typeof event.cwd === 'string' ? event.cwd : process.cwd());
        const checked = range.checkRangeReview({ root: workspace, start, stop: record });
        const cov = range.rangeCoverageOf({ transcriptPath: event.agent_transcript_path, bundlePath: start.range_bundle_path, total: start.range_bundle_lines, tocLines: start.range_bundle_toc_lines || 0 });
        const reason = checked.problem ? (checked.reason === 'UNVERIFIED' ? null : checked.problem) : (!cov.unknown && cov.gaps.length ? range.coverageSendBack({ gaps: cov.gaps, bundlePath: start.range_bundle_path, chunks: cov.chunks, truncated: cov.truncated }) : null);
        let status = cov.unknown ? 'unknown' : cov.unmeasured ? 'unmeasured' : 'complete';
        if (reason) {
          const countPath = join(session, 'runtime/executions', executionId, 'reviewer-send-backs.json');
          const counts = (() => { try { return JSON.parse(readFileSync(countPath, 'utf8')) || {}; } catch { return {}; } })();
          if ((counts[record.agent_id] || 0) < MAX_REVIEW_SEND_BACKS) {
            counts[record.agent_id] = (counts[record.agent_id] || 0) + 1;
            await writeFile(countPath, `${JSON.stringify(counts, null, 2)}\n`, { mode: 0o600 });
            stopBlock = reason;
          } else if (!cov.unknown && cov.gaps.length) status = 'gap';
        }
        if (!stopBlock) await appendFile(path, `${JSON.stringify({ event: 'RangeCoverage', agent_type: 'range_review_coverage', agent_id: record.agent_id, coverage: status, gaps: cov.gaps || [], recorded_at: new Date().toISOString() })}\n`, { flag: 'a', mode: 0o600 });
      } else if (start?.checked_paths === true && start.denied !== true) {
        const { reviewerSendBack, MAX_REVIEW_SEND_BACKS } = await import('../../.harness/src/workflow/tactical-contract-review.mjs');
        const workspace = basename(session) === '.io' ? dirname(session) : (typeof event.cwd === 'string' ? event.cwd : process.cwd());
        const replyReason = helperReply && helperResultSendBackReason(helperReply);
        // With a readable result, an oversize message and the review problems go back together.
        const reviewReason = replyReason && helperReply.status !== 'ok' ? null : await reviewerSendBack({ root: workspace, executionId, start, stop: record });
        const reason = [replyReason, reviewReason].filter(Boolean).join('\n') || null;
        if (reason) {
          const countPath = join(session, 'runtime/executions', executionId, 'reviewer-send-backs.json');
          const counts = (() => { try { return JSON.parse(readFileSync(countPath, 'utf8')) || {}; } catch { return {}; } })();
          if ((counts[record.agent_id] || 0) < MAX_REVIEW_SEND_BACKS) {
            counts[record.agent_id] = (counts[record.agent_id] || 0) + 1;
            await writeFile(countPath, `${JSON.stringify(counts, null, 2)}\n`, { mode: 0o600 });
            stopBlock = reason;
          }
        }
      }
    } catch { /* the check never breaks the hook */ }
  }
  if (stopBlock) await new Promise((resolve) => process.stdout.write(`${JSON.stringify({ decision: 'block', reason: stopBlock })}\n`, resolve));
  if (record.agent_type === 'tactical_contract_reviewer' && record.event === 'SubagentStop') {
    // Remember a valid review now, so a re-review in the same execution is incremental. It never breaks the hook.
    try {
      const events = (await readFile(path, 'utf8')).split('\n').filter(Boolean).map((line) => JSON.parse(line));
      const start = events.findLast((e) => e.agent_type === record.agent_type && e.event === 'SubagentStart' && e.agent_id === record.agent_id);
      if (!start || start.denied === true) throw new Error('denied or unmatched reviewer stop');
      const { recordTacticalReviewOnStop } = await import('../../.harness/src/workflow/tactical-contract-review.mjs');
      await recordTacticalReviewOnStop({ root: typeof event.cwd === 'string' ? event.cwd : process.cwd(), executionId, start, stop: record });
    } catch {}
  }
  // The last reviewer of the first tactical-design round to stop closes that round while its text is still the reviewed one.
  if (record.event === 'SubagentStop' && !stopBlock && !designStopBlock && ['tactical_contract_reviewer', 'design_consistency_reviewer'].includes(record.agent_type)) {
    try {
      const root = typeof event.cwd === 'string' ? event.cwd : process.cwd();
      const { findExecutionInput, planSetIdOf } = await import('../../.harness/src/workflow/execution-input.mjs');
      const { input } = await findExecutionInput(root, executionId);
      if (input.skill === 'tactical-design' && input.context?.tactical_contract_review_ledger === true) await (await import('../../.harness/src/workflow/design-review-ledger.mjs')).ensureDesignLedger({ root, planSetId: await planSetIdOf(input), executionId });
    } catch { /* the gate closes the round later */ }
  }
  // Every reviewer that was given work also reads what the user decided, so that a decision is not reported as a defect.
  if (reviewerContext && !record.denied && !/^No(thing is assigned| review| rule)/.test(reviewerContext) && /_reviewer$/.test(event.agent_type)) {
    const { userDecisionsBlock } = await import('../../.harness/src/workflow/user-decisions.mjs');
    reviewerContext = [reviewerContext, await userDecisionsBlock({ session, executionId })].filter(Boolean).join('\n\n');
  }
  if (reviewerContext) {
    // Over about 10 KB Claude Code shows the agent only a preview of this context; keep the rest in a file with its exact Reads.
    const { fitStartContext } = await import('../../.harness/src/workflow/start-context.mjs');
    const context = fitStartContext(reviewerContext, { dir: join(session, 'runtime/executions', executionId, 'start-context'), agentId: event.agent_id, agentType: event.agent_type });
    await new Promise((resolve) => process.stdout.write(`${JSON.stringify({ hookSpecificOutput: { hookEventName: 'SubagentStart', additionalContext: context } })}\n`, resolve));
  }
} catch (error) {
  // A failed attempt must not block a later valid delivery of the same event.
  if (claimedMarker) await rm(claimedMarker, { force: true });
  process.stderr.write(`${error.message}\n`);
  process.exitCode = 1;
}
