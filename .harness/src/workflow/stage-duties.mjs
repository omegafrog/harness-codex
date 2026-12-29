// What each design stage must finish. A review finding blocks, or sends work back to an earlier stage, only when it names the duty
// of the owning stage that is unfulfilled. Everything else (field names and types, parameters, result shapes) is settled by the implementation.
import { canonicalStageId } from './worktree-stages.mjs';

export const STAGE_DUTIES = Object.freeze({
  requirements: {
    'rule-decided': 'a business rule or outcome the work needs is not decided',
    'rule-conflict': 'two requirements, or a requirement and the recorded user decision, cannot both hold',
  },
  'tactical-design': {
    'rule-owner': 'a rule has no owning model or method',
    'call-flow': 'a requirement has no path from its caller through an Application Service and port to its named result',
    'business-result': 'a business result or branch is missing or contradicts the requirement',
    failure: 'a failure kind that changes the business result is not decided',
    actor: 'who may call or read is not decided',
    'data-kind': 'a kind of data the requirement needs is named by no model, port or service of the design',
    reuse: 'existing code the design says it reuses does not exist or does not fit',
  },
  'frontend-design-brief': {
    'screen-data': 'a value the user must see or enter has no screen',
  },
  interface: {
    technology: 'a technology or command the design needs is not chosen, has no reason or alternatives, or is not usable',
    'external-contract': 'a contract with a client or another service is missing or contradicts the design',
    'screen-data': 'a value a screen needs is supplied by no response',
    storage: 'data that must be kept has no stored state or owner, a retention, deletion or consistency rule a requirement fixes is missing, or data that concurrent, repeated or cross-store changes can break has no approach that keeps it right',
    'business-result': 'a document states another business result than the approved design',
    failure: 'a failure kind of the design has no outcome at the boundary',
    actor: 'authentication or permission at the boundary is missing or contradicts the design',
  },
});

export function stageDuty(owner, duty) {
  const stage = owner === 'requirements-fix' ? 'requirements' : canonicalStageId(owner);
  return typeof duty === 'string' && Object.hasOwn(STAGE_DUTIES[stage] ?? {}, duty) ? STAGE_DUTIES[stage][duty] : null;
}

const table = (stages) => stages.map((stage) => `- ${stage}: ${Object.entries(STAGE_DUTIES[stage]).map(([id, text]) => `${id} (${text})`).join('; ')}`).join('\n');
const JUDGE = 'Judge one thing only: did each stage finish its own duties? A result names its data by a model or value object: a row that lists fewer or other details than the row defining that name is no gap, so read the definition (first cell = the name) before you report missing data. Field and column names and types, parameters, internal result shapes, class paths and wording belong to the implementation and are never reported, unless a requirement states the value or it crosses to a client or another service.';
const JUDGE_ALL = `${JUDGE} Duties per owner stage (tactical-technology, tactical-api and tactical-data are interface; domain-model, aggregate-design, application-service and context-boundary are tactical-design):\n${table(Object.keys(STAGE_DUTIES))}`;
// The first tactical-design review is tied to duties by its procedure records, so it gets the standard without the ids.
export const DESIGN_DUTY_TEXT = JUDGE;
export const FINDING_DUTY_TEXT = `${JUDGE_ALL}\nEvery blocking finding also has "duty":"<id>", the duty of its owner_stage that is unfulfilled. A finding that breaks no duty is nonblocking (no "duty").`;
export const CONFLICT_DUTY_TEXT = `${JUDGE_ALL}\nEvery conflict also has "owner_stage", the earliest stage whose document must change (never the stage whose statement is right), and "duty":"<id>", the duty of that stage that is unfulfilled. Do not report a conflict that breaks no duty. List every place that must change in "statements" of the one conflict, in all documents, not only the first one you find.`;

const parse = (text) => { try { const value = JSON.parse(text); return value && typeof value === 'object' && !Array.isArray(value) ? value : null; } catch { return null; } };
const blocks = (finding) => ['blocking', 'needs_verification'].includes(finding?.category);

// A reviewer's reply as the gates read it: `duty` moves into the rationale, and a finding without a duty of its owner is nonblocking.
// `missing` lists those findings, for one send-back. An unreadable reply is returned as it is.
export function judgeFindingDuties(text) {
  const review = parse(text);
  if (!Array.isArray(review?.findings)) return { text, missing: [] };
  const missing = [];
  const findings = review.findings.map((finding) => {
    if (!finding || typeof finding !== 'object') return finding;
    const { duty, ...rest } = finding;
    if (!blocks(finding)) return rest;
    if (stageDuty(finding.owner_stage, duty)) return { ...rest, rationale: `${rest.rationale ?? ''} (duty: ${duty})`.trim() };
    missing.push(String(finding.summary ?? ''));
    return { ...rest, category: 'nonblocking', rationale: `${rest.rationale ?? ''} (names no unfulfilled duty of ${finding.owner_stage})`.trim() };
  });
  const open = findings.some(blocks) || (Array.isArray(review.answers) && review.answers.some((a) => a?.status === 'open')) || (Array.isArray(review.checked) && review.checked.some((c) => ['gap', 'unverified'].includes(c?.result)));
  return { text: JSON.stringify({ ...review, ...(missing.length && !open && review.verdict === 'revise' ? { verdict: 'pass' } : {}), findings }), missing };
}

export function judgeConflictDuties(text) {
  const output = parse(text);
  if (!Array.isArray(output?.conflicts)) return { text, missing: [] };
  const kept = output.conflicts.filter((c) => stageDuty(c?.owner_stage, c?.duty));
  return { text: JSON.stringify({ ...output, conflicts: kept }), missing: output.conflicts.filter((c) => !kept.includes(c)).map((c) => String(c?.id ?? '')) };
}

export const dutySendBack = (missing) => `These items name no unfulfilled duty of their owner_stage: ${missing.join(' | ').slice(0, 1500)}. For each, read the definition row of the named result or model first. If a duty is really unfulfilled, add "duty" (one of the ids listed for that owner stage in your assignment) and the evidence; otherwise make it nonblocking or drop it. Then reply again with the complete JSON.`;
