// The last tactical-code ticket is done and the user approved its result: nothing is left to launch, so the runner runs the
// workflow completion gate itself instead of asking for the same approval again.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { writeProjectedState } from './state-projection.mjs';
import { completeWorkflow } from './completion.mjs';
import { nextReadyTicketForRunner } from './tickets-json.mjs';
import { readyFrontendTickets } from './frontend-ticket-route.mjs';

export const COMPLETION_FAILED = 'COMPLETION_CHECK_FAILED';
const STAGE = 'tactical-code';
const WORKFLOW = 'tactical-to-code';
// Test seam: tests replace completeWorkflow without touching the module graph.
export const seam = { completeWorkflow };

const stateFile = (root) => join(root, '.io/runtime/orchestrator/state.json');
const workflowFile = (root) => join(root, '.io/runtime/orchestrator/workflow.json');

// The approval of this execution's result with the user's verbatim answer, recorded through the state event log.
export async function recordLastTicketApproval(root, { answer, now = new Date().toISOString() }) {
  for (const file of [workflowFile(root), stateFile(root)]) {
    let raw;
    try { raw = JSON.parse(readFileSync(file, 'utf8')); } catch { continue; }
    const state = raw?.state || raw;
    const entry = state?.stages?.[STAGE];
    if (!entry) continue;
    state.stages[STAGE] = { ...entry, completion_approval: { status: 'approved', execution_id: entry.execution_id, approval_answer: answer, approved_at: now } };
    await writeProjectedState(file, raw, { reason: 'last_ticket_approved' });
    return;
  }
  throw new Error('No orchestrator state with a tactical-code entry was found');
}

export const lastTicketApproved = (entry) => Boolean(entry && !entry.stale && entry.completion_approval?.status === 'approved'
  && entry.completion_approval.execution_id === entry.execution_id);

// The workflow's starting commit: .io/worktree.json records no base, so it is the commit the workflow branch was created at
// (the oldest reflog entry of that branch); failing that, the merge-base with the checkout the worktree returns to.
export function startingCommit(root) {
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  const record = JSON.parse(readFileSync(join(root, '.io/worktree.json'), 'utf8'));
  const sha = (value) => (/^[a-f0-9]{40}$/.test(value || '') ? value : null);
  try { const base = sha(git('reflog', 'show', '--format=%H', record.branch).split('\n').filter(Boolean).pop()); if (base) return { record, base }; } catch { /* no reflog */ }
  const base = sha(git('merge-base', 'HEAD', git('-C', record.source_workspace || record.return_root, 'rev-parse', 'HEAD')));
  if (!base) throw new Error('The workflow starting commit could not be determined');
  return { record, base };
}

const failedChecks = (verdict) => (verdict?.checks || verdict?.results || []).filter((check) => check && check.status && check.status !== 'pass')
  .map((check) => `${check.id || check.rule_id || check.name || 'check'}${check.reason || check.why ? `: ${check.reason || check.why}` : ''}`);

// Returns null when the completion check is not due, else { kind: 'done' | 'ask' | 'recover', ... } for next() to return.
export async function runLastTicketCompletion({ root, state, planSetId, deps = {} }) {
  const entry = state?.stages?.[STAGE];
  if (state?.current_stage !== STAGE || !lastTicketApproved(entry)) return null;
  if (planSetId && ((deps.nextReady || nextReadyTicketForRunner)(root, planSetId) || (deps.readyFrontend || readyFrontendTickets)(root, planSetId).length)) return null;
  try {
    const { record, base } = (deps.start || startingCommit)(root);
    const result = await (deps.completeWorkflow || seam.completeWorkflow)({ workflow_id: WORKFLOW, worktree_id: record.worktree_id, workspace_root: root, base_ref: base, final_workflow: true });
    if (result?.verdict?.status === 'pass') return { kind: 'done', summary: '모든 티켓이 완료되고 워크플로 완료 검사를 통과했습니다.', completion: result.evidence_path };
    const failed = failedChecks(result?.verdict);
    return { kind: 'ask', stage_id: STAGE, status: 'blocked', code: COMPLETION_FAILED, summary: `워크플로 완료 검사가 통과하지 못했습니다.${failed.length ? ` 실패한 검사: ${failed.join('; ')}` : ''}`, questions: [], completion: result?.evidence_path ?? null,
      instruction: 'Tell the user in Korean which completion checks failed. The user chooses: retry the completion check (reply to retry) or stop. Never relaunch tickets automatically.' };
  } catch (error) {
    return { kind: 'recover', code: 'COMPLETION_CHECK_ERROR', why: `The workflow completion check could not run: ${error.message}`, next: 'Report the error; run `node .harness/scripts/harness.mjs next` after the cause is fixed. Do not claim the workflow is done.' };
  }
}
