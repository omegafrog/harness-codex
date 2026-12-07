import { tmpdir } from 'node:os';
import './support/trusted-codex-home.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { consumerWorkflow, stakeholderAnalysisDocument } from './support/consumer-workflow.mjs';
import { isStageDocumentTarget, authorsOwnDocuments, assertStageDocumentWriterCompleted, assertUnsubmittedWriterStopped, archiveWriterComposition, authenticateWriterCommand, bindStageDocumentWriter, finishedWriterBatch, prepareWriterBrief, receiveWriterComposition, rollbackStageDocumentWrite, stageDocumentBatch } from '../.harness/src/workflow/stage-documents.mjs';

const json = (value) => JSON.stringify(value) + '\n';
const write = async (path, value) => {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, value);
};
const sourceHook = new URL('../.harness/scripts/harness-write-guard.mjs', import.meta.url);

async function fixture(t) {
  const parent = join(tmpdir(), 'harness-stage-document-writer-tests');
  await mkdir(parent, { recursive: true });
  const root = await mkdtemp(join(parent, 'consumer-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test('a document stage publishes its own drafts after the gates without a writer, and a rejected draft leaves the canonical document untouched', async (t) => {
  const flow = await consumerWorkflow(t, '지도를 확인합니다');
  const { started, base, prepared } = await flow.beginStage('stakeholder-analysis');
  const id = prepared.input.execution_id;
  const stage = flow.specDirectory + '/stakeholder-analysis.md';
  const draft = join(started.document_draft_root, stage);
  const run = (action, args = []) => spawnSync(process.execPath, [join(flow.workspace, '.harness/scripts/harness-native-stage.mjs'), action, ...base, ...args], { cwd: flow.workspace, encoding: 'utf8' });
  await write(draft, '요청자가 지도 확인을 요청함.\n');
  await flow.submitStage({ stage: 'stakeholder-analysis', started }, {
    artifacts: [{ path: stage, kind: 'stakeholder_analysis' }],
    resultExtra: { artifact_contents: [{ name: 'analysis-note.md', kind: 'analysis_note', content: '# 분석\n\n지도 확인이 목적입니다.\n' }] },
  });
  const head = flow.treeGit('rev-parse', 'HEAD');
  const rejected = run('finish');
  assert.equal(rejected.status, 1);
  assert.equal(JSON.parse(rejected.stdout).status, 'gate_error', 'the gate reads the author draft');
  await assert.rejects(readFile(join(flow.workspace, stage), 'utf8'), { code: 'ENOENT' });
  assert.equal(flow.treeGit('rev-parse', 'HEAD'), head);

  await rm(draft);
  await write(draft, stakeholderAnalysisDocument(flow.request));
  const finished = run('finish');
  assert.equal(finished.status, 0, finished.stderr || finished.stdout);
  const result = JSON.parse(finished.stdout);
  assert.equal(result.status, 'completed');
  assert.equal(await readFile(join(flow.workspace, stage), 'utf8'), stakeholderAnalysisDocument(flow.request));
  assert.equal(await readFile(join(flow.workspace, '.io/runtime/executions', id, 'artifacts/analysis-note.md'), 'utf8'), '# 분석\n\n지도 확인이 목적입니다.\n');
  assert.equal(flow.treeGit('rev-list', '--count', `${head.trim()}..HEAD`).trim(), '1');
  assert.equal(flow.treeGit('status', '--short'), '');
  const receipt = JSON.parse(await readFile(join(flow.workspace, '.io/runtime/executions', id, 'document-drafts/written.json'), 'utf8'));
  assert.equal(receipt.agent_id, `${id}-agent`, 'the receipt names the worker that authored the documents');
  assert.equal(run('bind-writer', ['--agent-id', '/root/anyone']).status, 2, 'there is no writer batch to bind');
});

test('Claude writer requires its own tool admission and native start and stop records', async (t) => {
  const root = await fixture(t);
  const id = 'report-execution';
  const writer = 'claude-writer';
  const sessionId = 'claude-parent';
  await write(join(root, '.harness/harness.yaml'), 'agents:\n  claude-code:\n    low_performance_model: haiku\n    low_performance_reasoning_effort: low\n');
  await mkdir(join(root, '.io'));
  const batch = await stageDocumentBatch({ root, input: { skill: 'frontend-design', execution_id: id }, planSetId: 'plan',
    envelope: { result: { artifact_contents: [{ name: 'report.md', kind: 'report', content: '문장 하나의 근거' }] } }, binding: { provider: 'claude-code', model: 'opus' }, allowInline: true });
  assert.equal(batch.binding.model, 'haiku');
  const bound = await bindStageDocumentWriter({ root, id, agentId: writer, workerId: 'designer', parentSessionId: sessionId });
  const [file] = JSON.parse(await readFile(await prepareWriterBrief(root, batch), 'utf8')).files;
  await write(file.output, '작성자가 완성한 문장\n');
  const command = `node .harness/scripts/harness-native-stage.mjs write-documents --execution-id ${id} --agent-id '${writer}'`;
  const hook = (agentId) => {
    const event = { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd: root, agent_id: agentId, agent_type: 'stage_document_writer', session_id: sessionId };
    const result = spawnSync(process.execPath, [sourceHook.pathname], { cwd: root, input: json(event), encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout).hookSpecificOutput;
  };
  assert.equal(hook('designer').permissionDecision, 'deny');
  await assert.rejects(authenticateWriterCommand({ root, id, agentId: writer, env: {} }), /runs only inside the bound stage_document_writer/);
  const proof = /^HARNESS_STAGE_WRITER_PROOF='([^']+)'/.exec(hook(writer).updatedInput.command)[1];
  await authenticateWriterCommand({ root, id, agentId: writer, env: { HARNESS_STAGE_WRITER_PROOF: proof } });
  await receiveWriterComposition({ root, id, agentId: writer });
  const composed = await finishedWriterBatch(root, batch);
  await assert.rejects(assertStageDocumentWriterCompleted(root, composed), /no native completion evidence/);
  const log = join(root, '.io/runtime/executions', id, 'subagents.jsonl');
  for (const event of ['SubagentStart', 'SubagentStop']) {
    await appendFile(log, json({ event, agent_type: 'stage_document_writer', agent_id: writer, session_id: bound.parent_session_id, recorded_at: new Date().toISOString() }));
  }
  await assertStageDocumentWriterCompleted(root, composed);
});

