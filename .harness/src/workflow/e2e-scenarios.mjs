// E2E scenario contract: docs/plans/<plan-set-id>/e2e-scenarios.json is approved with the plan; the final `e2e` ticket
// writes the test code and a results writer (runtime/e2e/<run_id>/results.json); the e2e-test stage judges rubric oracles.
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

export const E2E_SCENARIOS_SCHEMA_VERSION = 1;
export const E2E_TICKET_ID = 'e2e';
export const e2eScenariosPath = (planSetId) => `docs/plans/${planSetId}/e2e-scenarios.json`;
export const e2eResultsPath = (runId) => `runtime/e2e/${runId}/results.json`;
const KINDS = ['deterministic', 'invariant', 'rubric'];
const VERDICTS = ['pass', 'fail', 'needs_judgement'];
const nonEmpty = (v) => typeof v === 'string' && v.trim() !== '';
const isObject = (v) => v && typeof v === 'object' && !Array.isArray(v);

export async function readE2EScenarios(root, planSetId) {
  try { return JSON.parse(await readFile(join(root, e2eScenariosPath(planSetId)), 'utf8')); } catch (error) { return error.code === 'ENOENT' ? null : { __invalid: error.message }; }
}

// requirementIds: ids from requirements.json items[].id. Returns { ok, errors: string[] }.
export function validateE2EScenarios(doc, { requirementIds = [], planSetId } = {}) {
  const errors = [];
  const add = (where, why) => errors.push(`e2e-scenarios.json ${where}: ${why}`);
  if (!isObject(doc)) return { ok: false, errors: ['e2e-scenarios.json is not a JSON object'] };
  if (doc.schema_version !== 1) add('schema_version', 'must be 1');
  if (!nonEmpty(doc.plan_set_id) || (planSetId && doc.plan_set_id !== planSetId)) add('plan_set_id', 'must equal the plan set id');
  const env = doc.environment;
  if (!isObject(env) || !nonEmpty(env.profile_id) || !Array.isArray(env.services) || !env.services.every(nonEmpty)) add('environment', 'needs profile_id and services (list of names)');
  if (!Array.isArray(doc.scenarios)) { add('scenarios', 'must be an array'); return { ok: false, errors }; }
  const known = new Set(requirementIds), seen = new Set(), covered = new Set();
  for (const [i, s] of doc.scenarios.entries()) {
    const w = nonEmpty(s?.id) ? s.id : `scenarios[${i}]`;
    if (!isObject(s)) { add(w, 'not an object'); continue; }
    if (!/^E2E-\d+$/.test(s.id ?? '')) add(w, 'id must look like E2E-01'); else if (seen.has(s.id)) add(w, 'duplicate id'); else seen.add(s.id);
    for (const key of ['title', 'actor']) if (!nonEmpty(s[key])) add(w, `${key} is missing`);
    if (!Array.isArray(s.requirement_ids) || !s.requirement_ids.length || !s.requirement_ids.every(nonEmpty)) add(w, 'requirement_ids must be a non-empty list');
    else for (const id of s.requirement_ids) { covered.add(id); if (requirementIds.length && !known.has(id)) add(w, `requirement id ${id} is not in requirements.json`); }
    if (!Array.isArray(s.preconditions)) add(w, 'preconditions must be a list');
    if (!Array.isArray(s.steps) || !s.steps.length || !s.steps.every((x) => isObject(x) && nonEmpty(x.action) && nonEmpty(x.target))) add(w, 'steps must be a non-empty list of { action, target }');
    if (!Number.isInteger(s.trials) || s.trials < 1) add(w, 'trials must be an integer >= 1');
    if (!isObject(s.budget) || !Number.isInteger(s.budget.timeout_ms) || s.budget.timeout_ms < 1) add(w, 'budget.timeout_ms must be a positive integer');
    const oracles = Array.isArray(s.oracles) ? s.oracles : [];
    if (!oracles.length) add(w, 'oracles must be a non-empty list');
    const oracleIds = new Set(), acIds = new Set(s.requirement_ids ?? []);
    let rubric = false, modelOutput = false;
    for (const o of oracles) {
      const ow = `${w}/${o?.id}`;
      if (!isObject(o) || !nonEmpty(o.id) || !KINDS.includes(o.kind) || !nonEmpty(o.check) || !nonEmpty(o.expect)) { add(ow, 'oracle needs id, kind (deterministic|invariant|rubric), check, expect'); continue; }
      if (oracleIds.has(o.id)) add(ow, 'duplicate oracle id'); oracleIds.add(o.id);
      if (o.kind !== 'deterministic') modelOutput = true;
      if (o.kind === 'rubric') {
        rubric = true;
        if (!Array.isArray(o.rubric_items) || !o.rubric_items.length) add(ow, 'rubric oracle needs rubric_items');
        else for (const item of o.rubric_items) if (!nonEmpty(item?.id) || !nonEmpty(item?.question) || !nonEmpty(item?.from)) add(ow, 'rubric item needs id, question, from (AC/BIZ id)');
        else if (known.size && !known.has(item.from) && !/^(?:AC|INV|EX)-\d+$/.test(item.from)) add(ow, `rubric item ${item.id} from ${item.from} is not a requirement id`);
      } else if (o.rubric_items !== undefined) add(ow, 'only rubric oracles carry rubric_items');
    }
    if (!oracles.some((o) => o?.kind === 'invariant' || o?.kind === 'deterministic') && oracles.length) add(w, 'a rubric oracle must be accompanied by invariant or deterministic oracles');
    if (modelOutput && Number.isInteger(s.trials) && s.trials < 2) add(w, 'invariant or rubric oracles over model output need trials > 1');
    const rate = s.pass_rule?.rubric_min_rate;
    if (!isObject(s.pass_rule) || s.pass_rule.invariants !== 'all_trials' || s.pass_rule.deterministic !== 'all_trials') add(w, 'pass_rule.invariants and deterministic must be "all_trials"');
    if (rubric && !(typeof rate === 'number' && rate >= 0 && rate <= 1)) add(w, 'pass_rule.rubric_min_rate (0..1) is required when a rubric oracle exists');
  }
  if (!Array.isArray(doc.uncovered)) add('uncovered', 'must be an array');
  const unc = new Set();
  for (const u of Array.isArray(doc.uncovered) ? doc.uncovered : []) { if (!nonEmpty(u?.requirement_id) || !nonEmpty(u?.reason)) add('uncovered', 'entries need requirement_id and reason'); else unc.add(u.requirement_id); }
  for (const id of requirementIds) if (!covered.has(id) && !unc.has(id)) add(id, 'is in no scenario requirement_ids and not in uncovered with a reason');
  return { ok: errors.length === 0, errors };
}

