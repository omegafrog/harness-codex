#!/usr/bin/env node
// Current workflow: worktree, plan set, stage states, plans with their Issues, and the latest
// result of each stage. Use it instead of reading worktree.json, state.json or result files one by one.
//   node .harness/scripts/harness-context.mjs [--root DIR | --worktree-ref FILE] [--entry] [--verbose]
// By default finished stages are one short entry and empty fields are left out; --verbose prints everything, indented.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
const { resolveCommandContext, orchestratorState, lastOrchestratorTurn } = await import(new URL('../../.harness/src/workflow/cli-context.mjs', import.meta.url).href);
const { recheckRequirementsBeforeApproval, requirementsDefaults: requirementsDefaultsOf } = await import(new URL('../../.harness/src/workflow/requirements-document-gate.mjs', import.meta.url).href);
const { compactContext, shownChanges, continuesWithoutApproval, extractVerbose, finishNext, foreignRunningStage, priorRequirementsApproval, carriedRequirementsApproval, launchCommand, takeoverStep, withDispatchHint } = await import(new URL('../../.harness/src/workflow/stage-cli.mjs', import.meta.url).href);
const { designApprovalTarget, designTargetBlocker, isSupersededRevision } = await import(new URL('../../.harness/src/workflow/worktree-stages.mjs', import.meta.url).href);
const { staleStages } = await import(new URL('../../.harness/src/workflow/stage-reopen.mjs', import.meta.url).href);
const { orchestratorCapabilities } = await import(new URL('../../.harness/src/workflow/orchestrator-capabilities.mjs', import.meta.url).href);
const read = (path) => { try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return null; } };
if (['--help', '-h'].includes(process.argv[2])) { process.stdout.write('Usage: node .harness/scripts/harness-context.mjs [--entry | --root DIR | --worktree-ref FILE] [--verbose]\n  --entry: main orchestrator entry routing (provider, session_id, decision_hint, capabilities, next). Read-only.\n'); process.exit(0); }
try {
  const entryMode = process.argv.includes('--entry');
  const { args, verbose } = extractVerbose(process.argv.slice(2).filter((arg) => arg !== '--entry'));
  if (args.length && (entryMode || !['--root', '--worktree-ref'].includes(args[0]) || !args[1] || args.length > 2)) throw new Error('Usage: harness-context.mjs [--entry | --root DIR | --worktree-ref FILE] [--verbose]');
  if (entryMode && process.env.HARNESS_STAGE_EXECUTION_ID) throw new Error('Workflow entry requires the main orchestrator session');
  const output = (value) => process.stdout.write(`${JSON.stringify(value, null, verbose ? 2 : undefined)}\n`);
  const ctx = resolveCommandContext(args[0] === '--worktree-ref' ? { worktreeRef: args[1] } : { root: args[1] });
  let routing = null;
  if (entryMode) {
    const startup = await import(new URL('../../.harness/src/workflow/startup-state.mjs', import.meta.url));
    const { runtimeAgentProvider } = await import(new URL('../../.harness/src/workflow/agent-config.mjs', import.meta.url));
    const provider = runtimeAgentProvider() || 'codex';
    let sessionId = null;
    if (provider === 'codex' && process.env.CODEX_THREAD_ID) {
      const { findRollout } = await import(new URL('../../.codex/harness/providers/codex.mjs', import.meta.url));
      const { readRolloutMetadata } = await import(new URL('../../.harness/src/workflow/native-context.mjs', import.meta.url));
      const { realpath } = await import('node:fs/promises');
      const transcript = await findRollout(join(process.env.CODEX_HOME || join(process.env.HOME || '', '.codex'), 'sessions'), process.env.CODEX_THREAD_ID);
      const metadata = transcript && await readRolloutMetadata(transcript);
      let cwd = metadata?.cwd;
      if (transcript && metadata?.id === process.env.CODEX_THREAD_ID && !metadata.parent_thread_id && !metadata.source?.subagent) {
        const lines = (await (await import('node:fs/promises')).readFile(transcript, 'utf8')).split('\n');
        for (const line of lines) { try { const row = JSON.parse(line); if (row.type === 'turn_context' && typeof row.payload?.cwd === 'string') cwd = row.payload.cwd; } catch { /* Ignore incomplete final line. */ } }
        // A user can explicitly resume a registered workflow from another conversation.
        // The command is still run in the target worktree; the transcript proves the
        // caller's identity independently of where that conversation was opened.
        if (cwd === await realpath(ctx.root) || ctx.worktree_ref) sessionId = metadata.id;
      }
    }
    if (provider === 'claude-code') sessionId = await startup.currentClaudeSession(ctx.root);
    let observed;
    try { observed = await startup.inspectStartupState({ workspaceRoot: ctx.root, sessionId, provider }); }
    catch (error) {
      try { execFileSync('git', ['rev-parse', '--git-dir'], { cwd: ctx.root, stdio: 'ignore' }); observed = { decision_hint: 'inspect_required', issues: [{ reason: error.message }] }; }
      catch { observed = { decision_hint: 'setup_candidate', issues: [], matching_workflow_count: 0 }; }
    }
    const target = startup.orchestratorInputTarget(observed);
    observed.input_worktree_ref = target?.record_path || null;
    observed.input_routing = target ? 'local' : 'unbound';
    if (target && ctx.is_linked_worktree && sessionId) {
      const { rebindWorkflowController } = await import(new URL('../../.harness/src/workflow/execution-state.mjs', import.meta.url));
      await rebindWorkflowController({ root: ctx.root, caller: { provider, sessionId } });
    }
    if (['compose_candidate', 'worktree_choice_required'].includes(observed.decision_hint)) {
      const { inspectSetupConfiguration } = await import(new URL('../../.harness/src/workflow/project-readiness.mjs', import.meta.url));
      observed.setup_configuration = await inspectSetupConfiguration({ workspace_root: ctx.root, provider });
      if (observed.setup_configuration.status === 'setup_required' && observed.decision_hint === 'compose_candidate') observed.decision_hint = 'setup_candidate';
    }
    const progress = await startup.refreshWorkflowProgress(observed, 'entry');
    const candidates = provider === 'claude-code' ? ['.claude/skills/orchestrator/SKILL.md', '.codex/skills/orchestrator/SKILL.md'] : ['.codex/skills/orchestrator/SKILL.md'];
    const orchestrator = candidates.map((path) => join(ctx.root, path)).find(existsSync) || join(ctx.root, candidates[0]);
    const composer = join(ctx.root, '.harness/internal-skills/workflow-compose/GUIDE.md');
    // A runner ask left pending by `harness.mjs next` on the primary checkout (next-pending.json) is what the user's turn answers:
    // it outranks unrelated inspect_required issues, which stay listed.
    const pending = read(join(observed.primary_workspace_root || ctx.root, '.io/runtime/orchestrator/next-pending.json'));
    const pendingAsk = pending && typeof pending === 'object' ? {
      ...(pending.code ? { code: pending.code } : {}), ...(pending.stage_id ? { stage_id: pending.stage_id } : {}), ...(pending.request ? { request: pending.request } : {}),
      questions: (pending.questions || []).map((question) => ({ id: question.question_id ?? question.id, title: question.title, options: (question.options || []).map((option) => option.label ?? option.id) })),
    } : null;
    routing = {
      ...(pendingAsk ? { pending_ask: pendingAsk } : {}),
      provider, session_id: sessionId, session_verified: Boolean(sessionId),
      workspace_root: ctx.root, primary_workspace_root: observed.primary_workspace_root, worktree_ref: ctx.worktree_ref, decision_hint: observed.decision_hint,
      current_stage: progress?.current_stage || null, workflow_status: progress?.status || null,
      next: pendingAsk
        ? "If this turn answers pending_ask, pass it verbatim with `node .harness/scripts/harness.mjs next --request '<user message>'` from the primary checkout. An option/status question or timing-only change is not a reply; leave pending_ask open."
        : startup.startupProcedure({ observed, progress, orchestrator, composer, provider }),
      ...(observed.linked_worktrees?.length ? { linked_worktrees: observed.linked_worktrees } : {}),
      ...(observed.worktree_candidates?.length ? { candidates: observed.worktree_candidates, omitted_candidates: observed.omitted_worktree_candidate_count || undefined } : {}),
      ...(observed.issues?.length ? { issues: observed.issues } : {}),
      ...(observed.setup_configuration?.violations?.length ? { setup_violations: observed.setup_configuration.violations } : {}),
    };
  }
  // The primary checkout exposes active worktree paths so the user can change directories, not route commands.
  let worktrees = {};
  if (!ctx.worktree_ref && !entryMode) {
    const { inspectStartupState } = await import(new URL('../../.harness/src/workflow/startup-state.mjs', import.meta.url));
    const observed = await inspectStartupState({ workspaceRoot: ctx.root, sessionId: process.env.CODEX_THREAD_ID || null, provider: process.env.HARNESS_PROVIDER_ID || 'codex' });
    worktrees = { session_worktrees: observed.session_worktrees, workflows: observed.matching_workflows, worktree_candidates: observed.worktree_candidates, issues: observed.issues, decision_hint: observed.decision_hint, omitted_workflow_count: observed.omitted_workflow_count, omitted_worktree_candidate_count: observed.omitted_worktree_candidate_count };
  }
  let state = orchestratorState(ctx.root);
  let recoveryNext = null;
  const stageId = state?.current_stage;
  const entry = state?.stages?.[stageId];
  const { callerConversation, defaultRecoveryProvider } = await import(new URL('../../.harness/src/providers/workflow-recovery.mjs', import.meta.url));
  const { runtimeAgentProvider } = await import(new URL('../../.harness/src/workflow/agent-config.mjs', import.meta.url));
  const callerProvider = routing?.provider || runtimeAgentProvider() || defaultRecoveryProvider;
  const callerSessionId = routing?.session_id || (await callerConversation(ctx.root, process.env, callerProvider).catch(() => null))?.sessionId;
  const foreign = foreignRunningStage(state, { provider: callerProvider, sessionId: callerSessionId });
  // The stage input retains its original session even after ownership moves.
  // Leave native worker reconciliation to `next` so a valid current owner is not
  // rejected by a recovery command bound to that earlier session.
  // A Claude Code worker that ended on an API error (usage limit, overload) left its stage running: dispatching the stage again is enough.
  if (state?.orchestrator_provider !== 'codex' && stageId && entry?.status === 'running' && entry.native_managed && !entry.result_ref) {
    const dispatch = await import(new URL('../../.harness/src/workflow/claude-stage-dispatch.mjs', import.meta.url).href);
    const currentSession = routing?.session_id ?? await (await import(new URL('../../.harness/src/workflow/startup-state.mjs', import.meta.url))).currentClaudeSession(ctx.root).catch(() => null);
    if (!recoveryNext && !foreign && dispatch.deadWorkerOfStage({ root: ctx.root, state, stage: stageId, currentSessionId: currentSession })?.usage_limit) recoveryNext = `${stageId}: its worker stopped on a usage limit. When the limit has reset, run node .harness/scripts/harness.mjs next: it continues the same worker (kind resume). Do not fail the execution or start a new worker.`
    else if (!recoveryNext && !foreign && dispatch.deadWorkerOfStage({ root: ctx.root, state, stage: stageId, currentSessionId: currentSession })) recoveryNext = `${stageId}: run node .harness/scripts/harness.mjs next and follow its kind; next recovers this stage itself (ADR-016 D10). Do not fail, dispatch or inspect anything first.`;
    // A worker that Claude Code ran in the background already finished: Harness recorded its result, and the completion notice carries only the raw JSON.
    const recorded = recoveryNext ? null : dispatch.recordedEnvelopeOfStage({ root: ctx.root, state, stage: stageId });
    if (recorded) {
      recoveryNext = `${stageId}: run node .harness/scripts/harness.mjs next and follow its kind; next recovers this stage itself (ADR-016 D10). Do not fail, dispatch or inspect anything first.`;
    }
  }
  const staleOrder = staleStages(state);
  const awaitingApproval = stageId === 'requirements' && ctx.plan_set_id && existsSync(join(ctx.root, 'docs/specs', ctx.plan_set_id, 'requirements.md'));
  const awaitingDesign = Boolean(ctx.plan_set_id && designApprovalTarget(state?.stages, stageId));
  const designBlocker = awaitingDesign ? designTargetBlocker(state?.stages, stageId) : null;
  // A fixed document that today's rules would refuse is reopened, not offered for approval.
  const requirementsRecheck = awaitingApproval && entry?.status === 'completed' ? recheckRequirementsBeforeApproval({ root: ctx.root, state }) : null;
  const requirementsDefaults = awaitingApproval && entry?.status === 'completed' ? requirementsDefaultsOf({ root: ctx.root, planSetId: ctx.plan_set_id }) : [];
  const revalidationNext = entry?.status === 'completed' && entry.code === 'OK' && (staleOrder.length || awaitingApproval || awaitingDesign || (state?.status === 'waiting' && !continuesWithoutApproval(stageId)))
    ? finishNext({ status: entry.status, code: entry.code, stageId, executionId: entry.execution_id, staleOrder, requirementsPresent: Boolean(awaitingApproval), requirementsRecheck, requirementsDefaults, priorApprovalAt: priorRequirementsApproval(state), requirementsApprovalCarried: carriedRequirementsApproval(state), designApprovalNeeded: awaitingDesign, designBlocker, provider: state?.orchestrator_provider || 'codex' })
    : null;
  // An interface already blocked on the frontend-design handoff is resumed from the entry summary: say what to run, not just that it can resume.
  let handoffNext = null;
  if (stageId === 'interface' && entry?.status === 'blocked' && entry.result_ref) {
    const handoff = await import(new URL('../../.harness/src/workflow/frontend-design-handoff.mjs', import.meta.url).href);
    const result = read(join(ctx.root, '.io', entry.result_ref));
    if (handoff.awaitsFrontendDesign({ entry, result }) && !handoff.frontendDesignCompleted(state)) {
      const { stageCall } = await import(new URL('../../.harness/src/workflow/stage-cli.mjs', import.meta.url).href);
      handoffNext = handoff.frontendDesignHandoffNext((stage, extra) => stageCall(state?.orchestrator_provider === 'claude-code' ? 'claude-code' : 'codex', stage, extra));
    }
  }
  const next = recoveryNext || (foreign ? takeoverStep(foreign) : handoffNext || revalidationNext);
  if (entryMode) {
    const resuming = routing.decision_hint === 'resume_candidate' && routing.session_verified;
    output({ ...routing, capabilities: orchestratorCapabilities(ctx.root, state), next: (!routing.pending_ask && resuming && next) || routing.next, ...(resuming && next && requirementsDefaults.unchanged_count ? { defaults_unchanged_count: requirementsDefaults.unchanged_count } : {}), ...(resuming && next && requirementsDefaults.length ? { defaults_ko: requirementsDefaults } : {}) });
  } else {
    const stages = Object.fromEntries(Object.entries(state?.stages || {}).map(([id, stage]) => {
      const result = stage.result_ref ? read(join(ctx.root, '.io', stage.result_ref)) : null;
      return [id, { status: stage.status, code: stage.code || null, execution_id: stage.execution_id, attempts: (stage.attempts || []).length, ...(stage.stale ? { stale: stage.stale } : {}), ...(isSupersededRevision(state.stages, id) ? { superseded_revision: true } : {}), ...(result ? { summary: (result.summary || '').slice(0, stage.status === 'action_required' && /_REVISION_REQUIRED$/.test(stage.code || '') ? 1500 : 400), ...(stage.result_ref ? { result_ref: stage.result_ref } : {}), questions: stage.stale || isSupersededRevision(state.stages, id) ? [] : (result.questions || []).map((q) => ({ question_id: q.question_id, title: q.title })), commit_sha: result.commit_sha || undefined, ...(id === stageId && stage.status === 'completed' && result.artifacts?.length ? { artifacts: result.artifacts.map(({ path }) => path) } : {}) } : {}) }];
    }));
    let planTickets = [];
    try { planTickets = await (await import(new URL('../../.harness/src/tracker/lifecycle.mjs', import.meta.url).href)).listPlanTickets({ workspace_root: ctx.root, plan_set_id: ctx.plan_set_id }); } catch { planTickets = []; }
    // The tickets tactical-code can take next: not completed, every prerequisite completed.
    let readyTickets = [];
    if (ctx.plan_set_id && (await import(new URL('../../.harness/src/workflow/runner-publication.mjs', import.meta.url).href)).publicationDone(state?.stages)) {
      try { readyTickets = (await (await import(new URL('../../.harness/src/workflow/tactical-tickets.mjs', import.meta.url).href)).ticketReadiness({ root: ctx.root, planSetId: ctx.plan_set_id })).filter((ticket) => ticket.ready).map(({ plan_id, depends_on }) => ({ plan_id, depends_on })); } catch { readyTickets = []; }
    }
    const plansDir = ctx.plan_set_id ? join(ctx.root, 'docs/plans', ctx.plan_set_id) : null;
    const plans = plansDir && existsSync(plansDir) ? readdirSync(plansDir).filter((name) => name.endsWith('.md') && name !== 'plans.md').map((name) => name.slice(0, -3)) : [];
    const reviews = Object.fromEntries(plans.map((plan) => [plan, read(join(ctx.root, `.io/runtime/reviews/implementation-${plan}-evidence.json`))]).filter(([, e]) => e).map(([plan, e]) => [plan, { fixed_point: e.review_input?.fixed_point, commit: e.review_input?.implementation_commit_sha, passed: Boolean(e.passed), reviews: (e.reviews || []).map((r) => ({ role: r.role, state: r.state, findings: (r.report?.findings || []).length, ...(r.recurrence ? { recurring: r.recurrence.recurring } : {}) })), ...(e.recurrence?.compared ? { recurring_findings: e.recurrence.recurring, new_findings: e.recurrence.new } : {}) }]));
    const lastTurn = await lastOrchestratorTurn(ctx.root);
    const latestStage = Math.max(0, ...Object.values(state?.stages || {}).map((stage) => Date.parse(stage.updated_at || 0) || 0));
    const context = {
      workspace_root: ctx.root, worktree_ref: ctx.worktree_ref, plan_set_id: ctx.plan_set_id, branch: ctx.record?.branch || null,
      current_stage: state?.current_stage || null, workflow_status: state?.status || null,
      // A stage another (Codex) conversation left running cannot be waited for from this one: the exact way on is here.
      next,
      // The orchestrator's last reply; when it is newer than every stage update it may be a question awaiting the user.
      orchestrator_last_turn: lastTurn ? { at: lastTurn.at, after_latest_stage: Date.parse(lastTurn.at) > latestStage, message: lastTurn.message.slice(0, 4000) } : null,
      stages,
      // Take a plan's ticket from here: Issue numbers do not follow the plan order.
      ...(requirementsDefaults.length ? { defaults_ko: requirementsDefaults } : {}),
      ...(requirementsDefaults.changes?.length ? { changes_ko: shownChanges(requirementsDefaults.changes) } : {}),
      ...(requirementsDefaults.unchanged_count ? { defaults_unchanged_count: requirementsDefaults.unchanged_count } : {}),
      plan_tickets: planTickets,
      ready_tickets: readyTickets,
      plans, implementation_reviews: reviews,
      ...worktrees,
    };
    output(withDispatchHint(verbose ? context : compactContext(context), callerProvider));
  }
} catch (error) { process.stderr.write(`${error.message}\n`); process.exitCode = 1; }
