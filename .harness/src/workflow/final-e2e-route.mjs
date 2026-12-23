import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { E2E_TICKET_ID, e2eScenariosPath, ownerTicketsForScenario, readE2EScenarios } from './e2e-scenarios.mjs';
import { TICKET_BATCH_LIMIT } from './ticket-batch.mjs';
import { addendumDue } from './e2e-addendum.mjs';
import { lastTicketApproved } from './last-ticket-completion.mjs';

// The final E2E route: at the approved last ticket, run e2e-test against HEAD before the workflow completes; a failed run
// goes back to the owning tickets (at most MAX_E2E_ROUNDS per plan set), then the user decides.
export const MAX_E2E_ROUNDS = 3;
export const E2E_CONFIRM = 'E2E_CONFIRM';
export const E2E_FAILED = 'E2E_FAILED';
const RECORD = '.io/runtime/orchestrator/e2e-final.json';
const ROUNDS = '.io/runtime/orchestrator/e2e-correction-rounds.json';
const RETRY_FEEDBACK = 'User chose retry after an environment block; prepare the environment per the GUIDE and run again.';
const RETRY = '.io/runtime/orchestrator/e2e-retry.json';
const FIX = '.io/runtime/orchestrator/e2e-fix.json';
const CONTRACT_FILES = ['.harness/agents/execution.json', '.harness/agents/EXEC.md'];
const CONFIRMED = '.io/runtime/orchestrator/e2e-confirmed.json';
const read = (path) => { try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return null; } };
const write = (path, value) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`); };
const sha = (text) => createHash('sha256').update(text).digest('hex');
const head = (root) => execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
const dirty = (root, file) => { try { return execFileSync('git', ['status', '--porcelain', '--', file], { cwd: root, encoding: 'utf8' }).trim() !== ''; } catch { return false; } };
const names = (value) => (Array.isArray(value) ? value.map((v) => (typeof v === 'string' ? v : v?.name)) : value && typeof value === 'object' ? Object.keys(value) : null);
const ask = (code, summary, choices, extra = {}) => ({ kind: 'ask', stage_id: 'tactical-code', status: 'blocked', code, summary, choices, instruction: `Tell the user in Korean what is asked, then run \`node .harness/scripts/harness.mjs reply --text '<the user's verbatim words>' --intent <chosen option>\` with one of: ${choices.join(', ')}.`, ...extra });

function plansOf(root, planSetId) {
  const dir = join(root, 'docs/plans', planSetId);
  try { return readdirSync(dir).filter((f) => /\.md$/.test(f)).map((f) => ({ id: f.replace(/\.md$/, ''), body: readFileSync(join(dir, f), 'utf8') })); } catch { return []; }
}
function latestFailure(root, since = null) {
  const base = join(root, '.io/runtime/e2e');
  try {
    const runs = readdirSync(base).filter((d) => existsSync(join(base, d, 'failure.json'))).map((d) => ({ d, t: statSync(join(base, d, 'failure.json')).mtimeMs })).filter((r) => since === null || r.t >= since).sort((a, b) => b.t - a.t);
    return runs[0] ? { path: `runtime/e2e/${runs[0].d}/failure.json`, json: read(join(base, runs[0].d, 'failure.json')) } : null;
  } catch { return null; }
}

export function recordE2EConfirmation(root, planSetId) { write(join(root, CONFIRMED), { plan_set_id: planSetId, target_commit: head(root), at: new Date().toISOString() }); }
// The user chose retry at E2E_BLOCKED: the next route launches a fresh e2e-test run instead of re-evaluating the blocked result.
export function markE2ERetry(root, planSetId) { write(join(root, RETRY), { plan_set_id: planSetId, at: new Date().toISOString() }); }
// The user chose fix at E2E_BLOCKED: the next route sends their words plus the blocked evidence to the implementation tickets.
export function markE2EFix(root, planSetId, feedback) { write(join(root, FIX), { plan_set_id: planSetId, feedback: String(feedback ?? ''), at: new Date().toISOString() }); }
// True when the final E2E record belongs to this plan set: a decision the e2e-test runner asks then belongs to the correction.
export function finalE2EActive(root, planSetId) { const record = read(join(root, RECORD)); return Boolean(planSetId && record && record.plan_set_id === planSetId); }
// The user's verbatim words plus each answered question and chosen option, as structured text for the correction.
export function e2eDecisionFeedback(text, questions = [], choices = null) {
  const picked = Array.isArray(choices) ? choices : choices && typeof choices === 'object' ? Object.entries(choices).map(([question_id, v]) => (typeof v === 'string' ? { question_id, option_id: v } : { question_id, ...v })) : [];
  const lines = (questions || []).map((q) => {
    const choice = picked.find((c) => c?.question_id === q.question_id);
    const option = (q.options || []).find((o) => o.id === choice?.option_id);
    return `- question ${q.question_id}: ${q.title ?? q.question ?? ''}\n  chosen: ${option ? `${option.id} (${option.label ?? ''}) consequence: ${option.consequence ?? ''}` : choice?.text ?? choice?.option_id ?? '(none declared)'}`;
  });
  return `${String(text ?? '')}\n\nRunner question decision:\n${lines.join('\n')}`;
}
export function countE2ERound(root, planSetId) { const all = read(join(root, ROUNDS)) || {}, key = `e2e:${planSetId}`; write(join(root, ROUNDS), { ...all, [key]: (all[key] || 0) + 1 }); }
export function resetE2ERounds(root, planSetId) { const all = read(join(root, ROUNDS)) || {}; delete all[`e2e:${planSetId}`]; write(join(root, ROUNDS), all); }