test('changed proposals can replace an unsubmitted batch only after its assigned writer stops', async (t) => {
  const root = await fixture(t), id = 'ticket-revision', path = 'docs/plans/plan/ticket.md';
  await write(join(root, '.harness/harness.yaml'), 'agents:\n  claude-code:\n    low_performance_model: haiku\n    low_performance_reasoning_effort: low\n');
  await mkdir(join(root, '.io'));
  const draft = join(root, '.io/runtime/executions', id, 'document-drafts/workspace', path);
  await write(draft, '첫 초안\n');
  const args = { root, input: { skill: 'to-ticket', execution_id: id }, envelope: {}, planSetId: 'plan', binding: { provider: 'claude-code' }, beforeReview: true };
  const batch = await stageDocumentBatch(args);
  const assignment = await bindStageDocumentWriter({ root, id, agentId: 'writer', workerId: 'author', parentSessionId: 'session' });
  await write(draft, '수정된 초안\n');
  await assert.rejects(stageDocumentBatch(args), /changed after their writer batch/);
  await assert.rejects(assertUnsubmittedWriterStopped(root, batch), /no native completion evidence/);
  const log = join(root, '.io/runtime/executions', id, 'subagents.jsonl');
  for (const event of ['SubagentStart', 'SubagentStop']) await appendFile(log, json({ event, agent_type: 'stage_document_writer', agent_id: assignment.agent_id, session_id: assignment.parent_session_id, recorded_at: new Date().toISOString() }));
  await assertUnsubmittedWriterStopped(root, batch);
  await archiveWriterComposition(root, batch);
  const fresh = await stageDocumentBatch(args);
  assert.notEqual(fresh.batch_id, batch.batch_id);
  assert.equal(Buffer.from(fresh.entries[0].content, 'base64').toString(), '수정된 초안\n');
  assert.equal(await readFile(draft, 'utf8'), '수정된 초안\n');
  assert.ok(await readFile(join(root, '.io/runtime/executions', id, 'document-drafts', `rejected-${batch.batch_id}`, 'batch.json')));
});

