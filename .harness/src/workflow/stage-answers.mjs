// The user's answers and revision requests are the hand-over between the attempts of one stage run: they live in the execution
// directories only until that run completes. What they decided is then in the document, which is the only place a later run or stage
// reads it from. A second copy kept beside the document goes stale when the document changes and is mistaken for the newest word.
import { lstat, readFile, rm, writeFile } from 'node:fs/promises';
import { AGENT_SOURCE, USER_DECISION, USER_SOURCE } from './requirement-defaults.mjs';
import { RERUN_FEEDBACK } from './answer-text.mjs';
import { findExecutionInput } from './execution-input.mjs';
import { sessionOutputPath } from './session-output.mjs';

const ANSWER_FILES = ['pending-answers.json', 'decision-answers.json', 'deferred-answers.json', 'answers.json'];

// References that belong to one run of a stage: nothing in them is about the current documents.
const RUN_KINDS = new Set(['previous_execution_input', 'previous_execution_result', 'previous_review_events', 'answered_question_result',
  'deferred_user_answers_unverified', 'dependency_gap_input', 'dependency_gap_result', 'dependency_gap_answers']);
// The references a new attempt takes over from the attempt before it. After a completed attempt only the documents remain.
export const carriedRefs = (refs, { completed }) => (refs || []).filter((ref) => ref?.kind !== 'upstream_user_revision' && !(completed && RUN_KINDS.has(ref?.kind)));

export const isCompleted = (attempt) => attempt?.status === 'completed' && (attempt.code ?? 'OK') === 'OK';

// Called once a stage run is recorded as completed: the answers of its attempts, and the text of the user's revision requests, are removed.
// Refusals recorded beside a request stay, because the efficiency report counts them. Attempts of another ticket are another run.
export async function dropSettledAnswers({ root, state, stageId, executionId }) {
  const entry = state?.stages?.[stageId];
  if (entry?.execution_id !== executionId || !isCompleted(entry)) return [];
  const planOf = async (id) => (await findExecutionInput(root, id).catch(() => null))?.input?.context ?? {};
  const own = await planOf(executionId), run = [executionId], removed = [];
  for (const attempt of [...(entry.attempts || [])].reverse()) {
    if (!attempt?.execution_id || attempt.execution_id === executionId) continue;
    const { plan_id } = await planOf(attempt.execution_id);
    if ((plan_id ?? null) !== (own.plan_id ?? null)) continue;
    if (isCompleted(attempt)) break;
    run.push(attempt.execution_id);
  }
  for (const id of run) {
    const file = (name) => sessionOutputPath(root, `runtime/executions/${id}/${name}`, { create: false });
    for (const name of ANSWER_FILES) {
      const info = await lstat(file(name)).catch(() => null);
      if (!info?.isFile()) continue;
      await rm(file(name));
      removed.push(`${id}/${name}`);
    }
    if ((await planOf(id)).user_revision !== true) continue;
    const stored = await readFile(file('feedback.json'), 'utf8').then(JSON.parse).catch(() => null);
    if (!stored || typeof stored.feedback !== 'string' || (stored.inbound ?? stored.feedback) === RERUN_FEEDBACK) continue;
    const { feedback: _request, inbound: _inbound, ...rest } = stored;
    if (Array.isArray(rest.gate_rejections) && rest.gate_rejections.length) await writeFile(file('feedback.json'), `${JSON.stringify(rest, null, 2)}\n`, { mode: 0o600 });
    else await rm(file('feedback.json'));
    removed.push(`${id}/feedback.json`);
  }
  return removed;
}

