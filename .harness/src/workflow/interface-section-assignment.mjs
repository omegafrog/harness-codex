// Harness-side assignment for interface_section_writer. The coordinator's prompt names only workspace_root,
// execution_id and the section; the SubagentStart hook adds everything else, so the coordinator never reads section GUIDEs.
import { join } from 'node:path';
import { existsSync } from 'node:fs';
import { stageExecutionPaths } from './session-output.mjs';

import { documentIndexLines } from './document-index.mjs';
export const INTERFACE_SECTIONS = ['tactical-technology', 'tactical-api', 'tactical-data'];
const TARGETS = { 'tactical-technology': 'technology.md', 'tactical-api': 'api.md', 'tactical-data': 'data.md' };
// The documents the interface stage owns; a fix may edit any of them.
export const INTERFACE_DOCUMENTS = Object.values(TARGETS);
export const FIX_SECTION = 'fix';
const SKILLS = '.harness/internal-skills';
const SUMMARY_LIMIT = 600;

export function interfaceSectionTarget(planSetId, section) {
  return `docs/implementation/${planSetId}/${TARGETS[section]}`;
}

// Parse the writer's final reply; returns null unless it is a JSON object naming a known section.
export function parseSectionReply(text) {
  const raw = String(text || '');
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    const value = JSON.parse(raw.slice(start, end + 1));
    return value && [...INTERFACE_SECTIONS, FIX_SECTION].includes(value.section) ? value : null;
  } catch { return null; }
}

export function sectionReplyCheck(text) {
  const reply = parseSectionReply(text);
  if (!reply) return { section_reply_ok: false };
  return {
    section_reply_ok: Buffer.byteLength(String(text)) <= 2048 && typeof reply.status === 'string' && typeof reply.document === 'string',
    section_result: { section: reply.section, status: reply.status, document: reply.document, summary: String(reply.summary || '').slice(0, SUMMARY_LIMIT) },
  };
}

export function earlierSectionOutputs(events, executionId) {
  const done = new Map();
  for (const event of events) if (event?.event === 'SubagentStop' && event.agent_type === 'interface_section_writer' && event.section_result && event.section_reply_ok !== false) done.set(event.section_result.section, event.section_result);
  return INTERFACE_SECTIONS.filter((section) => done.has(section)).map((section) => done.get(section));
}

export function interfaceSectionAssignment({ planSetId, input, events = [], executionId, root = input?.workspace_root }) {
  // The stage feedback (with any upstream change note and delta file path) lives in the execution directory, not in the input.
  let feedbackPath = input?.feedback_path || null;
  if (!feedbackPath && root && executionId) { try { const file = stageExecutionPaths(root, executionId, { create: false }).files.feedback; if (existsSync(file)) feedbackPath = file; } catch {} }
  const draftRoot = input?.context?.document_draft_root || null;
  const sections = INTERFACE_SECTIONS.map((section) => {
    const canonical = interfaceSectionTarget(planSetId, section);
    return { section, guide: `${SKILLS}/${section}/GUIDE.md`, references: `${SKILLS}/${section}/references/`, document: canonical, draft: draftRoot ? join(draftRoot, canonical) : null };
  });
  return {
    sections,
    draft_root: draftRoot,
    exec_document: '.harness/agents/EXEC.md',
    feedback_path: feedbackPath,
    input_refs: input?.input_refs || input?.context?.input_refs || null,
    earlier: earlierSectionOutputs(events, executionId),
    large_documents: root ? documentIndexLines(sections.flatMap((s) => [join(root, s.document), s.draft && join(root, s.draft)].filter(Boolean))) : '',
  };
}

// The signature mismatches a writer that is about to stop can still repair itself: its own document against tactical-design.md and
// the sections written before it; for a fix, all of them. A writer that reports an upstream finding is not held back.
export async function sectionSignatureSendBack({ root, planSetId, executionId, replyText }) {
  const reply = parseSectionReply(replyText);
  if (reply?.status !== 'done' || reply.findings?.some?.((f) => !INTERFACE_SECTIONS.includes(f?.owner_stage))) return null;
  const { readDocumentTexts } = await import('./review-ledger.mjs');
  const { signatureMismatches, signatureMessage } = await import('./signature-check.mjs');
  const { tacticalContractReviewDocuments } = await import('./tactical-contract-review.mjs');
  const name = (side) => side.path.split('/').at(-1);
  const own = TARGETS[reply.section];
  const later = INTERFACE_SECTIONS.slice(INTERFACE_SECTIONS.indexOf(reply.section) + 1).map((section) => TARGETS[section]);
  const mine = signatureMismatches(await readDocumentTexts(await tacticalContractReviewDocuments({ root, planSetId, executionId, mode: 'interface' })))
    .filter(({ left, right }) => reply.section === FIX_SECTION || [left, right].some((side) => name(side) === own) && ![left, right].some((side) => later.includes(name(side))));
  if (!mine.length) return null;
  return `${signatureMessage(mine)}\nFix these in the documents you may edit, then reply again. tactical-design.md decides; if its signature cannot express a result its own steps need, do not copy it: report a finding with owner_stage tactical-design instead.`;
}