export function scenarioRequirementCoverage(doc, requirementIds = []) {
  const covered = new Set((doc?.scenarios ?? []).flatMap((s) => s.requirement_ids ?? []));
  const uncovered = new Map((doc?.uncovered ?? []).map((u) => [u.requirement_id, u.reason]));
  return { covered: requirementIds.filter((id) => covered.has(id)), uncovered: requirementIds.filter((id) => !covered.has(id) && uncovered.has(id)), missing: requirementIds.filter((id) => !covered.has(id) && !uncovered.has(id)) };
}

// plans: [{ id, body }] (plan markdown). Ownership: tickets.json biz_ids, or the id named in the plan's `소유 규칙과 검증` section.
export function ownerTicketsForScenario(doc, scenarioId, plans = [], tickets = null) {
  const scenario = (doc?.scenarios ?? []).find((s) => s.id === scenarioId);
  if (!scenario) return [];
  const owners = new Set();
  for (const id of scenario.requirement_ids ?? []) {
    for (const t of tickets?.tickets ?? []) if (t.id !== E2E_TICKET_ID && (t.biz_ids ?? []).includes(id)) owners.add(t.id);
    for (const p of plans) {
      if (p.id === E2E_TICKET_ID) continue;
      const section = /^##\s*소유 규칙과 검증\s*$([\s\S]*?)(?=^##\s|(?![\s\S]))/m.exec(p.body ?? '')?.[1] ?? '';
      if (new RegExp(`(?<![A-Za-z0-9-])${id}(?![0-9])`).test(section)) owners.add(p.id);
    }
  }
  return [...owners];
}

export function validateE2EResults(results, doc) {
  const errors = [];
  if (!isObject(results) || !nonEmpty(results.run_id) || !nonEmpty(results.target_commit) || !Array.isArray(results.scenarios)) return { ok: false, errors: ['results.json needs run_id, target_commit, scenarios'] };
  for (const s of doc?.scenarios ?? []) {
    const r = results.scenarios.find((x) => x.id === s.id);
    if (!r) { errors.push(`${s.id}: missing from results`); continue; }
    if ((r.trials ?? []).length !== s.trials) errors.push(`${s.id}: expected ${s.trials} trials, got ${(r.trials ?? []).length}`);
    for (const t of r.trials ?? []) for (const o of s.oracles) {
      const got = (t.oracles ?? []).find((x) => x.id === o.id);
      if (!got) errors.push(`${s.id} trial ${t.trial}: oracle ${o.id} missing`);
      else if (!VERDICTS.includes(got.verdict) || !nonEmpty(got.evidence)) errors.push(`${s.id} trial ${t.trial} ${o.id}: needs verdict and evidence`);
      else if (got.verdict === 'needs_judgement' && (o.kind !== 'rubric' || !nonEmpty(got.output_ref))) errors.push(`${s.id} trial ${t.trial} ${o.id}: needs_judgement only for rubric oracles with output_ref`);
      else if (o.kind === 'rubric' && got.verdict !== 'needs_judgement') errors.push(`${s.id} trial ${t.trial} ${o.id}: rubric oracles must be needs_judgement`);
    }
  }
  return { ok: errors.length === 0, errors };
}
