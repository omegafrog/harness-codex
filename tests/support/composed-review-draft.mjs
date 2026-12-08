import { cp, mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { documentDraftRoot } from '../../.harness/src/workflow/stage-documents.mjs';

// ADR-016 D2: the stage worker writes its owned documents directly. This fixture copies the execution's drafts to their
// canonical paths and then writes any `documents` overrides to their owned paths, as the worker would.
export async function composeReviewDraft({ root, executionId, skill, planSetId, documents = {}, github = false }) {
  const config = join(root, '.harness/harness.yaml');
  await mkdir(dirname(config), { recursive: true });
  const tracker = github ? 'tracker:\n  mode: github\n' : '';
  await writeFile(config, `agents:\n  claude-code:\n    low_performance_model: haiku\n    low_performance_reasoning_effort: low\n${tracker}`);
  const drafts = documentDraftRoot(root, executionId);
  if (existsSync(drafts)) await cp(drafts, root, { recursive: true });
  // Session documents (issue drafts) live directly in the session directory; deletions remove the canonical file.
  const session = join(drafts, '..', 'session');
  if (existsSync(session)) await cp(session, join(root, '.io'), { recursive: true });
  const deleted = join(drafts, '..', 'deleted');
  for (const entry of existsSync(deleted) ? await readdir(deleted, { recursive: true, withFileTypes: true }) : []) {
    if (entry.isFile()) await rm(join(root, entry.parentPath.slice(deleted.length + 1), entry.name), { force: true });
  }
  for (const [path, text] of Object.entries(documents)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), text);
    // A pre-D2 draft root still shadows the canonical path for this execution, so it carries the same text.
    if (existsSync(drafts)) { await mkdir(dirname(join(drafts, path)), { recursive: true }); await writeFile(join(drafts, path), text); }
  }
}
