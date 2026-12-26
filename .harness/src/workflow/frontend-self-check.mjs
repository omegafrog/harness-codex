import { statSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';

const WIDTHS = [390, 768, 1280, 1440];
const STATES = ['long_korean_name', 'long_id', 'empty_value', 'rows_200', 'empty_list', 'error_response', 'slow_response'];
const HOW = 'Run the missing checks on the running screen and report them in result.self_check; if the environment cannot launch a browser, return blocked/ENVIRONMENT_UNAVAILABLE naming the failing check.';

const fileSize = (path) => { try { const stat = statSync(path); return stat.isFile() ? stat.size : -1; } catch { return -1; } };
const resolveEvidence = (path, directory) => (typeof path !== 'string' || !path.trim() ? null : isAbsolute(path) ? path : resolve(directory || '.', path));

// Absolute paths of the screenshots and video the implementer saved, for the report to the user.
export function frontendEvidence(raw, { directory } = {}) {
  const check = raw?.result?.self_check;
  if (!check) return null;
  const screenshots = (Array.isArray(check.screenshots) ? check.screenshots : []).map((p) => resolveEvidence(p, directory)).filter((p) => p && fileSize(p) > 0);
  const video = resolveEvidence(check.video, directory);
  return { screenshots, video: video && fileSize(video) > 0 ? video : null };
}

export function frontendSelfCheckErrors(raw, { directory } = {}) {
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
  const evidence = frontendEvidence(raw, { directory });
  const where = directory ? ` in ${directory}` : '';
  const SAVE = `Save the screenshots as <state>-<width>.png${where} and the video there, and list their paths in result.self_check.screenshots and video. Do not read them back.`;
  if (!evidence.screenshots.length) errors.push(`self_check.screenshots lists no existing screenshot file. ${SAVE}`);
  else {
    const missing = [1440, 390].filter((w) => !evidence.screenshots.some((p) => p.split(/[\\/]/).pop().includes(`-${w}`)));
    if (missing.length) errors.push(`self_check.screenshots has no screenshot at width ${missing.join(', ')} (file name must contain -1440 / -390). ${SAVE}`);
  }
  if (!evidence.video) errors.push(`self_check.video is missing, does not exist or is empty. ${SAVE}`);
  return errors;
}