export async function finalE2ERoute({ root, state, planSetId, deps = {} }) {
  const tactical = state?.stages?.['tactical-code'], e2e = state?.stages?.['e2e-test'];
  const onE2E = state?.current_stage === 'e2e-test';
  if (!planSetId || !(state?.current_stage === 'tactical-code' || onE2E) || !lastTicketApproved(tactical)) return null;
  if (!onE2E && ((deps.nextReady || (() => ''))(root, planSetId) || (deps.readyFrontend || (() => []))(root, planSetId).length)) return null;
  if (onE2E && e2e?.status === 'running') return null;
  const doc = await readE2EScenarios(root, planSetId);
  if (!doc && addendumDue({ root, state, planSetId, nextReady: deps.nextReady })) return { kind: 'addendum', planSetId };
  if (!doc) return { kind: 'recover', code: 'E2E_SCENARIOS_MISSING', why: `docs/plans/${planSetId}/e2e-scenarios.json is missing, so the workflow cannot complete without an E2E decision. Reopening to-ticket for it was not automated: published tickets and their approvals would be invalidated.`, next: 'Tell the user in Korean that the plan set has no E2E scenarios; add e2e-scenarios.json and the `e2e` ticket (keeping existing tickets and statuses) through to-ticket, then run `node .harness/scripts/harness.mjs next`.' };
  if (doc.__invalid) return { kind: 'recover', code: 'E2E_SCENARIOS_INVALID', why: `e2e-scenarios.json cannot be read: ${doc.__invalid}`, next: 'Fix the scenarios file, then run `node .harness/scripts/harness.mjs next`.' };
  const target = (deps.head || head)(root);
  const record = read(join(root, RECORD));
  const mine = record && record.plan_set_id === planSetId && record.target_commit === target && record.tactical_execution_id === tactical.execution_id;
  const retry = read(join(root, RETRY))?.plan_set_id === planSetId;
  const fix = read(join(root, FIX));
  // The runner's own question in a final E2E is a decision about how to change the implementation: it is asked as a stage question, and the answer goes to the correction (reply -> markE2EFix).
  const fixMarked = fix?.plan_set_id === planSetId;
  if (onE2E && mine && !retry && !fixMarked && ['waiting', 'action_required'].includes(e2e?.status) && e2e.code === 'USER_DECISION_REQUIRED') return null;
  if (onE2E && mine && !retry) return evaluate({ root, planSetId, doc, e2e, tactical, deps, fix: fixMarked ? fix : null });
  if (mine && !retry && e2e?.status === 'completed' && e2e.code === 'OK') return { kind: 'proceed' };
  return launchRequest({ root, planSetId, doc, state, tactical, target, deps });
}