test('an interrupted publication restores stage-owned edits without overwriting a later edit', async (t) => {
  const root = await fixture(t);
  const id = 'interrupted';
  const batchDir = join(root, '.io/runtime/executions', id, 'document-drafts');
  const path = 'docs/implementation/plan/api.md';
  const hash = (value) => createHash('sha256').update(value).digest('hex');
  const before = '기존 계약\n';
  const after = '작성된 계약\n';
  await write(join(root, path), after);
  await write(join(batchDir, 'lock'), json({ pid: 2147483647 }));
  await write(join(batchDir, 'rollback.json'), json({ entries: [{ base: 'workspace', path, before: Buffer.from(before).toString('base64'), before_sha256: hash(before), after_sha256: hash(after), mode: 0o644 }] }));
  await write(join(root, path), '사용자 수정\n');
  await assert.rejects(rollbackStageDocumentWrite(root, id), /another edit/);
  assert.equal(await readFile(join(root, path), 'utf8'), '사용자 수정\n');
  await write(join(root, path), after);
  await rollbackStageDocumentWrite(root, id);
  assert.equal(await readFile(join(root, path), 'utf8'), before);
  await assert.rejects(readFile(join(batchDir, 'lock')), { code: 'ENOENT' });
  await assert.rejects(readFile(join(batchDir, 'rollback.json')), { code: 'ENOENT' });
});

test('only the stages whose documents are reviewed before they finish keep an independent writer', () => {
  for (const skill of ['to-ticket', 'sync-contracts']) assert.equal(authorsOwnDocuments(skill), false, skill);
  for (const skill of ['stakeholder-analysis', 'event-storming', 'domain-model', 'tactical-api', 'tactical-data']) assert.equal(authorsOwnDocuments(skill), true, skill);
});

test('a draft the stage does not own is a gate rejection naming each path and its owner stages, not a raw error', async (t) => {
  const flow = await consumerWorkflow(t, '지도를 확인합니다');
  const { started, base } = await flow.beginStage('stakeholder-analysis');
  const stage = flow.specDirectory + '/stakeholder-analysis.md';
  const run = (action, args = []) => spawnSync(process.execPath, [join(flow.workspace, '.harness/scripts/harness-native-stage.mjs'), action, ...base, ...args], { cwd: flow.workspace, encoding: 'utf8' });
  await write(join(started.document_draft_root, stage), stakeholderAnalysisDocument(flow.request));
  await write(join(started.document_draft_root, 'CONTEXT-MAP.md'), '# map\n');
  await write(join(started.document_draft_root, 'docs/contracts/x.md'), '# x\n');
  await flow.submitStage({ stage: 'stakeholder-analysis', started }, { artifacts: [{ path: stage, kind: 'stakeholder_analysis' }] });
  const head = flow.treeGit('rev-parse', 'HEAD');
  const rejected = run('finish');
  assert.equal(rejected.status, 1, rejected.stderr);
  const out = JSON.parse(rejected.stdout);
  assert.equal(out.status, 'gate_error');
  assert.equal(out.code, 'GATE_ERROR');
  assert.equal(out.gate, 'stage_document_ownership_check');
  assert.deepEqual(out.errors.map((e) => [e.code, e.path]), [['UNOWNED_STAGE_DOCUMENT', 'CONTEXT-MAP.md'], ['UNOWNED_STAGE_DOCUMENT', 'docs/contracts/x.md']]);
  assert.deepEqual(out.errors[0].owner_stages, ['bounded-context', 'context-boundary']);
  assert.deepEqual(out.errors[1].owner_stages, ['sync-contracts']);
  assert.match(out.instruction, /CONTEXT-MAP\.md \(owned by bounded-context, context-boundary\)/);
  assert.equal(flow.treeGit('rev-parse', 'HEAD'), head);
  await rm(join(started.document_draft_root, 'CONTEXT-MAP.md'));
  await rm(join(started.document_draft_root, 'docs/contracts/x.md'));
  const finished = run('finish');
  assert.equal(finished.status, 0, finished.stderr || finished.stdout);
});