// Whether a fix may still have work that no ledger lists: consistency conflicts, or gaps a writer reported about a section of this stage.
function reportedWork(events) {
  const parse = (text) => { try { const raw = String(text); return JSON.parse(raw.slice(raw.indexOf('{'), raw.lastIndexOf('}') + 1)); } catch { return null; } };
  return events.some((e) => e.event === 'SubagentStop' && (e.agent_type === 'design_consistency_reviewer' ? parse(e.result)?.conflicts?.length > 0
    : e.agent_type === 'interface_section_writer' && (parse(e.result)?.findings || []).some?.((f) => INTERFACE_SECTIONS.includes(f?.owner_stage))));
}

// Every open finding of this stage (or signature mismatch) with its cited lines, for the one correction pass.
export async function interfaceFixText({ root, planSetId, executionId, events = [], draftRoot }) {
  const { ensureLedger, openFindings, readDocumentTexts, STAGE_OWNERS } = await import('./review-ledger.mjs');
  const { reviewCriteriaDigest } = await import('./review-criteria-digest.mjs');
  const { signatureMismatches, signatureMessage } = await import('./signature-check.mjs');
  const { tacticalContractReviewDocuments } = await import('./tactical-contract-review.mjs');
  const ledger = await ensureLedger({ root, planSetId, executionId, criteria: await reviewCriteriaDigest(root), events: events.filter((e) => e.agent_type === 'tactical_contract_reviewer'), coverage: events.filter((e) => e.agent_type === 'range_review_coverage') });
  let texts = {};
  try { texts = await readDocumentTexts(await tacticalContractReviewDocuments({ root, planSetId, executionId, mode: 'interface' })); } catch {}
  const mismatches = signatureMismatches(texts);
  const open = ledger ? openFindings(ledger).filter((f) => STAGE_OWNERS.has(f.owner_stage)) : [];
  const cited = (evidence) => [...String(evidence || '').matchAll(/([\w./-]+\.md):(\d+)/g)].flatMap(([, file, n]) => {
    const path = Object.keys(texts).find((p) => p === file || p.endsWith(`/${file}`) || file.endsWith(`/${p}`));
    return path ? [`    ${path}:${n}: ${(texts[path].split('\n')[Number(n) - 1] || '').slice(0, 600)}`] : [];
  });
  // Nonblocking findings are kept as notes; a writer started for them would only read the documents again.
  if (!open.length && !mismatches.length && !reportedWork(events) && events.some((e) => e.event === 'SubagentStop' && e.agent_type === 'tactical_contract_reviewer')) {
    const reason = ledger ? 'No blocking finding is open; nonblocking findings are recorded and need no correction.' : 'The first review round is not complete; corrections wait until every reviewer of the round has ended. Submit the stage result to see which review bundles are left.';
    return `<interface-fix-assignment>\nIf your prompt names section "fix": there is nothing to correct, whatever the prompt lists. Read and edit nothing. End immediately and reply exactly ${JSON.stringify({ section: FIX_SECTION, status: 'done', document: '', summary: reason, findings: [] })}\n</interface-fix-assignment>`;
  }
  return ['<interface-fix-assignment>',
    'If your prompt names section "fix": resolve every item below in one pass, editing only what they need. This replaces the one-section rule; reply with section "fix".',
    `Editable documents (under ${draftRoot || 'the workspace root'}): ${INTERFACE_DOCUMENTS.map((d) => `docs/implementation/${planSetId}/${d}`).join(', ')}`,
    ...open.flatMap((f) => [`- ${f.id} (${f.owner_stage}): ${f.summary} | ${f.rationale || ''} | evidence ${f.evidence}`, ...cited(f.evidence)]),
    ...(mismatches.length ? [signatureMessage(mismatches)] : []),
    ...(open.length || mismatches.length ? [] : ['- no open findings']),
    '</interface-fix-assignment>'].join('\n');
}

export function interfaceSectionAssignmentText(a) {
  const lines = ['<interface-section-assignment>',
    'Your section is the one named in your prompt. Read only that row and the files it lists; write only that row\'s document (draft path when present) and, for tactical-technology when its GUIDE says so, `.harness/agents/EXEC.md` under the same draft root.',
    ...a.sections.map((s) => `- ${s.section}: GUIDE ${s.guide}; references ${s.references}; document ${s.document}${s.draft ? `; draft ${s.draft}` : ''}`),
    `Stage feedback and change note/delta: ${a.feedback_path || 'none'}`,
    `Upstream input refs: ${a.input_refs ? JSON.stringify(a.input_refs).slice(0, 1500) : 'none'}`,
    ...(a.large_documents ? [a.large_documents] : []),
    'Earlier sections (path and summary; read the document only when your section depends on it):',
    ...(a.earlier.length ? a.earlier.map((r) => `- ${r.section}: ${r.document} - ${r.summary}`) : ['- none yet']),
    'Start from the section GUIDE and the shared contract in `.harness/internal-skills/interface-section-writer/GUIDE.md`.',
    '</interface-section-assignment>'];
  return lines.join('\n');
}
