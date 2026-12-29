// Harness-side assignment for interface_section_writer. The coordinator's prompt names only workspace_root,
// execution_id and the section; the SubagentStart hook adds everything else, so the coordinator never reads section GUIDEs.
import { join } from 'node:path';
import { existsSync, readFileSync } from 'node:fs';
import { stageExecutionPaths } from './session-output.mjs';

import { documentIndexLines } from './document-index.mjs';
import { writeDataSectionInput } from './section-input.mjs';
export const INTERFACE_SECTIONS = ['tactical-technology', 'tactical-api', 'tactical-data'];
const TARGETS = { 'tactical-technology': 'technology.md', 'tactical-api': 'api.md', 'tactical-data': 'data.md' };
// The documents the interface stage owns; a fix may edit any of them.
export const INTERFACE_DOCUMENTS = Object.values(TARGETS);
export const FIX_SECTION = 'fix';
// One writer for a small change to documents that were already reviewed: one writer per section would read the same inputs three times.
export const UPDATE_SECTION = 'update';
export const UPDATE_DELTA_MAX_BYTES = 20_000;
const freezeCommand = (root, executionId) => `node .harness/scripts/harness-design-freeze-check.mjs --workspace-root ${root} --execution-id ${executionId}`;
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
    return value && [...INTERFACE_SECTIONS, FIX_SECTION, UPDATE_SECTION].includes(value.section) ? value : null;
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
  const oldData = hasOldForm(root, sections, 'tactical-data', OLD_DATA);
  const data = sections.find((s) => s.section === 'tactical-data');
  let dataInput = null;
  try { dataInput = root ? writeDataSectionInput({ root, planSetId, oldForm: oldData, oldFile: [data.draft, join(root, data.document)].find((path) => path && existsSync(path)) }) : null; } catch { /* the writer reads the documents itself */ }
  return {
    sections,
    data_input: dataInput,
    freeze_command: root && executionId ? freezeCommand(root, executionId) : null,
    draft_root: draftRoot,
    exec_document: '.harness/agents/EXEC.md',
    feedback_path: feedbackPath,
    input_refs: input?.input_refs || input?.context?.input_refs || null,
    earlier: earlierSectionOutputs(events, executionId),
    old_technology: hasOldForm(root, sections, 'tactical-technology', OLD_TECHNOLOGY),
    old_data: oldData,
    large_documents: root ? documentIndexLines(sections.flatMap((s) => [join(root, s.document), s.draft && join(root, s.draft)].filter(Boolean))) : '',
  };
}

// technology.md used to have one row per Application Service, which collected processing logic. The next writer that owns the document converts it once.
export const OLD_TECHNOLOGY = /^## (?:구성요소별 결정|선택·비교)[ \t]*$/m;
// data.md used to carry classes, wiring, one row per interface and value paths that tactical-design.md and the code own.
export const OLD_DATA = /^## (?:인프라 바인딩|조립·migration|데이터 전달 계약)[ \t]*$/m;
function hasOldForm(root, sections, section, pattern) {
  const { document, draft } = sections.find((s) => s.section === section);
  const file = [draft, root && join(root, document)].find((path) => path && existsSync(path));
  try { return Boolean(file) && pattern.test(readFileSync(file, 'utf8')); } catch { return false; }
}

// Whether a fix may still have work that no ledger lists: consistency conflicts, or gaps a writer reported about a section of this stage.
function reportedWork(events) {
  const parse = (text) => { try { const raw = String(text); return JSON.parse(raw.slice(raw.indexOf('{'), raw.lastIndexOf('}') + 1)); } catch { return null; } };
  return events.some((e) => e.event === 'SubagentStop' && (e.agent_type === 'design_consistency_reviewer' ? parse(e.result)?.conflicts?.length > 0
    : e.agent_type === 'interface_section_writer' && (parse(e.result)?.findings || []).some?.((f) => INTERFACE_SECTIONS.includes(f?.owner_stage))));
}

