import { createHash } from 'node:crypto';
import { chmod, lstat, mkdir, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { claimHelper, helperFileId } from './harness-ids.mjs';

// Helpers whose full structured reply would otherwise land in the parent worker's context. plan_reviewer is not listed:
// its final message is itself the bound review-attempt contract. stakeholder_persona replies are small candidate lists.
export const HELPER_RESULT_TYPES = new Set(['tactical_contract_reviewer', 'design_consistency_reviewer', 'invariant_boundary_decider', 'code_researcher', 'requirements_gap_reviewer', 'plan_ticket_reviewer']);
// code_researcher returns a prose report, every other listed helper a JSON object.
const TEXT_RESULT_TYPES = new Set(['code_researcher']);
export const HELPER_FINAL_MESSAGE_LIMIT = 4096;

const key = (agentId) => /^[A-Za-z0-9][A-Za-z0-9_-]{0,80}$/.test(agentId) ? agentId : `agent-${createHash('sha256').update(String(agentId)).digest('hex').slice(0, 24)}`;
// The name says the stage, that it is a result, and whose; an execution of an older version keeps the agent id as the name.
export const helperResultRelative = ({ session, executionId, agentId, agentType }) => `runtime/executions/${executionId}/helper-results/${helperFileId({ executionDirectory: join(session, 'runtime/executions', executionId), agentId, kind: 'result' }) ?? key(agentId)}.${TEXT_RESULT_TYPES.has(agentType) ? 'txt' : 'json'}`;

export function helperResultInstruction({ path, agentType }) {
  const body = TEXT_RESULT_TYPES.has(agentType) ? 'the complete report exactly as the GUIDE asks, as plain text' : 'the complete result object exactly as your assignment asks, as one JSON object';
  return [
    'Harness result file contract (it decides how you return and wins over any "reply with" or "final message" wording below or in the GUIDE; they say what to return):',
    `1. Write ${body} to this file with your file-writing tool, and write to no other file: ${path}`,
    `2. Your final message is then only this short JSON, at most 2 KB, without a markdown fence or prose: {"result_path":${JSON.stringify(path)},"verdict":<your verdict, when the result has one>,"summary":"<= 300 characters","findings":["<= 8 items, each <= 200 characters"]}`,
    'Harness reads the file, not the final message. Do not repeat file content in the final message.',
    'If you have no file-writing tool, skip both steps and return the complete result as your final message.',
  ].join('\n');
}

// Creates the directory and returns the session-relative path plus the instruction for the helper.
export async function assignHelperResult({ session, executionId, agentId, agentType }) {
  claimHelper({ executionDirectory: join(session, 'runtime/executions', executionId), agentId, agentType });
  const relative = helperResultRelative({ session, executionId, agentId, agentType });
  const absolute = join(session, relative);
  await mkdir(dirname(absolute), { recursive: true, mode: 0o700 });
  return { relative, absolute, context: helperResultInstruction({ path: absolute, agentType }) };
}

// A final message that is itself the complete result (not the short summary). A helper whose session still runs an older
// agent definition without a file-writing tool can only return this way, so it is accepted instead of sent back.
function completeFinalMessage(agentType, finalText) {
  if (typeof finalText !== 'string' || !finalText.trim()) return false;
  if (TEXT_RESULT_TYPES.has(agentType)) return !/"result_path"\s*:/.test(finalText.slice(0, 200));
  const raw = finalText.trim().replace(/^```(?:json)?\s*|\s*```$/g, '');
  try { const value = JSON.parse(raw); return Boolean(value) && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length > 0 && !Object.hasOwn(value, 'result_path'); } catch { return false; }
}

// The one reader of a helper's full reply. Returns { status, text? }:
// legacy (no path assigned: use the final message), ok (file text), final_message (no usable file, but the final message
// is the complete result), missing, invalid, unsafe.
export async function helperResultText(args) {
  let reply = await readHelperResult(args);
  // A prefilled file nobody touched counts as not written.
  if (reply.status === 'ok' && args.start?.result_template === createHash('sha256').update(reply.text).digest('hex') && completeFinalMessage(args.event?.agent_type, args.finalText)) reply = { path: reply.path, status: 'missing' };
  if (['missing', 'invalid'].includes(reply.status) && completeFinalMessage(args.event?.agent_type, args.finalText)) {
    const { oversize, ...rest } = reply; void oversize;
    return { ...rest, status: 'final_message', file_status: reply.status };
  }
  return reply;
}

async function readHelperResult({ session, executionId, event, start, finalText }) {
  const oversize = typeof finalText === 'string' && Buffer.byteLength(finalText) > HELPER_FINAL_MESSAGE_LIMIT;
  if (!start?.result_path) return { status: 'legacy' };
  const base = { path: start.result_path, ...(oversize ? { oversize: true } : {}) };
  const expected = helperResultRelative({ session, executionId, agentId: event.agent_id, agentType: event.agent_type });
  if (start.result_path !== expected) return { ...base, status: 'unsafe' };
  const absolute = join(session, expected);
  const info = await lstat(absolute).catch(() => null);
  if (!info || !info.isFile() || info.isSymbolicLink() || info.nlink !== 1) return { ...base, status: info ? 'unsafe' : 'missing' };
  const text = await readFile(absolute, 'utf8').catch(() => '');
  await chmod(absolute, 0o600).catch(() => {});
  if (!text.trim()) return { ...base, status: 'missing' };
  if (!TEXT_RESULT_TYPES.has(event.agent_type)) { try { JSON.parse(text); } catch { return { ...base, status: 'invalid' }; } }
  return { ...base, status: 'ok', text };
}

export const helperResultSendBackReason = (reply) => reply.status === 'ok' && reply.oversize
  ? `Your final message is over ${HELPER_FINAL_MESSAGE_LIMIT} bytes. Reply again with only the short JSON {"result_path","verdict","summary","findings"}; the complete result stays in ${reply.path}.`
  : ['missing', 'invalid', 'unsafe'].includes(reply.status)
    ? `The result file ${reply.path} is ${reply.status === 'invalid' ? 'not valid JSON' : reply.status === 'missing' ? 'missing or empty' : 'not a plain file'}. Write the complete result object there with your file-writing tool, then end with the short JSON {"result_path","verdict","summary","findings"}.`
    : null;