// While a run is open its sources name the question (`<execution-id>:<n>`), which the completion check matches with the answer. The
// answer is gone afterwards, so the finished document says only that the user decided it.
const QUESTION = '`?[a-z][a-z-]*-(?:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|run-\\d+-[a-z0-9]{3,}):\\d+`?';
const CITED = new RegExp(`(?:(?:answers\\.json|사용자 답변)[\\s\`]*)?${QUESTION}(?:\\s*,\\s*${QUESTION})*`, 'g');
const REPEATED = new RegExp(`${USER_DECISION}(?:[\\s,;·]+${USER_DECISION})+`, 'g');
// A row that also holds a proposal of the agent keeps it; only the words of the user leave.
const REQUESTED = /사용자 수정 지시(?:\s*[:：]?\s*(?:“[^”]*”|"[^"]*")|\s*[:：]\s*[^.;|]*[^.;|\s])/g;
// These ids live in stakeholder-analysis.md, which stays: the finished document still names the decision it follows.
const named = (text) => [...new Set(text.match(/\b(?:OPEN|CAND|ISS|INT)-\d+\b/g) ?? [])].join(', ');
// `keep`: moments of use of the discussion result, which have no id and are cited by their name.
export function settleUserSources(text, keep = []) {
  if (typeof text !== 'string') return text;
  let records = false;
  return oneRowEach(text.split('\n').map((line) => {
    if (/^#{1,2}[ \t]/.test(line)) records = /^##[ \t]+7\.[ \t]*출처 기록\s*$/.test(line);
    const row = records ? /^\|([^|]*)\|(.*)\|[ \t]*$/.exec(line) : null;
    if (row && /^[ \t]*[A-Z]+[-:]/.test(row[1]) && !row[2].includes(AGENT_SOURCE) && (USER_SOURCE.test(row[2]) || row[2].match(CITED))) return `|${row[1]}| ${USER_DECISION} | ${[named(row[2]), ...keep.filter((name) => row[2].includes(name))].filter(Boolean).join(', ') || '-'} |`;
    const asked = line.replace(REQUESTED, USER_DECISION);
    const settled = (row ? asked.replaceAll('사용자 수정 지시', USER_DECISION) : asked).replace(CITED, USER_DECISION).replace(/`?answers\.json`?(?:\s*(?:`[^`]*`|<question_id>))?/g, USER_DECISION);
    return (/출처[ \t]*[:：]/.test(settled) && !/^\|/.test(settled) ? settled.replace(/사용자 수정 지시.*$/, USER_DECISION) : settled).replace(REPEATED, USER_DECISION);
  })).join('\n');
}
// The source table of a finished document holds one row for each id the user decided: a run that appended a row left the older one standing.
function oneRowEach(lines) {
  const from = lines.findIndex((line) => /^##[ \t]+7\.[ \t]*출처 기록\s*$/.test(line));
  if (from < 0) return lines;
  const next = lines.findIndex((line, at) => at > from && /^#{1,2}[ \t]/.test(line)), end = next < 0 ? lines.length : next;
  const rows = new Map(), out = [];
  for (const line of lines.slice(from, end)) {
    const row = /^\|[ \t]*([A-Z]+-\d+)[ \t]*\|([^|]*)\|([^|]*)\|[ \t]*$/.exec(line);
    if (!line.trim() && /^\|/.test(out.at(-1) ?? '')) { out.push(line); continue; }
    if (/^\|/.test(line)) while (out.length && !out.at(-1).trim() && /^\|/.test(out.findLast((other) => other.trim()) ?? '')) out.pop();
    if (!row || row[2].trim() !== USER_DECISION) { out.push(line); continue; }
    const refs = row[3].split(',').map((ref) => ref.trim()).filter((ref) => ref && ref !== '-'), at = rows.get(row[1]);
    if (!at) { rows.set(row[1], { index: out.length, refs, line }); out.push(line); continue; }
    if (refs.some((ref) => !at.refs.includes(ref))) { at.refs = [...new Set([...at.refs, ...refs])]; out[at.index] = `| ${row[1]} | ${USER_DECISION} | ${at.refs.join(', ')} |`; }
  }
  return [...lines.slice(0, from), ...out, ...lines.slice(end)];
}
