import './support/trusted-codex-home.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { consumerWorkflow, stakeholderAnalysisDocument } from './support/consumer-workflow.mjs';
import { stageDocumentBatch } from '../.harness/src/workflow/stage-documents.mjs';
import { explainError } from '../.harness/src/workflow/stage-cli.mjs';

const write = async (path, value) => {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, value);
};
const repo = new URL('..', import.meta.url).pathname;
const stageCommandFiles = ['.harness/scripts/harness-native-stage.mjs', '.harness/src/workflow/stage-documents.mjs', '.harness/src/workflow/stage-cli.mjs'];

// Every runner-owned error message in the stage command files must map to an explained code; none may reach the generic fallback.
test('every runner error thrown by the native stage commands has an explained code and is never the unclassified fallback', () => {
  const unclassified = [];
  let checked = 0;
  for (const file of stageCommandFiles) {
    const source = readFileSync(join(repo, file), 'utf8');
    for (const match of source.matchAll(/new Error\((['`])((?:\\.|(?!\1).)*)\1/g)) {
      const message = match[2].replace(/\$\{[^}]*\}/g, 'x');
      const explained = explainError(new Error(message), {});
      checked += 1;
      assert.ok(explained.code, message);
      assert.ok(explained.next?.length || explained.user_decision, message);
      if (['UNCLASSIFIED_HARNESS_ERROR', 'HARNESS_ERROR'].includes(explained.code)) unclassified.push(`${file}:${source.slice(0, match.index).split('\n').length} ${message}`);
    }
  }
  assert.ok(checked > 50, `scanned ${checked} throws`);
  assert.deepEqual(unclassified, []);
});

test('an unknown error is reported with the explicit UNCLASSIFIED_HARNESS_ERROR code and an inspect step', () => {
  const explained = explainError(new Error('something nobody anticipated'), {});
  assert.equal(explained.code, 'UNCLASSIFIED_HARNESS_ERROR');
  assert.ok(explained.next.length);
});

test('a reviewed stage whose writer batches were all rejected gets the draft-ready command, not a dead end', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'harness-stage-error-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const id = 'exec-ticket-1';
  await write(join(root, '.io/runtime/executions', id, 'document-drafts/session/runtime/to-ticket/drafts/T-1.md'), '# 티켓\n');
  const input = { execution_id: id, skill: 'to-ticket', context: {} };
  const error = await stageDocumentBatch({ root, input, envelope: {}, planSetId: 'plan-1', binding: { provider: 'codex' }, workerId: 'agent-1' }).then(() => null, (e) => e);
  assert.ok(error, 'expected a refusal');
  assert.equal(error.submission?.code, 'STAGE_DOCUMENT_WRITER_NOT_PREPARED');
  const explained = explainError(error, { executionId: id });
  assert.equal(explained.code, 'STAGE_DOCUMENT_WRITER_NOT_PREPARED');
  assert.ok(explained.next.some((step) => step.includes(`draft-ready --execution-id ${id}`)), JSON.stringify(explained));
  assert.equal(explained.user_decision, undefined);
});

test('an invalid draft submission is a gate rejection to the same worker, not a raw error', async (t) => {
  const flow = await consumerWorkflow(t, '지도를 확인합니다');
  const { started, base } = await flow.beginStage('stakeholder-analysis');
  const stage = flow.specDirectory + '/stakeholder-analysis.md';
  const run = (action, args = []) => spawnSync(process.execPath, [join(flow.workspace, '.harness/scripts/harness-native-stage.mjs'), action, ...base, ...args], { cwd: flow.workspace, encoding: 'utf8' });
  await write(join(started.document_draft_root, stage), stakeholderAnalysisDocument(flow.request));
  // A draft and a deletion marker for the same document are a refused submission.
  await write(join(dirname(started.document_draft_root), 'deleted', stage), '');
  await flow.submitStage({ stage: 'stakeholder-analysis', started }, { artifacts: [{ path: stage, kind: 'stakeholder_analysis' }] });
  const rejected = run('finish');
  assert.equal(rejected.status, 1, rejected.stderr);
  const out = JSON.parse(rejected.stdout);
  assert.equal(out.status, 'gate_error');
  assert.equal(out.gate, 'stage_document_submission_check');
  assert.equal(out.errors[0].code, 'INVALID_STAGE_DOCUMENT_SUBMISSION');
  assert.match(out.instruction, /Fix this in your draft root or result, then submit again/);
  await rm(join(dirname(started.document_draft_root), 'deleted'), { recursive: true });
  const finished = run('finish');
  assert.equal(finished.status, 0, finished.stderr || finished.stdout);
});
