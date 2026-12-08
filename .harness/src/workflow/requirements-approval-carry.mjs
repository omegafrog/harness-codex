import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { clean, parseBizList, readContextAllocation, rowsOf } from './domain-model-gate.mjs';
import { requirementIdDigests } from './requirements-id-diff.mjs';

// Content of requirements.md that the user approves, normalized by structure only: the digest of every id-led item,
// the BC → BIZ allocation with ranges expanded, and the SD classification rows. Notation (range vs list, order) drops out.
export function requirementsFingerprint(text) {
  if (typeof text !== 'string') return null;
  const ids = Object.fromEntries(Object.entries(requirementIdDigests(text)).sort(([a], [b]) => a.localeCompare(b)));
  const allocation = Object.fromEntries([...readContextAllocation(text).contexts].map(([slug, list]) => [slug, [...list].sort()]).sort(([a], [b]) => a.localeCompare(b)));
  const sd = rowsOf(text, 'SD', '분류', '상태').map((row) => [clean(row.SD), clean(row['분류']), parseBizList(row['포함 업무']).ids.sort(), clean(row['상태'])]).sort((a, b) => a[0].localeCompare(b[0]));
  return { ids, allocation, sd };
}

export const sameFingerprint = (a, b) => Boolean(a && b) && JSON.stringify(a) === JSON.stringify(b);

const git = async (root, ...args) => (await promisify(execFile)('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 })).stdout;
const SHA = /^[0-9a-f]{40}$/;
const PLAN_SET = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

// The commit that holds requirements.md as an earlier bounded-context execution left it, resolved structurally:
// the commit the runner recorded on the attempt, or else the single commit that changed requirements.md while that
// attempt ran (committer time within [started_at, finished_at]; the runner commits before it records finished_at).
// Commit messages are never read. Zero or several candidates resolve to null, and the caller asks for re-approval.
export async function approvedDocumentCommit({ root, attempt, planSetId }) {
  if (!root || !attempt || !PLAN_SET.test(planSetId || '')) return null;
  const path = `docs/specs/${planSetId}/requirements.md`;
  if (SHA.test(attempt.document_commit_sha || '')) return attempt.document_commit_sha;
  const start = Date.parse(attempt.started_at);
  const end = Date.parse(attempt.finished_at);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return null;
  const log = await git(root, 'log', '--format=%H %ct', '--', path).catch(() => '');
  const hits = log.split('\n').map((line) => line.trim().split(' ')).filter(([sha, ct]) => SHA.test(sha || '') && Number(ct) >= Math.floor(start / 1000) && Number(ct) <= Math.ceil(end / 1000));
  return hits.length === 1 ? hits[0][0] : null;
}

async function approvedFingerprint({ root, attempt, planSetId }) {
  if (attempt.requirements_fingerprint) return attempt.requirements_fingerprint;
  const sha = await approvedDocumentCommit({ root, attempt, planSetId });
  if (!sha) return null;
  const text = await git(root, 'show', `${sha}:docs/specs/${planSetId}/requirements.md`).catch(() => null);
  return requirementsFingerprint(text);
}

// On a completed bounded-context run: store the fingerprint and carry the user's approval when the approved attempt's
// fingerprint equals this run's. An approved attempt without a stored fingerprint (recorded before fingerprints existed)
// is fingerprinted from requirements.md in its own commit. Any real change, or an unresolvable commit, drops the carry,
// so the next stage asks for re-approval as before.
export async function carryRequirementsApproval({ root = null, state, entry, text, executionId, planSetId = null, now }) {
  entry.requirements_fingerprint = requirementsFingerprint(text);
  const approvedId = state.stages?.['tactical-design']?.requirements_approval;
  const attempt = approvedId && approvedId !== executionId ? (entry.attempts || []).find((item) => item.execution_id === approvedId) : null;
  const approved = attempt ? await approvedFingerprint({ root, attempt, planSetId }) : null;
  if (approved && sameFingerprint(approved, entry.requirements_fingerprint)) state.requirements_approval_carried = { from_execution: approvedId, to_execution: executionId, basis: 'content_unchanged', at: now };
  else delete state.requirements_approval_carried;
  return state.requirements_approval_carried ?? null;
}
