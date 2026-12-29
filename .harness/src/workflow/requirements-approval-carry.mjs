import { withoutRuleLinks } from './requirements-layout.mjs';
import { execFile } from 'node:child_process';
import { joinRequirements, requirementsReviewPath } from './requirements-review.mjs';
import { approvalText, CONTEXT_MAP } from './strategic-map.mjs';
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { parseBizList } from './domain-model-gate.mjs';
import { rowCells } from './structure-model.mjs';

export const REQUIREMENTS_FINGERPRINT_VERSION = 2;
const SHA256 = /^[0-9a-f]{64}$/;
const table = /^ {0,3}\|.*\|[ \t]*$/;
const alignment = /^:?-+:?$/;
const fenceLine = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const byIdentifier = ([a], [b]) => a < b ? -1 : a > b ? 1 : 0;
const separator = /^[\s,，、]+/;
const sdToken = /^SD-\d{1,6}\b/;
const bizToken = /^BIZ-(\d{1,6})(?:[ \t]*[~～–—][ \t]*(?:BIZ-)?(\d{1,6}))?\b/;

// Only parse complete, unambiguous identifier lists. Avoid the general BIZ parser
// extracting IDs from prose (e.g. “except BIZ-01”) or expanding unbounded ranges.
function allocationTokens(text, includeSd) {
  let pending = text.trim();
  const biz = new Set(), sd = new Set();
  while (pending) {
    const sdMatch = includeSd && sdToken.exec(pending);
    if (sdMatch) { sd.add(sdMatch[0]); pending = pending.slice(sdMatch[0].length); }
    else {
      const match = bizToken.exec(pending);
      if (!match || (match[2] && Number(match[2]) - Number(match[1]) > 512)) return null;
      const parsed = parseBizList(match[0]);
      if (parsed.errors.length || !parsed.ids.length) return null;
      for (const id of parsed.ids) biz.add(id);
      pending = pending.slice(match[0].length);
    }
    if (!pending) break;
    const gap = separator.exec(pending);
    if (!gap) return null;
    pending = pending.slice(gap[0].length);
    if (!pending) return null;
  }
  return biz.size || sd.size ? { biz: [...biz].sort(), sd: [...sd].sort() } : null;
}

