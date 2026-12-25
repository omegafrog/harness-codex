const WIDTHS = [390, 768, 1280, 1440];
const STATES = ['long_korean_name', 'long_id', 'empty_value', 'rows_200', 'empty_list', 'error_response', 'slow_response'];
const HOW = 'Run the missing checks on the running screen and report them in result.self_check; if the environment cannot launch a browser, return blocked/ENVIRONMENT_UNAVAILABLE naming the failing check.';

export function frontendSelfCheckErrors(raw) {
  if (!raw || raw.status !== 'completed') return [];
  const check = raw.result?.self_check;
  if (!check || typeof check !== 'object') return [`result.self_check is missing. ${HOW}`];
  const errors = [];
  const widths = Array.isArray(check.widths) ? check.widths : [];
  const states = Array.isArray(check.data_states) ? check.data_states : [];
  const missingWidths = WIDTHS.filter((w) => !widths.includes(w));
  const missingStates = STATES.filter((s) => !states.includes(s));
  if (missingWidths.length) errors.push(`self_check.widths lacks ${missingWidths.join(', ')}. ${HOW}`);
  if (missingStates.length) errors.push(`self_check.data_states lacks ${missingStates.join(', ')}. ${HOW}`);
  if (check.impeccable_detect_ran !== true) errors.push(`self_check.impeccable_detect_ran is not true. ${HOW}`);
  if (Array.isArray(check.not_run) && check.not_run.length) errors.push(`self_check.not_run lists ${check.not_run.map((n) => n?.check).join(', ')}. ${HOW}`);
  return errors;
}
