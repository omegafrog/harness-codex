// Harness-side assignment for interface_section_writer. The coordinator's prompt names only workspace_root,
// execution_id and the section; the SubagentStart hook adds everything else, so the coordinator never reads section GUIDEs.
import { join } from 'node:path';
import { existsSync } from 'node:fs';
import { stageExecutionPaths } from './session-output.mjs';

import { documentIndexLines } from './document-index.mjs';
export const INTERFACE_SECTIONS = ['tactical-technology', 'tactical-ui', 'tactical-api', 'tactical-data'];
const TARGETS = { 'tactical-technology': 'technology.md', 'tactical-ui': 'ui.md', 'tactical-api': 'api.md', 'tactical-data': 'data.md' };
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
    return value && INTERFACE_SECTIONS.includes(value.section) ? value : null;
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