function normalizedAllocation(cell, context) {
  const text = cell.replace(/`([^`]+)`/g, '$1').trim();
  const flat = allocationTokens(text, context);
  if (flat || !context) return flat;
  // The official template nests allocations under an SD. Preserve that ownership;
  // BIZ sets may reorder within a group, but switching SD owners is a new decision.
  const groups = new Map();
  let pending = text;
  while (pending) {
    const group = /^(SD-\d{1,6})[ \t]*\(([^()]+)\)/.exec(pending);
    if (!group || groups.has(group[1])) return null;
    const membership = allocationTokens(group[2], false);
    if (!membership) return null;
    groups.set(group[1], membership.biz);
    pending = pending.slice(group[0].length).trim();
    if (!pending) break;
    if (!/^[,，、]\s*\S/.test(pending)) return null;
    pending = pending.slice(1).trim();
  }
  return groups.size ? { by_sd: [...groups].sort(byIdentifier) } : null;
}

function normalizedRows(header, divider, lines) {
  if (new Set(header).size !== header.length || divider.length !== header.length || !divider.every((cell) => alignment.test(cell))) return null;
  const context = ['BC', '포함 SD·BIZ', '책임', '소유 규칙·데이터'].every((column) => header.includes(column));
  const subdomain = ['SD', '포함 업무', '분류', '상태'].every((column) => header.includes(column));
  if (context === subdomain) return null;
  const idAt = header.indexOf(context ? 'BC' : 'SD');
  const allocationAt = header.indexOf(context ? '포함 SD·BIZ' : '포함 업무');
  const rows = new Map();
  for (const line of lines) {
    if (line.includes('\\|')) return null; // ambiguous escape or formatted diagram: keep literal.
    const cells = rowCells(line);
    if (cells.length !== header.length) return null;
    const id = (context ? /^([a-z][a-z0-9-]*)(?=\s|\(|$)/ : /^(SD-\d{1,6})$/).exec(cells[idAt])?.[1];
    const allocation = normalizedAllocation(cells[allocationAt], context);
    if (!id || rows.has(id) || !allocation) return null;
    cells[allocationAt] = allocation;
    rows.set(id, cells);
  }
  return [...rows].sort(byIdentifier).map(([, row]) => row);
}

function canonicalRequirements(text) {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const output = [];
  let fence = null;
  for (let at = 0; at < lines.length; at += 1) {
    const line = lines[at], marker = fenceLine.exec(line);
    if (fence) {
      if (marker?.[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) fence = null;
    } else if (marker) fence = marker[1];
    else if (table.test(line) && table.test(lines[at + 1] ?? '') && !line.includes('\\|')) {
      let end = at + 2;
      while (end < lines.length && table.test(lines[end])) end += 1;
      const canonical = normalizedRows(rowCells(line), rowCells(lines[at + 1]), lines.slice(at + 2, end));
      if (canonical) {
        output.push({ table: [line, lines[at + 1], canonical] });
        at = end - 1;
        continue;
      }
    }
    output.push(line);
  }
  return output;
}

// Approval binds all substantive document content, including ID-less prose, tables, and code.
// Only unambiguous allocation notation and row order in the canonical ownership tables are normalized.
export function requirementsFingerprint(text) {
  text = withoutRuleLinks(text);
  if (typeof text !== 'string') return null;
  return { version: REQUIREMENTS_FINGERPRINT_VERSION, digest: createHash('sha256').update(JSON.stringify(canonicalRequirements(text))).digest('hex') };
}

const validFingerprint = (value) => value?.version === REQUIREMENTS_FINGERPRINT_VERSION && SHA256.test(value.digest || '');
export const sameFingerprint = (a, b) => validFingerprint(a) && validFingerprint(b) && a.digest === b.digest;
export const isCurrentRequirementsCarry = (carry) => carry?.basis === 'content_unchanged' && carry.fingerprint_version === REQUIREMENTS_FINGERPRINT_VERSION;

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
  if (validFingerprint(attempt.requirements_fingerprint)) return attempt.requirements_fingerprint;
  const sha = await approvedDocumentCommit({ root, attempt, planSetId });
  if (!sha) return null;
  const text = await git(root, 'show', `${sha}:docs/specs/${planSetId}/requirements.md`).catch(() => null);
  const review = await git(root, 'show', `${sha}:${requirementsReviewPath(planSetId)}`).catch(() => null);
  const contextMap = await git(root, 'show', `${sha}:${CONTEXT_MAP}`).catch(() => null);
  return requirementsFingerprint(approvalText(joinRequirements(text, review), contextMap, planSetId));
}

// On a completed bounded-context run: store the fingerprint and carry the user's approval when the approved attempt's
// fingerprint equals this run's. An approved attempt without a current fingerprint (including legacy lossy versions)
// is fingerprinted from requirements.md in its own commit. Any real change, or an unresolvable commit, drops the carry,
// so the next stage asks for re-approval as before.
export async function carryRequirementsApproval({ root = null, state, entry, text, executionId, planSetId = null, now }) {
  entry.requirements_fingerprint = requirementsFingerprint(text);
  const approvedId = state.stages?.['tactical-design']?.requirements_approval;
  const attempt = approvedId && approvedId !== executionId ? (entry.attempts || []).find((item) => item.execution_id === approvedId) : null;
  const approved = attempt ? await approvedFingerprint({ root, attempt, planSetId }) : null;
  if (approved && sameFingerprint(approved, entry.requirements_fingerprint)) state.requirements_approval_carried = { from_execution: approvedId, to_execution: executionId, basis: 'content_unchanged', fingerprint_version: REQUIREMENTS_FINGERPRINT_VERSION, at: now };
  else delete state.requirements_approval_carried;
  return state.requirements_approval_carried ?? null;
}