test('a Codex writer is told to write outputs with apply_patch', async (t) => {
  const root = await fixture(t);
  const event = { hook_event_name: 'PreToolUse', tool_name: 'exec_command', tool_input: { cmd: 'cat a.md b.md > out.md' }, cwd: root, agent_type: 'stage_document_writer', session_id: '00000000-0000-0000-0000-000000000000' };
  const result = spawnSync(process.execPath, [sourceHook.pathname], { cwd: root, input: json(event), encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout).hookSpecificOutput;
  assert.equal(output.permissionDecision, 'deny');
  assert.match(output.permissionDecisionReason, /apply_patch/);
  assert.match(output.permissionDecisionReason, /\*\*\* Add File: <output>/);
  const profile = await readFile(new URL('../.codex/agents/stage_document_writer.toml', import.meta.url), 'utf8');
  assert.match(profile, /apply_patch/);
  assert.match(profile, /\*\*\* Add File:/);
});

async function codexWriterFixture(t) {
  const root = await fixture(t), id = 'to-ticket-codex', path = 'docs/plans/plan/ticket.md';
  await write(join(root, '.harness/harness.yaml'), 'agents:\n  codex:\n    low_performance_model: gpt-6-luna\n    low_performance_reasoning_effort: low\n');
  await mkdir(join(root, '.io'));
  await write(join(root, '.io/runtime/executions', id, 'document-drafts/workspace', path), '초안\n');
  const batch = await stageDocumentBatch({ root, input: { skill: 'to-ticket', execution_id: id }, envelope: {}, planSetId: 'plan', binding: { provider: 'codex', model: 'gpt-6-luna' }, beforeReview: true });
  const home = await mkdtemp(join(tmpdir(), 'harness-writer-codex-home-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const { realpath } = await import('node:fs/promises');
  const cwd = await realpath(root), parent = randomUUID();
  const transcript = async (thread, agentPath, { done = false } = {}) => {
    const meta = { id: thread, cwd, timestamp: new Date().toISOString(), parent_thread_id: parent, source: { subagent: { thread_spawn: { parent_thread_id: parent, depth: 1, agent_role: 'stage_document_writer', agent_path: agentPath } } } };
    const lines = [{ type: 'session_meta', payload: meta }, { type: 'event_msg', payload: { type: 'task_started', turn_id: 't1' } }, { type: 'turn_context', payload: { turn_id: 't1', model: 'gpt-6-luna', effort: 'low' } }];
    if (done) lines.push({ type: 'event_msg', payload: { type: 'task_complete', turn_id: 't1' } });
    await write(join(home, 'sessions/2026/12/07', `rollout-2026-12-07T00-00-00-${thread}.jsonl`), lines.map(json).join(''));
  };
  return { root, id, path, batch, home, parent, transcript };
}

test('a Codex writer may read several proposals at once and apply_patch Add File its brief output', async (t) => {
  const { root, id, batch, home, parent, transcript } = await codexWriterFixture(t);
  const thread = randomUUID();
  await transcript(thread, '/root/ticket_writer');
  await bindStageDocumentWriter({ root, id, agentId: '/root/ticket_writer', workerId: 'to_ticket', parentSessionId: parent });
  const [file] = JSON.parse(await readFile(await prepareWriterBrief(root, batch), 'utf8')).files;
  const hook = (tool_name, tool_input) => {
    const event = { hook_event_name: 'PreToolUse', tool_name, tool_input, cwd: root, agent_id: thread, agent_type: 'stage_document_writer', session_id: thread };
    const result = spawnSync(process.execPath, [sourceHook.pathname], { cwd: root, input: json(event), encoding: 'utf8', env: { ...process.env, CODEX_HOME: home, CODEX_THREAD_ID: thread } });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim() ? JSON.parse(result.stdout).hookSpecificOutput : {};
  };
  assert.notEqual(hook('Bash', { command: `cat ${file.proposal_path} ${file.proposal_path}` }).permissionDecision, 'deny');
  const patch = `*** Begin Patch\n*** Add File: ${file.output}\n+작성된 티켓\n*** End Patch\n`;
  const admitted = hook('apply_patch', { command: patch });
  assert.notEqual(admitted.permissionDecision, 'deny', admitted.permissionDecisionReason);
  assert.equal(hook('apply_patch', { command: patch.replace(file.output, join(root, 'docs/plans/plan/ticket.md')) }).permissionDecision, 'deny');
});

test('a new writer replaces an assignment only after the previous writer stopped without submitting', async (t) => {
  const { root, id, batch, home, parent, transcript } = await codexWriterFixture(t);
  const first = randomUUID();
  await transcript(first, '/root/ticket_writer');
  await bindStageDocumentWriter({ root, id, agentId: '/root/ticket_writer', workerId: 'to_ticket', parentSessionId: parent });
  const previous = process.env.CODEX_HOME;
  process.env.CODEX_HOME = home;
  t.after(() => { process.env.CODEX_HOME = previous; });
  const retry = { root, id, agentId: '/root/ticket_writer_retry', workerId: 'to_ticket', parentSessionId: parent };
  const refused = await bindStageDocumentWriter(retry).then(() => null, (error) => error);
  assert.ok(refused && refused.code !== 'EEXIST', String(refused));
  assert.equal(refused.explained?.code, 'STAGE_DOCUMENT_WRITER_ACTIVE');
  assert.ok(refused.explained.next.length);
  const log = join(root, '.io/runtime/executions', id, 'subagents.jsonl');
  await appendFile(log, json({ event: 'SubagentStop', agent_type: 'stage_document_writer', agent_id: first, session_id: parent, recorded_at: new Date().toISOString() }));
  await assert.rejects(bindStageDocumentWriter(retry), (error) => error.explained?.code === 'STAGE_DOCUMENT_WRITER_ACTIVE');
  await transcript(first, '/root/ticket_writer', { done: true });
  const rebound = await bindStageDocumentWriter(retry);
  assert.equal(rebound.agent_id, '/root/ticket_writer_retry');
  assert.equal(JSON.parse(await readFile(join(root, '.io/runtime/executions', id, 'document-drafts/writer.json'), 'utf8')).agent_id, '/root/ticket_writer_retry');
  assert.equal(batch.batch_id, rebound.batch_id);
});

test('write-documents before composing lists each missing output and keeps the batch for a retry', async (t) => {
  const { root, id, batch, parent, transcript } = await codexWriterFixture(t);
  await transcript(randomUUID(), '/root/ticket_writer');
  await bindStageDocumentWriter({ root, id, agentId: '/root/ticket_writer', workerId: 'to_ticket', parentSessionId: parent });
  const [file] = JSON.parse(await readFile(await prepareWriterBrief(root, batch), 'utf8')).files;
  const error = await receiveWriterComposition({ root, id, agentId: '/root/ticket_writer' }).then(() => null, (caught) => caught);
  assert.equal(error?.explained?.code, 'STAGE_DOCUMENTS_NOT_COMPOSED');
  assert.match(error.message, new RegExp(`\\*\\*\\* Add File: ${file.output.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
  assert.match(error.message, /run the same command again/);
  const drafts = join(root, '.io/runtime/executions', id, 'document-drafts');
  assert.equal(JSON.parse(await readFile(join(drafts, 'writer.json'), 'utf8')).agent_id, '/root/ticket_writer');
  assert.equal(JSON.parse(await readFile(join(drafts, 'batch.json'), 'utf8')).batch_id, batch.batch_id);
});

test('tactical-ui owns ui.md while tactical-api does not and nobody owns ui-handoff.md', () => {
  assert.equal(isStageDocumentTarget('tactical-ui', 'plan', 'docs/implementation/plan/ui.md'), true);
  assert.equal(isStageDocumentTarget('tactical-api', 'plan', 'docs/implementation/plan/ui.md'), false);
  assert.equal(isStageDocumentTarget('tactical-ui', 'plan', 'docs/implementation/plan/ui-handoff.md'), false);
});
