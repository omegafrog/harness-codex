import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export const FRONTEND_BRIEF = 'frontend-design-brief';
const okDone = (entry) => entry?.status === 'completed' && entry.code === 'OK' && Boolean(entry.result_ref);

// The next stage for the first ready frontend ticket: brief, implementation, visual review, then tactical-code.
// planOf(stageId) returns the plan id of that stage's current execution input (or null). Null when no frontend ticket is ready.
export function frontendTicketRoute({ state, readyFrontend, planOf }) {
  const ticket = readyFrontend?.[0];
  if (!ticket) return null;
  const stages = state?.stages || {};
  if (!okDone(stages[FRONTEND_BRIEF])) return { stageId: FRONTEND_BRIEF, args: [], plan: ticket };
  if (!okDone(stages['frontend-implementation']) || planOf('frontend-implementation') !== ticket) return { stageId: 'frontend-implementation', args: ['--plan', ticket], plan: ticket };
  if (!okDone(stages['frontend-visual-review']) || planOf('frontend-visual-review') !== ticket) return { stageId: 'frontend-visual-review', args: ['--plan', ticket], plan: ticket };
  return { stageId: 'tactical-code', args: ['--plan', ticket], plan: ticket };
}

// Ready tickets whose frontmatter says `frontend: true`, from the same readiness the tactical-code launch gate uses.
export function readyFrontendTickets(root, planSetId) {
  if (!planSetId) return [];
  const moduleUrl = new URL('./tactical-tickets.mjs', import.meta.url).href;
  const script = 'const {ticketReadiness}=await import(process.argv[1]); process.stdout.write(JSON.stringify((await ticketReadiness({root:process.argv[2],planSetId:process.argv[3]})).filter(t=>t.ready).map(t=>t.plan_id)));';
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script, moduleUrl, root, planSetId], { cwd: root, encoding: 'utf8', timeout: 60000 });
  if (child.error || child.status !== 0) throw new Error(`Ticket readiness could not be checked: ${child.error?.message || child.stderr?.trim()}`);
  const ready = JSON.parse(child.stdout);
  return ready.filter((id) => {
    try { return /^frontend:\s*true\s*$/m.test(readFileSync(join(root, 'docs/plans', planSetId, `${id}.md`), 'utf8').match(/^---\n([\s\S]*?)\n---/)?.[1] || ''); } catch { return false; }
  });
}

// A frontend ticket stage that returned blocked / DEPENDENCY_INCOMPLETE: the runner decides, the user is asked last.
// Retry once when the blocked input lacked provider code that exists now; else reopen the design owner the result names; else null.
export const MAX_VISUAL_CORRECTIONS = 3;
export function decideFrontendBlock({ result, blockedHadCode, codeNow, retried, designOwners, canonical = (id) => id, stageId, corrections = 0 }) {
  if (stageId === 'frontend-visual-review') {
    const named = typeof result?.owner_stage === 'string' && result.owner_stage ? canonical(result.owner_stage) : null;
    if (!named || named === 'frontend-implementation') return corrections < MAX_VISUAL_CORRECTIONS ? { kind: 'correct' } : null;
  }
  if (!blockedHadCode && codeNow && !retried) return { kind: 'retry' };
  const owner = typeof result?.owner_stage === 'string' && result.owner_stage ? canonical(result.owner_stage) : null;
  if (owner && (designOwners || []).includes(owner)) return { kind: 'reopen', owner };
  return null;
}