// Every open finding of this stage with its cited lines, for the one correction pass.
export async function interfaceFixText({ root, planSetId, executionId, events = [], draftRoot }) {
  const { ensureLedger, openFindings, readDocumentTexts, STAGE_OWNERS } = await import('./review-ledger.mjs');
  const { reviewCriteriaDigest } = await import('./review-criteria-digest.mjs');
  const { tacticalContractReviewDocuments } = await import('./tactical-contract-review.mjs');
  const ledger = await ensureLedger({ root, planSetId, executionId, criteria: await reviewCriteriaDigest(root), events: events.filter((e) => e.agent_type === 'tactical_contract_reviewer'), coverage: events.filter((e) => e.agent_type === 'range_review_coverage') });
  let texts = {};
  try { texts = await readDocumentTexts(await tacticalContractReviewDocuments({ root, planSetId, executionId, mode: 'interface' })); } catch {}
  const open = ledger ? openFindings(ledger).filter((f) => STAGE_OWNERS.has(f.owner_stage)) : [];
  const cited = (evidence) => [...String(evidence || '').matchAll(/([\w./-]+\.md):(\d+)/g)].flatMap(([, file, n]) => {
    const path = Object.keys(texts).find((p) => p === file || p.endsWith(`/${file}`) || file.endsWith(`/${p}`));
    return path ? [`    ${path}:${n}: ${(texts[path].split('\n')[Number(n) - 1] || '').slice(0, 600)}`] : [];
  });
  // Nonblocking findings are kept as notes; a writer started for them would only read the documents again.
  if (!open.length && !reportedWork(events) && events.some((e) => e.event === 'SubagentStop' && e.agent_type === 'tactical_contract_reviewer')) {
    const reason = ledger ? 'No blocking finding is open; nonblocking findings are recorded and need no correction.' : 'The first review round is not complete; corrections wait until every reviewer of the round has ended. Submit the stage result to see which review bundles are left.';
    return `<interface-fix-assignment>\nIf your prompt names section "fix": there is nothing to correct, whatever the prompt lists. Read and edit nothing. End immediately and reply exactly ${JSON.stringify({ section: FIX_SECTION, status: 'done', document: '', summary: reason, findings: [] })}\n</interface-fix-assignment>`;
  }
  return ['<interface-fix-assignment>',
    'If your prompt names section "fix": resolve every item below in one pass, editing only what they need. This replaces the one-section rule; reply with section "fix".',
    `Editable documents (under ${draftRoot || 'the workspace root'}): ${INTERFACE_DOCUMENTS.map((d) => `docs/implementation/${planSetId}/${d}`).join(', ')}`,
    ...open.flatMap((f) => [`- ${f.id} (${f.owner_stage}): ${f.summary} | ${f.rationale || ''} | evidence ${f.evidence}`, ...cited(f.evidence)]),
    ...(open.length ? [] : ['- no open findings']),
    '</interface-fix-assignment>'].join('\n');
}

export function interfaceSectionAssignmentText(a) {
  const lines = ['<interface-section-assignment>',
    'Your section is the one named in your prompt. Read only that row and the files it lists; write only that row\'s document (draft path when present) and, for tactical-technology when its GUIDE says so, `.harness/agents/EXEC.md` under the same draft root.',
    ...a.sections.map((s) => `- ${s.section}: GUIDE ${s.guide}; references ${s.references}; document ${s.document}${s.draft ? `; draft ${s.draft}` : ''}`),
    'If your prompt names section "update": make the whole change in all of these documents in one pass. This replaces the one-section rule. Read the feedback and the delta file it names, take the open findings from <interface-fix-assignment>, find the rows they concern with `rg` and edit only those. Read a section GUIDE only when you add a row to its document. Reply with section "update" and `document` naming the edited paths.',
    ...(a.freeze_command ? [`Sections tactical-data, update and fix end with the design-freeze check, which only judges and edits nothing: \`${a.freeze_command}\`. Finish only when it prints ok: true, or report what an earlier stage owns.`] : []),
    ...(a.old_technology ? ['technology.md still has its old form. If your section is tactical-technology or update, convert it once: replace `## 선택·비교` and `## 구성요소별 결정` with the `## 사용 기술` section of the tactical-technology template, one heading with bullets per technology. Search the web for real alternatives as its GUIDE says; do not copy the old candidates. Leave out call order, classes, methods, transaction and failure handling. If such text decides a business result that tactical-design.md does not state, report it as a tactical-design finding instead of dropping it silently.'] : []),
    ...(a.old_data ? ['data.md still has its old form. If your section is tactical-data or update, convert it once to the tactical-data template: shorten `## 저장 상태` to names and add its `저장 인터페이스` column, collect the data architecture decisions the old text and tactical-design.md hold (locks, isolation, outbox, delivery guarantee, read copies, compensation, recovery) into `## 데이터 아키텍처` with reasons and alternatives as the GUIDE says, write `## 보존·일관성 제약` from requirements.md (the old document may lack rules), and delete `## 인프라 바인딩`, `## 조립·migration` and `## 데이터 전달 계약`. Write the new document whole instead of editing row by row. If deleted text decides a business result, failure outcome or transaction boundary that tactical-design.md does not state, report it as a tactical-design finding instead of dropping it silently.'] : []),
    ...(a.data_input ? [`If your section is tactical-data, first read all of ${a.data_input.path} (${Math.round(a.data_input.bytes / 1024)} KB; when one read cannot hold it, lines ${a.data_input.reads.map((range) => range.join('-')).join(', ')} in order). It holds the original text of every INV and EX, every interface, every Application Service with its call order and transaction boundary${a.old_data ? ', and what the old data.md may hold beyond them' : ''}. Do not read requirements.md or tactical-design.md${a.old_data ? ' or the old data.md' : ''} whole or by broad search again; look up there only a name this file does not explain, such as the fields of one model.`] : []),
    `Stage feedback and change note/delta: ${a.feedback_path || 'none'}`,
    `Upstream input refs: ${a.input_refs ? JSON.stringify(a.input_refs).slice(0, 1500) : 'none'}`,
    ...(a.large_documents ? [a.large_documents] : []),
    'Earlier sections (path and summary; read the document only when your section depends on it):',
    ...(a.earlier.length ? a.earlier.map((r) => `- ${r.section}: ${r.document} - ${r.summary}`) : ['- none yet']),
    'Start from the section GUIDE and the shared contract in `.harness/internal-skills/interface-section-writer/GUIDE.md`.',
    '</interface-section-assignment>'];
  return lines.join('\n');
}
