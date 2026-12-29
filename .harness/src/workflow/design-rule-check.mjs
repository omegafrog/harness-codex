// Rule check of tactical-design: every INV/EX rule of the requirements is compared with every place the tactical design states it,
// before the design is approved. A contract reviewer judges services and ports, so two statements of one rule that differ inside
// the design passed until a ticket put them side by side. Harness collects the statements; fresh design_consistency_reviewer helpers
// judge them, and results are kept per rule, so only rules whose statements changed are judged again.
import { fieldForm } from './requirements-layout.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { link, mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { readStageDocument } from './stage-documents.mjs';
import { sessionOutputPath } from './session-output.mjs';
import { normalizeQuoteText, parseSweepOutput } from './design-consistency-sweep.mjs';

export const RULE_SHARD_RULES = 25;
export const RULE_SHARD_BYTES = 36000;
// A rule whose statements were changed this many times and still conflict no longer blocks; ticket and plan reviews judge it later.
export const MAX_RULE_CONFLICT_STREAK = 3;
const MAX_INVALID = 3;
const WHOLE_LINE = 700;
// Raised when the review itself changes in a way that makes earlier results unreliable.
const CHECK_VERSION = 2;
const sha = (text) => createHash('sha256').update(text).digest('hex');
const documentsOf = (planSetId) => ({ requirements: `docs/specs/${planSetId}/requirements.md`, design: `docs/specs/${planSetId}/tactical-design.md` });
const mention = (id) => new RegExp(`(?<![A-Za-z0-9_-])${id}(?![A-Za-z0-9_])`, 'g');

// Verbatim parts of a long line around each mention: the sentence or list item with it, two before and one after.
function excerpts(line, id) {
  if (line.length <= WHOLE_LINE) return [line.trim()];
  const starts = [0, ...[...line.matchAll(/(?<=\p{L}[.)]) +(?=\S)|<li>|\|/gu)].map((m) => m.index + m[0].length)].filter((at, i, all) => i === 0 || at > all[i - 1]);
  const end = (k) => starts[k + 1] ?? line.length;
  const ranges = [];
  for (const { index } of line.matchAll(mention(id))) {
    const k = starts.findLastIndex((at) => at <= index);
    const from = starts[Math.max(0, k - 2)]; const to = end(Math.min(starts.length - 1, k + 1));
    if (ranges.length && from <= ranges.at(-1).to) ranges.at(-1).to = Math.max(ranges.at(-1).to, to);
    else ranges.push({ from, to });
  }
  return ranges.map(({ from, to }) => line.slice(from, to).trim());
}

