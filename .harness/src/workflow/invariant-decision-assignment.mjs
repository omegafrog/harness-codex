// What Harness hands a fresh invariant_boundary_decider when it starts, independent of the caller's prompt: the effective
// design documents of the execution (drafts included), the rule ids to decide, and the stage's code research hints.
// A sparse caller prompt then never turns into "inputs were not provided" gaps owned by requirements.
import { codeResearchHints, tacticalContractReviewDocuments } from './tactical-contract-review.mjs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import { sessionOutputPath } from './session-output.mjs';
import { readStageDocument } from './stage-documents.mjs';
import { documentLocations, locationsText, LOCATIONS_INSTRUCTION } from './id-locations.mjs';

const RULE_ID = /\b(?:BIZ|INV|EX)-\d+\b/g;

export const DECISION_SHARD_SIZE = 20;
const decidable = (ids) => ids.filter((id) => !id.startsWith('BIZ-'));
export const decisionShardCount = (ruleIds) => Math.max(1, Math.ceil(decidable(ruleIds).length / DECISION_SHARD_SIZE));

export async function invariantDecisionAssignment({ root, planSetId, executionId, shard = 1, shardCount }) {
  const documents = await tacticalContractReviewDocuments({ root, planSetId, executionId, mode: 'design' }).catch(() => ({}));
  const requirements = await readStageDocument(root, `docs/specs/${planSetId}/requirements.md`, executionId).catch(() => null);
  const domain = await readStageDocument(root, `docs/specs/${planSetId}/domain-model.md`, executionId).catch(() => null);
  const input_hash = createHash('sha256').update(String(requirements ?? '')).update('\0').update(String(domain ?? '')).digest('hex');
  const all = [...new Set(String(requirements || '').match(RULE_ID) || [])]
    .sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
  const count = shardCount ?? decisionShardCount(all);
  const rule_ids = decidable(all).slice((shard - 1) * DECISION_SHARD_SIZE, shard * DECISION_SHARD_SIZE);
  const code_research = await codeResearchHints({ root, executionId });
  const biz_ids = all.filter((id) => id.startsWith('BIZ-'));
  const locations = await documentLocations({ documents, ids: [...rule_ids, ...biz_ids] });
  return { documents, ...(locations.length ? { locations } : {}), input_hash, rule_ids, biz_ids, shard, shard_count: count, ...(code_research.length ? { code_research } : {}) };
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

// Decisions of an earlier execution whose deciders read the same requirements and domain-model text (same input hash) and
// whose every share has a complete stop. Returns { execution_id, decisions, gaps } or null.
export async function reusableDecisions({ root, executionId, inputHash }) {
  if (!inputHash) return null;
  const base = sessionOutputPath(root, 'runtime/executions', { create: false });
  let best = null;
  for (const name of await readdir(base).catch(() => [])) {
    if (name === executionId) continue;
    const log = (await readFile(join(base, name, 'subagents.jsonl'), 'utf8').catch(() => '')).split('\n').filter(Boolean)
      .flatMap((line) => { try { return [JSON.parse(line)]; } catch { return []; } }).filter((e) => e.agent_type === 'invariant_boundary_decider');
    const starts = log.filter((e) => e.event === 'SubagentStart' && e.decision_shard && e.decision_input_hash === inputHash);
    if (!starts.length) continue;
    const count = starts.filter((s) => s.decision_shard_count).at(-1)?.decision_shard_count ?? 1;
    const decisions = []; const gaps = []; let complete = true;
    for (let k = 1; k <= count && complete; k += 1) {
      const ids = new Set(starts.filter((s) => s.decision_shard === k).map((s) => s.agent_id));
      const stop = log.findLast((e) => e.event === 'SubagentStop' && ids.has(e.agent_id) && e.decision_complete === true);
      const parsed = stop && parseJson(stop.result);
      if (!parsed) { complete = false; break; }
      decisions.push(...(Array.isArray(parsed.decisions) ? parsed.decisions : []));
      gaps.push(...(Array.isArray(parsed.gaps) ? parsed.gaps : []));
    }
    const at = String(log.at(-1)?.recorded_at || '');
    if (complete && (!best || at > best.at)) best = { at, execution_id: name, decisions, gaps };
  }
  return best && { execution_id: best.execution_id, decisions: best.decisions, gaps: best.gaps };
}
