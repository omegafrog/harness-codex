// Whether a tactical-design execution needs code research, decided by Harness instead of the GUIDE: a first design researches as its
// GUIDE says, a rerun without a requested change researches nothing until a reviewer reports something, and any other later run gets
// the earlier results with the source files changed since. Best effort: a failure leaves the GUIDE's default.
import { execFile } from 'node:child_process';
import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { RERUN_FEEDBACK } from './answer-text.mjs';
import { findExecutionInput, planSetIdOf } from './execution-input.mjs';

const run = promisify(execFile);
const RESULT_COUNT = 4, RESULT_BYTES = 20000, CHANGED_CAP = 30;
// A reply this short is a note ("sent to the parent"), not the research.
const RESULT_MIN = 1000;
const NO_SOURCE = [':(exclude)docs', ':(exclude,glob)**/*.md', ':(exclude).harness', ':(exclude).codex', ':(exclude).claude', ':(exclude).agents', ':(exclude).io'];

const readEvents = async (path) => (await readFile(path, 'utf8').catch(() => '')).split('\n').filter(Boolean).flatMap((line) => { try { return [JSON.parse(line)]; } catch { return []; } });
export const inspectedCommit = (text) => /(?:commit|HEAD|커밋)[^0-9a-f\n]{0,20}\b([0-9a-f]{7,40})\b/i.exec(text)?.[1] ?? null;

export async function plainRerun({ session, executionId }) {
  try { return JSON.parse(await readFile(join(session, 'runtime/executions', executionId, 'feedback.json'), 'utf8')).feedback === RERUN_FEEDBACK; } catch { return false; }
}

async function changedSince(root, commit) {
  if (!commit) return null;
  try {
    const { stdout } = await run('git', ['diff', '--name-only', commit, 'HEAD', '--', '.', ...NO_SOURCE], { cwd: root, maxBuffer: 8 * 1024 * 1024 });
    return stdout.split('\n').filter(Boolean);
  } catch { return null; }
}

// Results of earlier tactical-design executions of the same plan set, newest first.
async function earlierResults({ root, session, planSetId, executionId }) {
  const base = join(session, 'runtime/executions');
  const logs = [];
  for (const id of await readdir(base).catch(() => [])) {
    if (!id.startsWith('tactical-design-') || id === executionId) continue;
    const path = join(base, id, 'subagents.jsonl');
    const info = await stat(path).catch(() => null);
    if (info) logs.push({ id, path, at: info.mtimeMs });
  }
  const results = [];
  for (const log of logs.sort((a, b) => b.at - a.at)) {
    if (results.length >= RESULT_COUNT) break;
    const found = (await readEvents(log.path)).filter((e) => e.agent_type === 'code_researcher' && e.event === 'SubagentStop' && typeof e.result === 'string' && e.result.trim().length >= RESULT_MIN);
    if (!found.length) continue;
    const input = await findExecutionInput(root, log.id).then((f) => f.input, () => null);
    if (!input || await planSetIdOf(input).catch(() => null) !== planSetId) continue;
    results.push(...found.reverse().map((e) => ({ execution_id: log.id, at: e.recorded_at ?? null, text: e.result.trim() })));
  }
  return results.slice(0, RESULT_COUNT);
}

// -> the assignment line; '' keeps the GUIDE's default (a first design).
export async function designResearchLine({ root, session, planSetId, executionId }) {
  try {
    if (await plainRerun({ session, executionId })) return 'Code research: start no code_researcher, because no change was requested. Only after a reviewer of this execution reports a finding, start one for the names in that finding, if you cannot settle it by reading the file the finding cites.';
    const results = await earlierResults({ root, session, planSetId, executionId });
    if (!results.length) return '';
    const bodies = results.map((r) => (r.text.length > RESULT_BYTES ? `${r.text.slice(0, RESULT_BYTES)}\n...[truncated]` : r.text).split('\n'));
    const index = [];
    let from = results.length + 4;
    for (const [i, r] of results.entries()) {
      const commit = inspectedCommit(r.text), changed = await changedSince(root, commit);
      const files = changed === null ? 'unknown' : changed.length ? `${changed.slice(0, CHANGED_CAP).join(', ')}${changed.length > CHANGED_CAP ? ` (+${changed.length - CHANGED_CAP} more: git diff --name-only ${commit} HEAD)` : ''}` : 'none';
      index.push(`- lines ${from}-${from + bodies[i].length - 1}: ${r.execution_id}, commit ${commit ?? 'unknown'}, source files changed since: ${files}. Starts: ${r.text.replace(/\s+/g, ' ').slice(0, 160)}`);
      from += bodies[i].length + 1;
    }
    const path = join(session, 'runtime/executions', executionId, 'prior-code-research.md');
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    await writeFile(path, `${['# Earlier code research (unverified hints)', '', ...index, '', ...bodies.map((b) => b.join('\n')).join('\n\n').split('\n')].join('\n')}\n`, { mode: 0o600 });
    return `Code research: earlier results for this design are in ${path} (unverified hints). Read its first ${results.length + 2} lines, an index, then only the ranges you need. Start a code_researcher only for a question they leave open or for a listed changed source file that your change depends on, and name that question or file; otherwise start none.`;
  } catch { return ''; }
}

// Why a code_researcher of this execution may not start now, or null.
export async function researchRefusal({ root, session, planSetId, executionId }) {
  if (!await plainRerun({ session, executionId })) return null;
  const { tacticalContractFindings } = await import('./tactical-contract-review.mjs');
  if ((await tacticalContractFindings({ root, executionId })).length) return null;
  const { designRuleStatus } = await import('./design-rule-check.mjs');
  if ((await designRuleStatus({ root, planSetId, executionId })).conflicts.length) return null;
  const { ensureDesignLedger } = await import('./design-review-ledger.mjs');
  if ((await ensureDesignLedger({ root, planSetId, executionId }).catch(() => null))?.findings.some((f) => f.status === 'open')) return null;
  return 'No code research is due: this rerun has no requested change and no reviewer has reported a finding. Your caller: go on without it; for a single name, read or search the file yourself.';
}
