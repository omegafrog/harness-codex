import { withFix } from './gate-error.mjs';

// One clipping rule for gate rejections, shared by the Claude repair loop and the Codex gate_error envelope.
export const clipText = (value, length) => String(value ?? '').length > length ? `${String(value).slice(0, length)}…` : String(value ?? '');

const clipError = (item) => typeof item === 'string' ? item : clipText(item.message || item.code ? `${item.code ? `${item.code}: ` : ''}${item.message || ''}` : JSON.stringify(item), 500);

// Joined error text of one rejection: at most 12 errors, 500 characters each.
export const gateErrorsText = (rejection) => (rejection.errors || []).slice(0, 12).map(clipError).join('; ');

// Joined schema-error text of a format_error: at most 15 errors, each `expected` clipped to 600 characters.
export const FORMAT_ERROR_LIMIT = 15;
export const FORMAT_EXPECTED_LIMIT = 600;
export const formatErrorsText = (errors) => (errors || []).slice(0, FORMAT_ERROR_LIMIT).map((item) => `${item.path}: ${item.missing ? 'missing required key' : item.rule}${item.expected !== undefined && item.expected !== true ? ` (expected ${clipText(typeof item.expected === 'string' ? item.expected : JSON.stringify(item.expected), FORMAT_EXPECTED_LIMIT)})` : ''}`).join('; ');

// Other gates rejected in the same finish, listed within one 6000-character budget.
export const additionalRejectionsText = (rejection) => clipText((rejection.additional_rejections || []).map((item) => `Also gate ${item.gate} rejected your result: ${gateErrorsText(item)}. Instruction: ${clipText(item.instruction, 900)}`).join(' '), 6000);

// Structured copy of a rejection with the same limits, for a JSON envelope.
export function clipRejection(rejection) {
  if (!rejection || typeof rejection !== 'object') return rejection;
  const out = { ...rejection };
  // A structured error keeps every field (code, id, owner_stage, reason, ...); only its message is clipped. Flattening it to text would drop the fields consumers branch on.
  if (Array.isArray(rejection.errors)) out.errors = rejection.errors.slice(0, 12).map((item) => item && typeof item === 'object' ? (({ why, ...fixed }) => ({ ...fixed, message: clipText(item.message ?? '', 500), why: clipText(why, 500) }))(withFix(item)) : clipError(item));
  if (rejection.instruction !== undefined) out.instruction = clipText(rejection.instruction, 900);
  if (Array.isArray(rejection.additional_rejections)) {
    let budget = 6000;
    out.additional_rejections = [];
    for (const item of rejection.additional_rejections) {
      const clipped = { ...clipRejection({ ...item, additional_rejections: undefined }) };
      delete clipped.additional_rejections;
      const size = JSON.stringify(clipped).length;
      if (size > budget) break;
      budget -= size;
      out.additional_rejections.push(clipped);
    }
    if (!out.additional_rejections.length) delete out.additional_rejections;
  }
  return out;
}

// Rejections of one execution: the repair cap counts per dispatch, while the feedback file keeps every relaunch's history.
export const executionRejectionCount = (rejections, executionId) => (rejections || []).filter((item) => item.execution_id === executionId).length;