function launchRequest({ root, planSetId, doc, state, target, tactical, deps }) {
  const execPath = join(root, '.harness/agents/execution.json');
  const manifest = existsSync(execPath) ? readFileSync(execPath, 'utf8') : '';
  const profile = (read(execPath)?.profiles || {})[doc.environment.profile_id];
  const confirmed = read(join(root, CONFIRMED));
  const ok = confirmed?.plan_set_id === planSetId && confirmed.target_commit === target;
  const services = names(profile?.services);
  const mismatch = services && [...services].sort().join() !== [...doc.environment.services].sort().join();
  const changed = (deps.scenariosChanged || ((r, p) => dirty(r, e2eScenariosPath(p))))(root, planSetId);
  if (!ok && (mismatch || changed)) {
    const why = [mismatch ? `실행 프로파일 ${doc.environment.profile_id}의 서비스(${services.join(', ')})가 시나리오 환경(${doc.environment.services.join(', ')})과 다릅니다.` : '', changed ? '계획 승인 이후 e2e-scenarios.json이 바뀌었습니다.' : ''].filter(Boolean).join(' ');
    return ask(E2E_CONFIRM, `최종 E2E를 실행하기 전에 확인이 필요합니다. ${why} 실행할까요, 중단할까요?`, ['run', 'stop'], { plan_set_id: planSetId });
  }
  const publication = state.stages?.['to-ticket']?.publication;
  const answer = deps.approvalAnswer ?? publication?.approval_answer;
  const timeout = profile?.timeout_ms ?? doc.scenarios.reduce((s, x) => s + (x.budget?.timeout_ms || 0), 0);
  const request = { target_commit: target, profile_id: doc.environment.profile_id, scenarios: doc.scenarios.map((s) => s.id),
    use_cases: [...new Set(doc.scenarios.flatMap((s) => s.requirement_ids || []))], timeout_ms: timeout, manifest_path: '.harness/agents/execution.json', manifest_sha256: sha(manifest),
    approval_answer: answer, approval_basis: 'plan' };
  const rel = `runtime/e2e/requests/final-${planSetId}-${target.slice(0, 12)}.json`;
  write(join(root, '.io', rel), request);
  write(join(root, RECORD), { plan_set_id: planSetId, target_commit: target, tactical_execution_id: tactical.execution_id, request_path: rel, requested_at: new Date().toISOString() });
  const retried = existsSync(join(root, RETRY));
  if (retried) { try { unlinkSync(join(root, RETRY)); } catch { /* best effort */ } }
  return { kind: 'launch', stage: 'e2e-test', args: ['--e2e-request', rel, ...(retried ? ['--feedback', RETRY_FEEDBACK] : [])] };
}

function evaluate({ root, planSetId, doc, e2e, deps = {}, fix = null }) {
  if (e2e?.status === 'completed' && e2e.code === 'OK') return { kind: 'proceed' };
  const startedAt = Date.parse(e2e?.started_at);
  // A failure.json older than this run belongs to a previous run; this run produced none.
  const failure = latestFailure(root, Number.isFinite(startedAt) ? startedAt : null);
  const evidence = JSON.stringify(failure?.json ?? e2e?.result ?? e2e ?? {}).slice(0, 4000);
  const items = failure?.json && (failure.json.failures || failure.json.scenarios);
  const failing = Array.isArray(items) ? items.filter((f) => f && !['pass', 'passed'].includes(f.status || f.verdict)) : [];
  const topSuspects = Array.isArray(failure?.json?.suspect_paths) ? failure.json.suspect_paths.filter((p) => typeof p === 'string' && p) : [];
  // A declared product classification with suspect paths is a product defect even when no scenario failed individually.
  const declaredProduct = failure?.json?.classification === 'product' && topSuspects.length > 0;
  if (fix) {
    const synthetic = [...failing.filter((f) => !f.test_defect), { suspect_paths: topSuspects, observed: `${evidence}\n${fix.feedback}` }];
    const out = correctionLaunch({ root, planSetId, doc, product: synthetic, failing, failure, evidence, deps, feedbackHead: `User chose to fix the blocked final E2E. User's words: ${fix.feedback}`, fallbackOwner: E2E_TICKET_ID });
    try { unlinkSync(join(root, FIX)); } catch { /* best effort */ }
    return out;
  }
  const environment = !declaredProduct && (!failure || failure.json?.classification === 'environment' || failure.json?.environment_failure === true || !failing.length);
  if (environment) return ask('E2E_BLOCKED', `최종 E2E가 환경 문제나 차단으로 끝났습니다. 근거: ${evidence.slice(0, 600)} 다시 시도할까요, 고칠까요, 중단할까요? 고치기를 고르면 사용자의 말이 구현 ticket에 보정 요청으로 전달됩니다.`, ['retry', 'fix', 'stop'], { plan_set_id: planSetId, evidence, e2e_blocked: true });
  const product = failing.filter((f) => !(f.test_defect === true || f.classification === 'test_defect' || f.owner === E2E_TICKET_ID));
  if (declaredProduct) product.push({ suspect_paths: topSuspects, observed: evidence });
  const testDefect = failing.length > product.filter((f) => failing.includes(f)).length;
  return correctionLaunch({ root, planSetId, doc, product, failing, failure, evidence, deps, testDefect });
}
// The correction launch shared by a product failure and a user-chosen fix: map suspects to owner tickets, cap the rounds, relaunch tactical-code.
function correctionLaunch({ root, planSetId, doc, product, failing, failure, evidence, deps, feedbackHead = '', testDefect = false, fallbackOwner = null }) {
  const plans = plansOf(root, planSetId);
  const tickets = (deps0(root, planSetId));
  const owners = new Set();
  const hasE2eTicket = (tickets?.tickets ?? []).some((t) => t.id === E2E_TICKET_ID) || plans.some((p) => p.id === E2E_TICKET_ID);
  if (testDefect) owners.add(E2E_TICKET_ID);
  if (product.length) {
    const log = (deps.commitLog || commitLog)(root, planSetId);
    const all = suspectPaths(root, product, deps);
    // execution.json is gitignored, so git history cannot map it; the contract files belong to the `e2e` ticket.
    const contract = all.filter((p) => CONTRACT_FILES.includes(p));
    const suspects = all.filter((p) => !CONTRACT_FILES.includes(p));
    if (contract.length && hasE2eTicket) owners.add(E2E_TICKET_ID);
    const byPath = suspects.length ? ticketsTouching(log, suspects) : [];
    if (byPath.length) for (const o of byPath.slice(0, TICKET_BATCH_LIMIT)) owners.add(o);
    else if (!contract.length) {
      const mapped = new Set();
      for (const f of product) for (const o of ownerTicketsForScenario(doc, f.scenario_id || f.id, plans, tickets)) mapped.add(o);
      for (const o of recentFirst(log, [...mapped]).slice(0, TICKET_BATCH_LIMIT)) owners.add(o);
    }
  }
  if (!owners.size && fallbackOwner && hasE2eTicket) owners.add(fallbackOwner);
  if (!owners.size) owners.add(E2E_TICKET_ID);
  const rounds = read(join(root, ROUNDS)) || {}, key = `e2e:${planSetId}`, count = (rounds[key] || 0) + 1;
  if (count > MAX_E2E_ROUNDS) return ask(E2E_FAILED, `최종 E2E가 ${MAX_E2E_ROUNDS}번 보정한 뒤에도 실패했습니다. 실패 시나리오: ${failing.map((f) => f.scenario_id || f.id).join(', ')}. 다시 시도할까요, 중단할까요?`, ['retry', 'stop'], { plan_set_id: planSetId, evidence });
  // The round is counted by the runner only after the correction actually starts (countE2ERound), never per evaluation.
  const feedback = `${feedbackHead ? `${feedbackHead}\n` : ''}${evidence}\nfailure.json: ${failure?.path ?? '(none)'}`.slice(0, 4000 + 200 + feedbackHead.length);
  return { kind: 'launch', stage: 'tactical-code', args: ['--plan', [...owners].join(','), '--feedback', feedback], round: true };
}
function deps0(root, planSetId) { return read(join(root, 'docs/plans', planSetId, 'tickets.json')); }

