import { lstat, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { assertWorkspaceTarget } from '../eval/case-workspace.mjs';
import { parseWorktreeRecord } from './worktrees.mjs';

const ID = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;

export function executionInputPath(planSetId, skill, executionId) {
  if (![planSetId, skill, executionId].every((value) => typeof value === 'string' && ID.test(value))) throw new Error('Invalid execution input identity');
  return `.io/${planSetId}/${skill}/${executionId}/input.json`;
}

export async function executionInputAbsolutePath(root, executionId) {
  const location = await findExecutionInput(root, executionId);
  return join(location.workspace, location.path);
}

export async function writeExecutionInput(root, input, planSetId) {
  const path = executionInputPath(planSetId, input.skill, input.execution_id);
  await assertWorkspaceTarget(root, path);
  await mkdir(dirname(join(root, path)), { recursive: true, mode: 0o700 });
  await assertWorkspaceTarget(root, path);
  await writeFile(join(root, path), JSON.stringify(input, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  layouts.delete(resolve(root));
  return path;
}

// Directory layout (plan x skill) per workspace, reused briefly so one command does not re-list .io for every lookup.
// Candidate files are still lstat-ed on each lookup, so a new input is seen; the layout is dropped on write and after a short TTL.
const LAYOUT_TTL_MS = 1000;
const layouts = new Map();
const parsed = new Map();
export const executionInputScanStats = { layoutScans: 0 };

async function inputLayout(workspace, fresh = false) {
  const cached = layouts.get(workspace);
  if (!fresh && cached && Date.now() - cached.at < LAYOUT_TTL_MS) return cached.index;
  executionInputScanStats.layoutScans += 1;
  const directory = join(workspace, '.io');
  const index = new Map();
  const plans = await readdir(directory, { withFileTypes: true }).catch((error) => { if (error.code === 'ENOENT') return []; throw error; });
  for (const plan of plans.filter((entry) => entry.isDirectory() && ID.test(entry.name))) {
    const skills = await readdir(join(directory, plan.name), { withFileTypes: true });
    for (const skill of skills.filter((entry) => entry.isDirectory() && ID.test(entry.name))) {
      const executions = await readdir(join(directory, plan.name, skill.name), { withFileTypes: true }).catch((error) => { if (error.code === 'ENOENT') return []; throw error; });
      for (const execution of executions) {
        if (!ID.test(execution.name)) continue;
        if (!index.has(execution.name)) index.set(execution.name, []);
        index.get(execution.name).push(executionInputPath(plan.name, skill.name, execution.name));
      }
    }
  }
  layouts.set(workspace, { at: Date.now(), index });
  return index;
}

async function locate(workspace, executionId, fresh) {
  const matches = [];
  for (const path of (await inputLayout(workspace, fresh)).get(executionId) || []) {
    const info = await lstat(join(workspace, path)).catch((error) => { if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null; throw error; });
    if (!info) continue;
    await assertWorkspaceTarget(workspace, path);
    if (!info.isFile() || info.isSymbolicLink() || info.nlink > 1) throw new Error('Unsafe execution input');
    matches.push({ workspace, path, info });
  }
  return matches;
}

export async function findExecutionInput(root, executionId) {
  if (!ID.test(executionId || '')) throw new Error('Invalid execution ID');
  const matches = [];
  for (const workspace of [resolve(root)]) {
    let found = await locate(workspace, executionId, false);
    // A cached index can predate the input, or a second copy; confirm against a fresh listing unless it was just made.
    if (found.length !== 1 && Date.now() - (layouts.get(workspace)?.at ?? 0) > 0) found = await locate(workspace, executionId, true);
    matches.push(...found);
  }
  if (matches.length !== 1) throw Object.assign(new Error(matches.length ? 'Duplicate execution inputs' : 'Execution input not found'), { code: matches.length ? 'EEXIST' : 'ENOENT' });
  const { info, ...match } = matches[0];
  const key = join(match.workspace, match.path);
  const stamp = `${info.ino}:${info.size}:${info.mtimeMs}`;
  const hit = parsed.get(key);
  if (hit?.stamp === stamp) return { ...match, input: structuredClone(hit.input) };
  const text = await readFile(key, 'utf8');
  // A 0-byte input.json is what a host killed mid-write leaves: the execution has no input (absent), not a malformed one.
  if (!text.trim()) throw Object.assign(new Error(`${match.path} is empty (0 bytes), so execution ${executionId} has no input`), { code: 'ENOENT', empty: true });
  let input;
  try { input = JSON.parse(text); } catch (error) { throw new SyntaxError(`${match.path} is not valid JSON (${error.message}); inspect that file and remove it only if it is an incomplete write`); }
  if (input.execution_id !== executionId || match.path.split('/')[2] !== input.skill) throw new Error('Execution input identity mismatch');
  parsed.set(key, { stamp, input });
  return { ...match, input: structuredClone(input) };
}

// The plan set of an execution: the input context, else the worktree record the input points to (older inputs carry no plan_set_id).
export async function planSetIdOf(input) {
  if (input?.context?.plan_set_id) return input.context.plan_set_id;
  const path = input?.context?.worktree_ref || join(input?.session_directory || '', 'worktree.json');
  return readFile(path, 'utf8').then((text) => parseWorktreeRecord(text).plan_set_id || undefined).catch(() => undefined);
}
