// What Harness hands a fresh invariant_boundary_decider when it starts, independent of the caller's prompt: the effective
// design documents of the execution (drafts included), the rule ids to decide, and the stage's code research hints.
// A sparse caller prompt then never turns into "inputs were not provided" gaps owned by requirements.
import { codeResearchHints, tacticalContractReviewDocuments } from './tactical-contract-review.mjs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { createHash } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import { sessionOutputPath } from './session-output.mjs';
import { readStageDocument } from './stage-documents.mjs';
import { splitRequirements } from './requirements-review.mjs';
import { documentLocations, locationsText, LOCATIONS_INSTRUCTION } from './id-locations.mjs';

const RULE_ID = /\b(?:BIZ|INV|EX)-\d+\b/g;

export const DECISION_SHARD_SIZE = 20;
const decidable = (ids) => ids.filter((id) => !id.startsWith('BIZ-'));
export const decisionShardCount = (ruleIds) => Math.max(1, Math.ceil(decidable(ruleIds).length / DECISION_SHARD_SIZE));

const sha = (text) => createHash('sha256').update(text).digest('hex');
const indentOf = (line) => line.length - line.trimStart().length;
const HEADING = /^(#{1,6})\s+(.*)$/;
const RULE_ITEM = /^\s*(?:(?:[-*+]|\d+\.|\|)\s*)?(?:\*\*)?(?:AC|INV|EX)-\d+/;
const HISTORY_ITEM = /^\s*(?:[-*+]\s+|#{1,6}\s+)(?:\*\*)?(?:출처\s*[·ㆍ・/]\s*)?변경 이력/;

// Marks a list item (or heading) matched by `starts` together with its deeper-indented (or sub-heading) lines.
function blockLines(lines, starts) {
  const marked = new Set();
  lines.forEach((line, i) => {
    if (!starts.test(line)) return;
    const level = HEADING.exec(line)?.[1].length;
    marked.add(i);
    for (let j = i + 1; j < lines.length; j += 1) {
      const next = HEADING.exec(lines[j])?.[1].length;
      if (level ? next && next <= level : next || (lines[j].trim() && indentOf(lines[j]) <= indentOf(line))) break;
      marked.add(j);
    }
  });
  return marked;
}

// One digest per rule id, over what that rule's decision depends on: the requirements lines stating or mentioning it, the
// text of the BIZ section stating it (without other rules' and AC lines and the change history, so one changed criterion
// only outdates the rules it names), and the domain-model lines mentioning it. Review records and source suffixes are
// removed first, so the combined and the split layout give the same digest and a review-only change outdates nothing.
export function ruleDigests({ requirements, domain, ids }) {
  const req = splitRequirements(String(requirements ?? '').replace(/\r\n/g, '\n')).requirements.split('\n');
  const model = String(domain ?? '').split(/\r?\n/);
  const history = blockLines(req, HISTORY_ITEM);
  const items = blockLines(req, RULE_ITEM);
  const owner = []; let block = null;
  req.forEach((line, i) => {
    const heading = HEADING.exec(line);
    if (heading && block && heading[1].length <= block.level) block = null;
    const biz = heading && /\bBIZ-\d+\b/.exec(heading[2]);
    if (biz) block = { level: heading[1].length, lines: [] };
    owner[i] = block;
    if (block && !items.has(i) && !history.has(i) && line.trim()) block.lines.push(line.trimEnd());
  });
  return Object.fromEntries(ids.map((id) => {
    const mention = new RegExp(`(?<![A-Za-z0-9_-])${id}(?![A-Za-z0-9_-])`);
    const stated = []; const blocks = new Set();
    req.forEach((line, i) => {
      if (history.has(i) || !mention.test(line)) return;
      stated.push(line.trimEnd());
      for (let j = i + 1; j < req.length && req[j].trim() && !HEADING.test(req[j]) && indentOf(req[j]) > indentOf(line); j += 1) stated.push(req[j].trimEnd());
      const start = RULE_ITEM.exec(line)?.[0];
      if (start?.endsWith(id) && owner[i]) blocks.add(owner[i]);
    });
    return [id, sha(JSON.stringify([stated, [...blocks].map((b) => b.lines), model.filter((line) => mention.test(line)).map((line) => line.trimEnd())]))];
  }));
}

export const reusedDecisionsRef = (executionId) => `runtime/executions/${executionId}/reused-decisions.json`;

// The ids this execution took over from earlier ones whose inputs are still the same. A rule changed since (the worker
// edited domain-model.md) no longer matches and goes to a decider again.
async function reusedIds(root, executionId, digests) {
  const stored = await readFile(sessionOutputPath(root, reusedDecisionsRef(executionId), { create: false }), 'utf8').then(JSON.parse).catch(() => null);
  return new Set(Object.entries(stored?.rule_digests || {}).filter(([id, digest]) => digests[id] === digest).map(([id]) => id));
}

export async function invariantDecisionAssignment({ root, planSetId, executionId, shard = 1, shardCount }) {
  const documents = await tacticalContractReviewDocuments({ root, planSetId, executionId, mode: 'design' }).catch(() => ({}));
  const requirements = await readStageDocument(root, `docs/specs/${planSetId}/requirements.md`, executionId).catch(() => null);
  const domain = await readStageDocument(root, `docs/specs/${planSetId}/domain-model.md`, executionId).catch(() => null);
  const input_hash = createHash('sha256').update(String(requirements ?? '')).update('\0').update(String(domain ?? '')).digest('hex');
  const all = [...new Set(String(requirements || '').match(RULE_ID) || [])]
    .sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
  const digests = ruleDigests({ requirements, domain, ids: decidable(all) });
  const reused = await reusedIds(root, executionId, digests);
  const remaining = decidable(all).filter((id) => !reused.has(id));
  // A decider started although nothing remains is deciding again on purpose: it gets every rule.
  const open = remaining.length ? remaining : decidable(all);
  const count = shardCount ?? decisionShardCount(open);
  const rule_ids = open.slice((shard - 1) * DECISION_SHARD_SIZE, shard * DECISION_SHARD_SIZE);
  const code_research = await codeResearchHints({ root, executionId });
  const biz_ids = all.filter((id) => id.startsWith('BIZ-'));
  const locations = await documentLocations({ documents, ids: [...rule_ids, ...biz_ids] });
  return { documents, ...(locations.length ? { locations } : {}), input_hash, digests, remaining_ids: remaining, rule_ids, biz_ids, shard, shard_count: count, ...(code_research.length ? { code_research } : {}) };
}

const readLog = async (session, executionId) => (await readFile(join(session, 'runtime/executions', executionId, 'subagents.jsonl'), 'utf8').catch(() => ''))
  .split('\n').filter(Boolean).map((line) => { try { return JSON.parse(line); } catch { return null; } }).filter(Boolean);

// Parallel deciders get distinct shards through exclusive-create claim files; once all are claimed, an unfinished shard is taken again.
export async function claimDecisionShard({ session, executionId, agentId, shardCount, events }) {
  if (!(shardCount > 1)) return 1;
  const dir = join(session, 'runtime/executions', executionId, 'decision-shards');
  await mkdir(dir, { recursive: true, mode: 0o700 });
  for (let k = 1; k <= shardCount; k += 1) {
    try { await writeFile(join(dir, `${k}.claim`), String(agentId), { flag: 'wx', mode: 0o600 }); return k; }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
  }
  const log = (events ?? await readLog(session, executionId)).filter((e) => e.agent_type === 'invariant_boundary_decider');
  const starts = log.filter((e) => e.event === 'SubagentStart' && e.decision_shard);
  const stops = log.filter((e) => e.event === 'SubagentStop');
  const stopped = (s) => stops.some((e) => e.agent_id === s.agent_id);
  const ks = Array.from({ length: shardCount }, (_, i) => i + 1);
  const complete = (k) => starts.filter((s) => s.decision_shard === k).some((s) => stops.some((e) => e.agent_id === s.agent_id && e.decision_complete === true));
  const running = (k) => starts.some((s) => s.decision_shard === k && !stopped(s));
  return ks.find((k) => !complete(k) && !running(k)) ?? ks.find((k) => !complete(k)) ?? 1;
}

const parseJson = (text) => { const body = String(text ?? '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, ''); try { return JSON.parse(body); } catch { return null; } };

export function decisionResultCheck(resultText, { rule_ids = [], biz_ids = [] } = {}) {
  const parsed = parseJson(resultText);
  if (!parsed || typeof parsed !== 'object') return { complete: false, undecided: [...rule_ids] };
  const known = new Set([...rule_ids, ...biz_ids]);
  const handled = new Set((Array.isArray(parsed.decisions) ? parsed.decisions : []).map((d) => d?.rule_id));
  let invalid = false;
  for (const gap of Array.isArray(parsed.gaps) ? parsed.gaps : []) {
    if (known.has(gap?.rule_id) && gap.owner_stage === 'requirements') handled.add(gap.rule_id); else invalid = true;
  }
  const undecided = rule_ids.filter((id) => !handled.has(id));
  return { complete: !invalid && !undecided.length, undecided };
}

export async function invariantDecisionCoverage({ session, executionId }) {
  const log = (await readLog(session, executionId)).filter((e) => e.agent_type === 'invariant_boundary_decider');
  const starts = log.filter((e) => e.event === 'SubagentStart' && e.decision_shard);
  if (!starts.length) return { started: false, shard_count: 0, missing: [], undecided: {} };
  const shard_count = starts.filter((s) => s.decision_shard_count).at(-1)?.decision_shard_count ?? 1;
  const missing = []; const undecided = {};
  for (let k = 1; k <= shard_count; k += 1) {
    const ids = new Set(starts.filter((s) => s.decision_shard === k).map((s) => s.agent_id));
    const stops = log.filter((e) => e.event === 'SubagentStop' && ids.has(e.agent_id));
    if (stops.some((e) => e.decision_complete === true)) continue;
    missing.push(k);
    const last = stops.at(-1);
    if (last?.undecided?.length) undecided[k] = last.undecided;
  }
  return { started: true, shard_count, missing, undecided };
}

export function invariantDecisionAssignmentText(assignment) {
  const research = assignment.code_research?.length
    ? `code_research (the stage worker's code_researcher results; unverified hints, check them in the source):\n${assignment.code_research.map((r, i) => `[${i + 1}] ${r}`).join('\n')}\n`
    : '';
  return `Harness assignment for this invariant_boundary_decider (it completes the caller's prompt).\n`
    + `Read these effective design documents yourself (read-only; they are this execution's drafts where one exists): ${JSON.stringify(assignment.documents)}\n`
    + (assignment.locations?.length ? `${LOCATIONS_INSTRUCTION}\n${locationsText(assignment.locations)}\n` : '')
    + `Decide every id in your share: ${JSON.stringify(assignment.rule_ids)} (share ${assignment.shard} of ${assignment.shard_count}; other shares go to other deciders). BIZ ids ${JSON.stringify(assignment.biz_ids)} are context.\n`
    + 'Return exactly one decision or one gap per id in your share. A gap is only a business fact that requirements.md and the confirmed answers do not settle, for an id in your share, with owner_stage requirements; never a gap about your own unfinished reading or missing inputs: keep reading until every id in the share is decided.\n'
    + 'Read the source the documents and code_research name to tell current code from the approved target. '
    + 'A missing or short caller prompt is not a gap: read the documents above instead. Name the observable difference in each gap.\n'
    + research;
}

// Decisions of earlier executions that still hold. With per-rule digests: every decision or requirements gap of a complete
// stop whose rule digest equals the current one (the latest wins). Executions without per-rule digests are reused only as a
// whole, when their deciders read the same requirements and domain-model text (input hash) and every share has a complete
// stop. Returns { execution_id, decisions, gaps, reused_rule_ids?, rule_digests? } or null.
export async function reusableDecisions({ root, executionId, inputHash, digests = {} }) {
  const base = sessionOutputPath(root, 'runtime/executions', { create: false });
  const byRule = new Map();
  let whole = null;
  for (const name of await readdir(base).catch(() => [])) {
    if (name === executionId) continue;
    const log = (await readLog(dirname(dirname(base)), name)).filter((e) => e.agent_type === 'invariant_boundary_decider');
    const starts = log.filter((e) => e.event === 'SubagentStart' && e.decision_shard);
    for (const stop of log.filter((e) => e.event === 'SubagentStop' && e.decision_complete === true)) {
      const start = starts.findLast((s) => s.agent_id === stop.agent_id);
      const parsed = start?.decision_rule_digests && parseJson(stop.result);
      if (!parsed) continue;
      const at = String(stop.recorded_at || '');
      const found = new Map();
      for (const [kind, entries] of [['decisions', parsed.decisions], ['gaps', parsed.gaps]]) {
        for (const entry of Array.isArray(entries) ? entries : []) {
          const id = entry?.rule_id;
          if (!digests[id] || start.decision_rule_digests[id] !== digests[id] || (kind === 'gaps' && entry.owner_stage !== 'requirements')) continue;
          if (!found.has(id)) found.set(id, { at, execution_id: name, decisions: [], gaps: [] });
          found.get(id)[kind].push(entry);
        }
      }
      for (const [id, value] of found) if (!byRule.has(id) || at >= byRule.get(id).at) byRule.set(id, value);
    }
    const legacy = starts.filter((s) => !s.decision_rule_digests && inputHash && s.decision_input_hash === inputHash);
    if (!legacy.length) continue;
    const count = legacy.filter((s) => s.decision_shard_count).at(-1)?.decision_shard_count ?? 1;
    const decisions = []; const gaps = []; let complete = true;
    for (let k = 1; k <= count && complete; k += 1) {
      const ids = new Set(legacy.filter((s) => s.decision_shard === k).map((s) => s.agent_id));
      const stop = log.findLast((e) => e.event === 'SubagentStop' && ids.has(e.agent_id) && e.decision_complete === true);
      const parsed = stop && parseJson(stop.result);
      if (!parsed) { complete = false; break; }
      decisions.push(...(Array.isArray(parsed.decisions) ? parsed.decisions : []));
      gaps.push(...(Array.isArray(parsed.gaps) ? parsed.gaps : []));
    }
    const at = String(log.at(-1)?.recorded_at || '');
    if (complete && (!whole || at > whole.at)) whole = { at, execution_id: name, decisions, gaps };
  }
  const current = Object.keys(digests);
  if (whole && (!current.length || current.some((id) => !byRule.has(id)))) {
    const { at, ...found } = whole;
    return current.length ? { ...found, reused_rule_ids: current, rule_digests: digests } : found;
  }
  if (!byRule.size) return null;
  const ids = current.filter((id) => byRule.has(id));
  const entries = ids.map((id) => byRule.get(id));
  return { execution_id: entries.reduce((a, b) => (b.at > a.at ? b : a)).execution_id, decisions: entries.flatMap((e) => e.decisions), gaps: entries.flatMap((e) => e.gaps),
    reused_rule_ids: ids, rule_digests: Object.fromEntries(ids.map((id) => [id, digests[id]])) };
}