// Commits of this plan set, newest first: { ids, files } from `tactical-code: <plan set>/<id>[,<id>]` subjects.
function commitLog(root, planSetId) {
  try {
    const prefix = `tactical-code: ${planSetId}/`;
    const out = execFileSync('git', ['log', '--name-only', '--format=%x01%s', '--fixed-strings', `--grep=${prefix}`], { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    return out.split('\x01').filter(Boolean).map((entry) => {
      const [subject, ...files] = entry.split('\n').filter(Boolean);
      return subject.startsWith(prefix) ? { ids: subject.slice(prefix.length).split(',').map((id) => id.trim()).filter(Boolean), files } : null;
    }).filter(Boolean);
  } catch { return []; }
}
const trackedFiles = (root) => { try { return execFileSync('git', ['ls-files'], { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).split('\n').filter(Boolean); } catch { return []; } };
// (a) suspect_paths the runner recorded; (b) otherwise identifiers in the observed text that equal a tracked file's basename.
function suspectPaths(root, failing, deps) {
  const recorded = failing.flatMap((f) => (Array.isArray(f.suspect_paths) ? f.suspect_paths.filter((p) => typeof p === 'string' && p) : []));
  if (recorded.length) return [...new Set(recorded.map((p) => p.replace(/^\.\//, '')))];
  const text = failing.map((f) => [f.observed, f.evidence, f.detail].map((v) => (typeof v === 'string' ? v : v == null ? '' : JSON.stringify(v))).join('\n')).join('\n');
  const words = new Set(text.match(/[A-Za-z_][A-Za-z0-9_]+/g) || []);
  const found = [];
  for (const file of (deps.trackedFiles || trackedFiles)(root)) {
    const base = file.split('/').pop().replace(/\.[^.]*$/, '');
    if (base.length >= 2 && words.has(base)) found.push(file);
  }
  return found;
}
function ticketsTouching(log, paths) {
  // Each suspect path's newest ticket first, so a cap never drops one of the files; then the rest, newest first.
  const set = new Set(paths), out = [];
  const add = (c) => { for (const id of c.ids) if (id !== E2E_TICKET_ID && !out.includes(id)) out.push(id); };
  for (const path of paths) { const c = log.find((entry) => entry.files.includes(path)); if (c) add(c); }
  for (const c of log) if (c.files.some((f) => set.has(f))) add(c);
  return out;
}
function recentFirst(log, ids) {
  const rank = (id) => { const i = log.findIndex((c) => c.ids.includes(id)); return i < 0 ? Infinity : i; };
  return [...ids].sort((a, b) => rank(a) - rank(b));
}
