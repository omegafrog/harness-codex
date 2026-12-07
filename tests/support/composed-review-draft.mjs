import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { persistAuthoredBatch, stageDocumentBatch, writeStageDocumentBatch } from '../../.harness/src/workflow/stage-documents.mjs';

// ADR-016 D2: the stage worker writes its owned documents directly. This fixture applies the execution's drafts through the
// authored batch and then writes any `documents` overrides to their owned paths, as the worker would.
export async function composeReviewDraft({ root, executionId, skill, planSetId, documents = {}, github = false }) {
  const config = join(root, '.harness/harness.yaml');
  await mkdir(dirname(config), { recursive: true });
  const tracker = github ? 'tracker:\n  mode: github\n' : '';
  await writeFile(config, `agents:\n  claude-code:\n    low_performance_model: haiku\n    low_performance_reasoning_effort: low\n${tracker}`);
  const batch = await stageDocumentBatch({ root, input: { execution_id: executionId, skill }, envelope: {}, planSetId });
  if (batch) {
    await writeStageDocumentBatch({ root, batch, planSetId, skill });
    await persistAuthoredBatch(root, batch);
  }
  for (const [path, text] of Object.entries(documents)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), text);
  }
}
