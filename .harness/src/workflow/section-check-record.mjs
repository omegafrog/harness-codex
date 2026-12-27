// Passed section self-checks of an execution, kept beside its input so harness-check and the agent hook read the same file.
import { appendFile, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { findExecutionInput } from './execution-input.mjs';
import { stagePartsOf, WORKTREE_STAGE } from './worktree-stages.mjs';

const recordPath = async (root, executionId) => {
  const { workspace, path } = await findExecutionInput(root, executionId);
  return join(workspace, dirname(path), 'section-checks.jsonl');
};

export async function recordSectionCheck(root, executionId, section) {
  await appendFile(await recordPath(root, executionId), `${JSON.stringify({ section, passed_at: new Date().toISOString() })}\n`, { mode: 0o600 });
}

export async function domainModelChecked(root, executionId) {
  const text = await readFile(await recordPath(root, executionId), 'utf8').catch(() => '');
  return text.split('\n').some((line) => { try { return stagePartsOf(JSON.parse(line).section).includes(WORKTREE_STAGE.DOMAIN_MODEL); } catch { return false; } });
}
