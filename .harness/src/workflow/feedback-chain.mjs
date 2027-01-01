import { readFile } from 'node:fs/promises';
import { stageExecutionPaths } from './session-output.mjs';
import { mergeScope, scopeFeedback } from './reopen-scope.mjs';
import { RERUN_FEEDBACK, saidByUser, userWordsIn } from './answer-text.mjs';
import { REWIND_NOTE } from './stage-reopen.mjs';

export const NOTHING_DONE_FEEDBACK = 'The previous attempt stopped before doing this stage\'s work and changed nothing; its explanation is not a finding and is not passed on. Do the whole stage now from the assignment: read every input document you need (section by section when long), write and check the stage\'s documents, run every review the GUIDE requires, then submit. The size of the work is never a reason to return failed or blocked.';
const GO_ON = 'The previous attempt stopped before it finished; its explanation is not a finding and is not passed on. Do what is still to do of what the user asks.';
// "Do the whole stage" is for a stage nobody limited. Next to a request of the user it told the worker to do more than they had asked.
const limited = (text, asked) => (asked ? text.replaceAll(NOTHING_DONE_FEEDBACK, GO_ON) : text);

export const CHAIN_NEWEST_CAP = 3000;
export const CHAIN_OLDER_CAP = 600;
export const CHAIN_TOTAL_CAP = 8000;

const isCompleted = (attempt) => attempt?.status === 'completed' && (attempt.code ?? 'OK') === 'OK';

// Event storming and the design that goes part by part read their state from their own records, so what the runner wrote about earlier attempts tells its worker nothing.
// It gets the reason of this attempt, what the user said since it last asked, and the path of the rest.
export async function briefFeedback({ root, entry, inbound, full, path }) {
  const { feedback, asked } = await composeFeedbackChain({ root, entry, feedback: inbound, scope: null, recorded: true });
  const own = inbound.length > CHAIN_NEWEST_CAP ? `${inbound.slice(0, CHAIN_NEWEST_CAP)}... (trimmed)` : inbound;
  const open = asked.filter((text) => !own.includes(text)), words = [...new Set(userWordsIn(feedback))].filter((text) => !own.includes(text) && !open.includes(text)).map(saidByUser);
  // A request that failed on the way is still the whole job: a retry text that speaks of the stage does not widen it.
  return [limited(own, open.length || words.length || userWordsIn(own).length), ...(open.length ? [`The user asked for the following, newest first, and no attempt has finished it. Do this and nothing beyond it, also where the text above speaks of the whole stage:\n${open.map(saidByUser).join('\n')}`] : []), ...(words.length ? [`The user said before:\n${words.join('\n')}`] : []), ...(full.trim() === own.trim() ? [] : [`Runner text about earlier attempts and changed documents is in ${path}. The commands of this stage tell what is left to do; you do not need it.`])].join('\n\n');
}

// Unresolved reasons of a stage: the inbound feedback and reopen scope of every earlier attempt since its last completed attempt.
// Returns { feedback, scope } for the attempt being prepared; no wording is interpreted.
// `recorded`: the stage keeps its progress in its own record, so an attempt that ended by asking the user has carried out what it was told.
// A plain rerun (RERUN_FEEDBACK) drops the gaps Harness reopened the stage for: a gap that is still real is reported again by the
// stage that needs it. That also holds for later attempts of the same rerun. Feedback the user wrote is always kept.
export async function composeFeedbackChain({ root, entry, feedback, scope, recorded = false }) {
  const attempts = [...(Array.isArray(entry?.attempts) ? entry.attempts : []), ...(entry ? [entry] : [])].filter((a) => a?.execution_id);
  const chain = [];
  for (const attempt of attempts.reverse()) {
    if (isCompleted(attempt) || recorded && attempt.status === 'waiting') break;
    if (!chain.some((c) => c.execution_id === attempt.execution_id)) chain.push(attempt);
  }
  const seen = new Set([String(feedback ?? '').trim()]);
  const lines = [], asked = [];
  let scopeOut = scope ?? null;
  let used = 0;
  let rerun = feedback === RERUN_FEEDBACK;
  for (const attempt of chain) {
    const file = stageExecutionPaths(root, attempt.execution_id).files.feedback;
    const stored = JSON.parse(await readFile(file, 'utf8').catch(() => 'null'));
    if (!stored) continue;
    const given = String(stored.inbound ?? stored.feedback ?? ''), inbound = stored.from_user && !userWordsIn(given).length ? saidByUser(given) : given;
    if (stored.from_user) asked.push(...userWordsIn(inbound).filter((words) => !asked.includes(words)));
    if (inbound === RERUN_FEEDBACK) { rerun = true; continue; }
    const ended = rerun && inbound.startsWith(REWIND_NOTE), said = ended ? userWordsIn(inbound) : [];
    if (ended && !said.length) continue;
    if (!ended && stored.reopen_scope?.ids?.length) scopeOut = scopeOut ? mergeScope(scopeOut, stored.reopen_scope.ids) : { ...stored.reopen_scope, ids: [...new Set(stored.reopen_scope.ids)] };
    const text = ended ? said.map(saidByUser).join('\n') : inbound.trim();
    if (!text || seen.has(text)) continue;
    seen.add(text);
    const cap = lines.length === 0 ? CHAIN_NEWEST_CAP : CHAIN_OLDER_CAP;
    const room = Math.max(0, Math.min(cap, CHAIN_TOTAL_CAP - used));
    const cut = text.length <= room ? text : `${text.slice(0, room)}... (trimmed; full text in ${file})`, kept = userWordsIn(cut);
    // What the user said is never trimmed away with the runner's own text around it.
    const shown = [cut, ...userWordsIn(text).filter((words) => !kept.includes(words)).map(saidByUser)].join('\n');
    used += Math.min(text.length, room);
    lines.push(`- Attempt ${attempt.execution_id} (${attempt.status}${attempt.code ? ` / ${attempt.code}` : ''}) was given:\n${shown}`);
  }
  if (!lines.length && scopeOut === scope) return { feedback, scope, asked };
  const added = scopeOut && scopeOut !== scope && !feedback.includes(scopeFeedback(scopeOut)) ? `\n\n${scopeFeedback(scopeOut)}` : '';
  const body = lines.length ? `\n\nUnresolved earlier feedback of this stage (attempts since its last completed attempt, newest first). Resolve these too:\n${lines.join('\n')}` : '';
  return { feedback: limited(`${feedback}${body}${added}`, asked.length || userWordsIn(feedback).length), scope: scopeOut, asked };
}