// [{ id, requirement, statements: [{ line, key, text }], digest }] of the rules the design states at least once.
export function designRules({ requirements, design }) {
  const source = fieldForm(String(requirements ?? '')).split('\n'); const lines = String(design ?? '').split('\n');
  const rules = new Map();
  source.forEach((line, i) => {
    const id = /^\s*[-*]\s+\**((?:INV|EX)-\d+)\b/.exec(line)?.[1];
    if (!id || rules.has(id)) return;
    let text = line.trim();
    for (let k = i + 1; k < source.length && /^\s+[^\s\-*#|]/.test(source[k]); k += 1) text += ` ${source[k].trim()}`;
    rules.set(id, text);
  });
  return [...rules].flatMap(([id, requirement]) => {
    const statements = lines.flatMap((line, i) => {
      if (!mention(id).test(line)) return [];
      const key = line.trimStart().startsWith('|') ? line.split('|').slice(1, 3).map((cell) => cell.trim()).join(' / ').slice(0, 120) : '';
      return excerpts(line, id).map((text) => ({ line: i + 1, key, text }));
    });
    return statements.length ? [{ id, requirement, statements, digest: sha(JSON.stringify([requirement, statements.map(({ key, text }) => [key, text])])) }] : [];
  });
}

// R is the requirement; D<line> a design statement, with a suffix when one line has several.
const statementKeys = (rule) => ['R', ...rule.statements.map((item, i) => { const n = rule.statements.slice(0, i).filter((other) => other.line === item.line).length; return `D${item.line}${n ? String.fromCharCode(97 + n) : ''}`; })];

const ruleSize = (rule) => Buffer.byteLength(rule.requirement) + rule.statements.reduce((n, item) => n + Buffer.byteLength(item.text) + Buffer.byteLength(item.key) + 20, 0);
export function ruleShards(rules) {
  const shards = []; let bytes = 0;
  for (const rule of rules) {
    const size = ruleSize(rule); const last = shards.at(-1);
    if (last && last.length < RULE_SHARD_RULES && bytes + size <= RULE_SHARD_BYTES) { last.push(rule.id); bytes += size; }
    else { shards.push([rule.id]); bytes = size; }
  }
  return shards;
}

const resultPath = (root, planSetId, id, options) => sessionOutputPath(root, `runtime/reviews/design-rules-${planSetId}/${id}.json`, options);
const readResult = async (root, planSetId, id) => { try { return JSON.parse(await readFile(resultPath(root, planSetId, id, { create: false }), 'utf8')); } catch { return null; } };

export async function loadDesignRules({ root, planSetId, executionId }) {
  const paths = documentsOf(planSetId);
  const read = async (path) => (await readStageDocument(root, path, executionId))?.toString('utf8') ?? '';
  const texts = { [paths.requirements]: await read(paths.requirements), [paths.design]: await read(paths.design) };
  return { rules: designRules({ requirements: texts[paths.requirements], design: texts[paths.design] }), texts, paths };
}

// pending: rules without a judgement of their current statements. conflicts: judged and in conflict, still blocking.
// repeated: in conflict for the third edited version or more; no longer blocking here, but still an open finding of the design ledger.
export async function designRuleStatus({ root, planSetId, executionId }) {
  const loaded = await loadDesignRules({ root, planSetId, executionId });
  const pending = []; const conflicts = []; const repeated = [];
  for (const rule of loaded.rules) {
    const result = await readResult(root, planSetId, rule.id);
    if (result?.digest !== rule.digest || (result.check ?? 1) < CHECK_VERSION && result.verdict === 'ok' || (result.verdict === 'invalid' && result.invalid < MAX_INVALID)) pending.push(rule);
    else if (result.verdict === 'conflict') (result.streak < MAX_RULE_CONFLICT_STREAK ? conflicts : repeated).push({ rule, ...result });
  }
  return { ...loaded, pending, conflicts, repeated };
}

// The shares of one round are fixed by its first reviewer, so a reviewer that starts after another finished still gets its own share.
async function roundShards(directory, name, compute) {
  const path = join(directory, name); const temporary = join(directory, `.${randomUUID()}`);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await writeFile(temporary, JSON.stringify(compute()), { mode: 0o600 });
  try { await link(temporary, path); } catch (error) { if (error.code !== 'EEXIST') throw error; } finally { await rm(temporary, { force: true }); }
  return JSON.parse(await readFile(path, 'utf8'));
}

// Rules a fresh reviewer may judge now: the unjudged ones, and conflicts whose unchanged text had one opinion only.
const openRules = ({ rules, pending, conflicts }) => {
  const ids = new Set([...pending.map((rule) => rule.id), ...conflicts.filter((item) => item.opinions < 2).map((item) => item.rule.id)]);
  return rules.filter((rule) => ids.has(rule.id));
};

const CLAIM_LIVE_MS = 20 * 60 * 1000;
// A reviewer that claimed a share and has not stopped yet (no SubagentStop in the execution's log) is still working on it.
async function runningReviewers({ session, executionId }) {
  const rows = (await readFile(join(session, 'runtime/executions', executionId, 'subagents.jsonl'), 'utf8').catch(() => '')).split('\n').filter(Boolean).flatMap((line) => { try { return [JSON.parse(line)]; } catch { return []; } });
  const stopped = new Set(rows.filter((row) => row.event === 'SubagentStop').map((row) => row.agent_id));
  return (agentId) => !stopped.has(agentId);
}

// First every share once; then, for a reviewer that replaces a lost one or gives a second opinion, the open share with the fewest claims.
// A share whose claimant is still running is never handed out again: null when no share is free.
async function claimShard({ directory, agentId, shards, open, session, executionId }) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const waiting = new Set(open);
  const claimable = shards.map((ids, i) => i + 1).filter((n) => shards[n - 1].some((id) => waiting.has(id)));
  const running = await runningReviewers({ session, executionId });
  const claimants = async (n) => (await readdir(directory).catch(() => [])).filter((name) => name.startsWith(`shard-${n}-`));
  // A claim older than CLAIM_LIVE_MS whose reviewer never stopped (crashed, lost) no longer holds its share.
  const holder = async (name) => {
    const file = join(directory, name);
    const fresh = await stat(file).then((s) => Date.now() - s.mtimeMs < CLAIM_LIVE_MS, () => false);
    const owner = fresh ? JSON.parse(await readFile(file, 'utf8').catch(() => '{}')).agent_id : null;
    return owner && owner !== agentId && running(owner) ? owner : null;
  };
  const busy = new Set();
  for (const n of claimable) {
    for (const name of await claimants(n)) if (await holder(name)) busy.add(n);
  }
  for (let round = 1; round <= 50; round += 1) {
    for (const n of claimable) {
      if (busy.has(n)) continue;
      try { await writeFile(join(directory, `shard-${n}-${round}.json`), JSON.stringify({ agent_id: agentId }), { flag: 'wx', mode: 0o600 }); }
      catch (error) { if (error.code === 'EEXIST') continue; throw error; }
      // Another hook process may have claimed the same share a moment earlier: the lowest round of a share that has a running claimant wins.
      const earlier = [];
      for (const name of await claimants(n)) {
        const m = /-(\d+)\.json$/.exec(name);
        if (!m || Number(m[1]) >= round) continue;
        const owner = await holder(name);
        if (owner) earlier.push(owner);
      }
      if (!earlier.length) return n;
      busy.add(n);
    }
  }
  return null;
}

// The judgements this execution recorded after `since`, whatever text they were made on: { rule id: verdict and conflicts }.
export async function judgedRulesSince({ root, planSetId, executionId, ids, since }) {
  const out = {};
  for (const id of ids) {
    const result = await readResult(root, planSetId, id);
    if (result?.execution_id === executionId && result.recorded_at > since && ['ok', 'conflict'].includes(result.verdict)) out[id] = result;
  }
  return out;
}

// SubagentStart in tactical-design: { fields, context } for the hook record and the reviewer. `only`: the rules the ledger still waits for.
export async function startDesignRuleReview({ root, session, executionId, planSetId, agentId, only = null }) {
  const status = await designRuleStatus({ root, planSetId, executionId });
  const open = only ? status.pending.filter((rule) => only.includes(rule.id)) : openRules(status);
  if (!open.length) return { fields: { rule_ids: [], rule_digests: {} }, context: `No rule is waiting for a review, so do not review anything. End immediately and reply exactly ${JSON.stringify({ rules: [], conflicts: [] })}` };
  const text = sha(JSON.stringify(status.rules.map((rule) => [rule.id, rule.digest]))).slice(0, 16);
  const directory = join(session, 'runtime/executions', executionId, 'design-rule-rounds');
  let key; let shards;
  // A round that does not hold every open rule was made for an earlier question about the same text: open the next one.
  for (let round = 1; !shards || !open.every((rule) => shards.flat().includes(rule.id)); round += 1) {
    key = `${text}-${round}`;
    shards = await roundShards(directory, `${key}.json`, () => ruleShards(open));
  }
  const number = await claimShard({ directory: join(directory, key), agentId, shards, open: open.map((rule) => rule.id), session, executionId });
  if (number === null) return { fields: { rule_ids: [], rule_digests: {} }, context: `Every open rule is being reviewed by running reviewers, so do not review anything. End immediately and reply exactly ${JSON.stringify({ rules: [], conflicts: [] })}` };
  const waiting = new Set(open.map((rule) => rule.id));
  const wanted = new Set(shards[number - 1].filter((id) => waiting.has(id)));
  const mine = status.rules.filter((rule) => wanted.has(rule.id));
  return {
    fields: { rule_ids: mine.map((rule) => rule.id), rule_digests: Object.fromEntries(mine.map((rule) => [rule.id, rule.digest])), rule_statements: Object.fromEntries(mine.map((rule) => [rule.id, statementKeys(rule)])), rule_shard: number, rule_shard_count: shards.length },
    context: designRuleAssignmentText({ rules: mine, paths: status.paths, number, count: shards.length }),
  };
}

export function designRuleAssignmentText({ rules, paths, number, count }) {
  const body = rules.map((rule) => {
    const keys = statementKeys(rule);
    return `## ${rule.id}\nR: ${rule.requirement}\n${rule.statements.map((item, i) => `${keys[i + 1]}${item.key ? ` [${item.key}]` : ''}: ${item.text}`).join('\n')}`;
  }).join('\n\n');
  return `Harness assignment for this design_consistency_reviewer (it wins over the caller's prompt): rule check, share ${number} of ${count}. Rules: .harness/internal-skills/design-consistency-review/GUIDE.md, section "Rule check".\n`
    + `Below is, for each rule, its requirement (R, from ${paths.requirements}) and every place where ${paths.design} states it (D<line>), copied verbatim. Judge only these rules and only from this text; open a cited line only when an excerpt is cut where it matters. Do not search the repository.\n`
    + 'Work rule by rule, in this order:\n'
    + '1. `says`: for R and for every D statement, in a few words, what THAT statement alone literally says about the unit affected, the outcome, and any actor, order or number. "no claim" when it only names the rule.\n'
    + '2. `differs`: every pair of statements whose notes give a different unit, outcome, actor, order or number for the same trigger, as "R/D12: whole question vs only one condition". "Only the failing condition" and "all conditions of the question" are different units. Look for differences first and do not explain them away here; [] when there is none. Different triggers (for example a search failure and a rerank failure) are not a pair.\n'
    + '3. `verdict`: "conflict" when for any pair in `differs` an implementation that obeys one statement breaks the other; "same" only when every pair is a mere omission or wording.\n'
    + 'The result is this JSON object: {"rules":[{"id":"EX-01","says":{"R":"...","D12":"..."},"differs":[],"verdict":"same"}],"conflicts":[...]}. `rules` has every rule below with every one of its keys; Harness hands a rule out again when one is missing. `conflicts` has one entry per rule with verdict "conflict", in the GUIDE\'s conflict shape with the rule id as its `id`; copy each `quote` verbatim from the text after the key, from one line.\n\n'
    + body;
}

// A conflict counts only when it quotes two different places and every quote is in the documents, so a reviewer cannot invent one.
function verifiedConflict(conflict, texts) {
  const statements = Array.isArray(conflict?.statements) ? conflict.statements : [];
  const placed = statements.map((item) => {
    const quote = normalizeQuoteText(item?.quote ?? '');
    const paths = [item?.path, ...Object.keys(texts)].filter((path) => typeof texts[path] === 'string');
    const path = quote && paths.find((candidate) => normalizeQuoteText(texts[candidate]).includes(quote));
    return path ? { path, ref: String(item.ref ?? ''), quote } : null;
  });
  return placed.length > 1 && placed.every(Boolean) && new Set(placed.map((item) => item.quote)).size > 1 ? { id: conflict.id, statements: placed } : null;
}

function parseRuleOutput(text, withRules) {
  if (!withRules) return { rules: [], ...parseSweepOutput(text) };
  try {
    const { rules, conflicts } = JSON.parse(text);
    if (Array.isArray(rules) && Array.isArray(conflicts)) return { ok: true, rules, conflicts };
  } catch { /* unusable output */ }
  return { ok: false, rules: [], conflicts: [] };
}

// The result file a rule reviewer fills: every assigned rule and statement key as an empty slot.
export function ruleResultTemplate({ rule_ids: ids, rule_statements: keys }) {
  return `${JSON.stringify({ rules: ids.map((id) => ({ id, says: Object.fromEntries(keys[id].map((key) => [key, ''])), differs: [], verdict: '' })), conflicts: [] }, null, 2)}\n`;
}

// SubagentStop: stores one result per assigned rule. Returns whether the output was usable.
export async function recordDesignRuleReview({ root, planSetId, executionId, start, resultText, agentId }) {
  const ids = Array.isArray(start?.rule_ids) ? start.rule_ids : [];
  if (!ids.length) return false;
  const fenced = /^\s*```(?:json)?\s*\n([\s\S]*?)\n```\s*$/.exec(String(resultText ?? ''));
  const parsed = parseRuleOutput(fenced ? fenced[1] : resultText, Boolean(start.rule_statements));
  const { texts } = await loadDesignRules({ root, planSetId, executionId });
  const reported = parsed.ok ? parsed.conflicts : [];
  const conflicts = reported.map((item) => verifiedConflict(item, texts)).filter(Boolean);
  const dropped = reported.filter((item) => !verifiedConflict(item, texts));
  const ruleOf = (value) => ids.find((id) => mention(id).test(String(value ?? '')));
  const unusable = new Set(dropped.map((item) => ruleOf(item?.id)));
  // "No conflict" counts only for a rule whose every statement the reviewer read out, and whose verdict agrees with `conflicts`.
  if (start.rule_statements) {
    const judged = new Map(parsed.rules.map((item) => [ruleOf(item?.id), item]));
    for (const id of ids) {
      const says = judged.get(id)?.says;
      if (String(judged.get(id)?.verdict ?? '').trim().toLowerCase() !== 'same' || !Array.isArray(judged.get(id).differs) || !start.rule_statements[id]?.every((key) => typeof says?.[key] === 'string' && says[key].trim())) unusable.add(id);
    }
  }
  for (const id of ids) {
    const existing = await readResult(root, planSetId, id);
    const digest = start.rule_digests[id];
    const same = existing?.digest === digest;
    const found = conflicts.filter((item) => ruleOf(item.id) === id);
    const verdict = found.length ? 'conflict' : (!parsed.ok || unusable.has(id) ? 'invalid' : 'ok');
    if (verdict === 'invalid' && same && existing.verdict !== 'invalid') continue;
    const streak = verdict === 'ok' ? 0 : (existing?.streak ?? 0) + (verdict === 'conflict' && !(same && existing.verdict === 'conflict') ? 1 : 0);
    const value = {
      id, digest, verdict, check: start.rule_statements ? CHECK_VERSION : 1, streak, conflicts: found, reviewer_id: agentId, execution_id: executionId, recorded_at: new Date().toISOString(),
      opinions: verdict === 'invalid' ? 0 : (same && existing.reviewer_id !== agentId ? (existing.opinions ?? 0) : 0) + 1,
      invalid: verdict === 'invalid' ? (same ? existing.invalid ?? 0 : 0) + 1 : 0,
    };
    await writeFile(resultPath(root, planSetId, id), `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  }
  return parsed.ok;
}

const startText = (n) => `start ${n} fresh design_consistency_reviewer helper${n > 1 ? 's' : ''} in parallel (Harness hands each its rules; as many at once as the agent limit allows)`;

// The line a tactical-design worker reads at launch; '' when every rule is judged for the current text.
export async function designRuleLine({ root, planSetId, executionId }) {
  const { pending, conflicts } = await designRuleStatus({ root, planSetId, executionId });
  const known = conflicts.length ? `Known rule conflicts in the current design, fix them with your other edits:\n${conflicts.map((item) => `- ${conflictText(item, 300)}`).join('\n')}\n` : '';
  return `${known}Rule check: after your design edits, in the same parallel round as the tactical_contract_reviewer helpers, ${pending.length ? `${startText(ruleShards(pending).length)}, plus one when your edits touch further rules` : 'start 1 fresh design_consistency_reviewer if your edits touch a line that states an INV or EX rule (Harness hands it the changed rules)'}; fix every conflict they return in one batch, in every place that states the rule`;
}

const clip = (text, max) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);
const conflictText = ({ rule, conflicts }, max = 130) => `${rule.id}: ${conflicts.flatMap((item) => item.statements).slice(0, 3).map((s) => `${s.path.split('/').at(-1)} (${clip(s.ref, 30)}) "${clip(s.quote, max)}"`).join(' <> ')}`;

// The rejection of a completed tactical-design whose rules are not all judged consistent, or null. One error per conflict: the
// envelope clips each message and shows twelve.
export async function designRuleRejection({ root, planSetId, executionId }) {
  const status = await designRuleStatus({ root, planSetId, executionId });
  const { pending, conflicts } = status;
  if (!pending.length && !conflicts.length) return null;
  const shown = conflicts.slice(0, conflicts.length > 11 ? 10 : 11);
  const errors = [
    ...shown.map((item) => ({ code: 'DESIGN_RULE_CONFLICT', id: item.rule.id, message: conflictText(item) })),
    ...(conflicts.length > shown.length ? [{ code: 'DESIGN_RULE_CONFLICT', message: `Further conflicts: ${conflicts.slice(shown.length).map((item) => item.rule.id).join(', ')} (runtime/reviews/design-rules-${planSetId}/<rule>.json in the session directory)` }] : []),
    ...(pending.length ? [{ code: 'DESIGN_RULES_UNCHECKED', message: `Rules not checked for their current text: ${clip(pending.map((rule) => rule.id).join(', '), 380)}` }] : []),
  ];
  const instruction = [
    ...(conflicts.length ? ['Fix all listed conflicts in one batch: the requirement decides; make every design place that states the rule agree, also places that do not cite its id. If the requirement cannot settle one, return blocked / DEPENDENCY_INCOMPLETE with owner_stage requirements. If you find one wrong, leave its text unchanged for one second opinion.'] : []),
    `Then ${startText(Math.max(1, ruleShards(openRules(status)).length))}.`,
    'Run any missing tactical_contract_reviewer in the same parallel round, wait for all reviewers, fix everything once and submit again.',
  ].join(' ');
  return { gate: 'design_rule_check', stage: 'tactical-design', errors, instruction };
}

// Assigned rule ids a reply leaves unreviewed: not in `rules`, or lacking a `says` entry for one of its statement keys.
export function missingDesignRules({ start, resultText }) {
  const ids = Array.isArray(start?.rule_ids) ? start.rule_ids : [];
  if (!ids.length || !start.rule_statements) return [];
  const fenced = /^\s*```(?:json)?\s*\n([\s\S]*?)\n```\s*$/.exec(String(resultText ?? ''));
  const parsed = parseRuleOutput(fenced ? fenced[1] : resultText, true);
  const by = new Map(parsed.rules.map((item) => [ids.find((id) => mention(id).test(String(item?.id ?? ''))), item]));
  return ids.filter((id) => !(parsed.ok && start.rule_statements[id]?.every((key) => typeof by.get(id)?.says?.[key] === 'string' && by.get(id).says[key].trim())));
}

// The line ranges of the start-context file (1-based, inclusive) that hold each rule's "## ID" block.
export function ruleLineRanges({ text, ids }) {
  const lines = String(text ?? '').split('\n');
  return ids.flatMap((id) => {
    const from = lines.findIndex((line) => line === `## ${id}`);
    if (from < 0) return [];
    let to = lines.findIndex((line, i) => i > from && /^## /.test(line));
    to = to < 0 ? lines.length : to;
    while (to > from + 1 && !lines[to - 1].trim()) to -= 1;
    return [{ id, from: from + 1, to }];
  });
}

// Per assigned rule, exactly what a reply gets wrong: absent, `says` keys it lacks (with the start-context line and an excerpt), keys the rule does not have.
export function designRuleReplyProblems({ start, resultText, startContextText }) {
  const ids = Array.isArray(start?.rule_ids) ? start.rule_ids : [];
  if (!ids.length || !start.rule_statements) return [];
  const fenced = /^\s*```(?:json)?\s*\n([\s\S]*?)\n```\s*$/.exec(String(resultText ?? ''));
  const parsed = parseRuleOutput(fenced ? fenced[1] : resultText, true);
  const by = new Map(parsed.rules.map((item) => [ids.find((id) => mention(id).test(String(item?.id ?? ''))), item]));
  const lines = String(startContextText ?? '').split('\n');
  return ids.flatMap((id) => {
    const keys = start.rule_statements[id] ?? [];
    const item = parsed.ok ? by.get(id) : undefined;
    if (!item) return [{ id, absent: true, missing: [], extra: [] }];
    const says = item.says && typeof item.says === 'object' ? item.says : {};
    const from = lines.findIndex((line) => line === `## ${id}`);
    const missing = keys.filter((key) => !(typeof says[key] === 'string' && says[key].trim())).map((key) => {
      const at = from < 0 ? -1 : lines.findIndex((line, i) => i > from && (line.startsWith(`${key}: `) || line.startsWith(`${key} [`)));
      const text = at < 0 ? '' : lines[at].replace(/^\S+(?: \[[^\]]*\])?: /, '');
      return { key, line: at < 0 ? null : at + 1, excerpt: text.length > 120 ? `${text.slice(0, 119)}…` : text };
    });
    const extra = Object.keys(says).filter((key) => !keys.includes(key));
    return missing.length || extra.length ? [{ id, absent: false, missing, extra, keys }] : [];
  });
}

export function designRuleProblemText(problems, file) {
  return problems.map((p) => {
    if (p.absent) return `${p.id}: not in your reply`;
    const parts = [];
    if (p.missing.length) parts.push(`says has no entry for ${p.missing.map((m) => `${m.key}${m.line ? ` (${file ? `${file} ` : ''}line ${m.line}: "${m.excerpt}")` : ''}`).join(', ')}`);
    if (p.extra.length) parts.push(`${p.extra.join(', ')} ${p.extra.length > 1 ? 'are not statements' : 'is not a statement'} of ${p.id}; use exactly the keys ${p.keys.join(', ')}`);
    return `${p.id}: ${parts.join('; ')}`;
  }).join('\n');
}
