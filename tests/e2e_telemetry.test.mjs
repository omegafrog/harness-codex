import test from 'node:test';
import { statusWithoutManagedGitignore } from './support/git-status.mjs';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { protectLocalInstallArtifacts } from '../.harness/src/installer/local-exclude.mjs';
import { updateProject } from '../.harness/src/installer/update.mjs';
import { runDoctor } from '../.harness/src/doctor/doctor.mjs';

const sourceRoot = fileURLToPath(new URL('../', import.meta.url));
const guide = '.harness/internal-skills/e2e-telemetry/GUIDE.md';
const script = '.harness/internal-skills/e2e-telemetry/scripts/report.mjs';
const main = '11111111-1111-4111-8111-111111111111';
const child = '22222222-2222-4222-8222-222222222222';
const missing = '33333333-3333-4333-8333-333333333333';
const now = '2026-11-19T00:00:00.000Z';
const earlier = '2026-11-18T00:00:00.000Z';
const event = (type, payload, timestamp = now) => ({ type, payload, timestamp });
const tokens = (id, response_id, input_tokens, timestamp) => event('token_usage_record', {
  thread_id: id, response_id, usage: { input_tokens, cached_input_tokens: 2, output_tokens: 3, reasoning_output_tokens: 1 },
}, timestamp);
const call = (call_id, name, cmd = '') => event('response_item', { type: 'function_call', name, call_id, arguments: JSON.stringify({ cmd }) });
const output = (call_id, text) => event('response_item', { type: 'function_call_output', call_id, output: text });
const compaction = (thread_id, id, timestamp) => event('event_msg', { type: 'item_completed', thread_id, turn_id: 'stage-turn', item: { type: 'ContextCompaction', id } }, timestamp);

test('installed E2E telemetry switches off cleanly and counts observed roots and subagents without copying tool content', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'e2e-telemetry-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const root = join(dir, 'consumer'), codexHome = join(dir, 'codex');
  const claudeHome = join(dir, 'claude');
  const sessions = join(codexHome, 'sessions', '2026', '11', '19');
  await mkdir(root);
  await mkdir(sessions, { recursive: true });
  const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' });
  git('init', '-q');
  await protectLocalInstallArtifacts(root, sourceRoot);
  await updateProject({ sourceRoot, targetRoot: root, initialize: true });
  const rollout = (id, entries) => writeFile(join(sessions, 'rollout-example-' + id + '.jsonl'), entries.map((item) => JSON.stringify(item)).join('\n') + '\n');
  const included = tokens(main, 'first', 10);
  await rollout(main, [
    event('session_meta', { id: main }),
    tokens(main, 'outside', 99, earlier), included, included,
    event('event_msg', { type: 'token_count', info: { total_token_usage: { input_tokens: 999 } } }),
    event('event_msg', { type: 'item_completed', thread_id: main, item: { type: 'SubAgentActivity', kind: 'started', agent_thread_id: child } }, earlier),
    event('event_msg', { type: 'item_completed', thread_id: main, item: { type: 'SubAgentActivity', kind: 'interacted', agent_thread_id: child } }),
    compaction(main, 'old-compaction', earlier),
    event('compacted', { message: 'CANARY_PRIVATE_SUMMARY' }),
    compaction(main, 'main-compaction'), compaction(main, 'main-compaction'),
    call('1', 'exec_command', 'cat CANARY_PRIVATE_PATH'),
    output('1', 'cat: CANARY_PRIVATE_PATH: No such file or directory'),
    call('2', 'exec_command', 'rg --files docs'),
    call('3', 'exec_command', 'npm test'),
    call('4', 'exec_command', 'npm test'),
    call('5', 'list_agents'), output('5', 'unchanged'),
    call('6', 'list_agents'), output('6', 'unchanged'),
    call('7', 'exec_command', "rg 'node --test|npm test' docs"),
  ]);
  await rollout(child, [
    event('session_meta', { id: child, parent_thread_id: main }),
    compaction(main, 'main-compaction'), compaction(child, 'own-compaction'), tokens(child, 'child', 4),
    call('3', 'exec_command', 'npm test'),
    call('7', 'exec_command', 'cat another'),
  ]);
  const run = (enabled, id, extra = []) => JSON.parse(execFileSync(process.execPath, [
    join(root, script), '--root', root, '--run-id', id, ...extra,
  ], { cwd: root, encoding: 'utf8', env: { ...process.env, HARNESS_E2E_TELEMETRY: enabled, CODEX_HOME: codexHome, CLAUDE_CONFIG_DIR: claudeHome } }));
  const reportPath = (id) => join(root, '.io/runtime/e2e', id, 'telemetry.json');

  assert.deepEqual(run('0', 'off', ['--thread', 'intentionally-invalid']), { status: 'disabled' });
  await assert.rejects(readFile(reportPath('off')), { code: 'ENOENT' });
  assert.equal(run('1', 'unobserved').status, 'unavailable');
  assert.equal(JSON.parse(await readFile(reportPath('unobserved'), 'utf8')).workflow_timing.status, 'not_recorded');
  const runtime = join(root, '.io/runtime');
  const orchestrator = join(runtime, 'orchestrator');
  await mkdir(orchestrator, { recursive: true });
  const at = (seconds) => new Date(Date.parse(now) + 1000 * seconds).toISOString();
  const writeRows = (path, rows) => writeFile(path, rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
  const sample = `
    import { recordWorkflowUserWait, startWorkflowSpan } from './.harness/src/observability/workflow-timing.mjs';
    const done = startWorkflowSpan(process.cwd(), 'ticket_readiness');
    done({ stage: 'tactical-code' });
    done({ stage: 'tactical-code' });
    recordWorkflowUserWait(process.cwd(), ${JSON.stringify(at(1))}, ${JSON.stringify(at(4))}, 'requirements');
    recordWorkflowUserWait(process.cwd(), ${JSON.stringify(at(4))}, ${JSON.stringify(at(1))}, 'requirements');
  `;
  const record = (enabled) => execFileSync(process.execPath, ['--input-type=module', '-e', sample], { cwd: root, env: { ...process.env, HARNESS_E2E_TELEMETRY: enabled } });
  const spans = join(orchestrator, 'timing.jsonl');
  record('0');
  await assert.rejects(readFile(spans), { code: 'ENOENT' });
  record('1');
  const recorded = (await readFile(spans, 'utf8')).trim().split('\n').map(JSON.parse);
  assert.deepEqual(recorded.map((row) => row.phase), ['ticket_readiness', 'user_wait']);
  assert.equal(recorded[1].duration_ms, 3000);
  const transitions = [
    ['stage_started', 'first', 'running', null, 1], ['worker_bound', 'first', 'running', null, 2],
    ['stage_finished', 'first', 'failed', 'INVALID_OUTPUT', 5], ['stage_started', 'retry', 'running', null, 6],
    ['worker_bound', 'retry', 'running', null, 7], ['stage_finished', 'retry', 'completed', 'OK', 17],
    ['stage_started', 'later', 'running', null, 18], ['stage_finished', 'later', 'completed', 'OK', 22],
    ['stage_started', 'waiting', 'running', null, 23], ['stage_finished', 'waiting', 'waiting', 'USER_DECISION_REQUIRED', 25],
  ];
  await writeRows(join(orchestrator, 'events.jsonl'), transitions.map(([kind, execution_id, status, code, time], seq) => ({
    kind, execution_id, status, code, at: at(time), stage: 'tactical-code', seq: seq + 1, internal: 'CANARY_PRIVATE_WORKFLOW',
  })));
  await writeRows(spans, [
    { phase: 'local_runner', started_at: earlier, duration_ms: 9999 },
    { phase: 'next_to_spawn', started_at: at(1), duration_ms: 80 },
    { phase: 'ticket_readiness', started_at: at(1), duration_ms: 30 },
    { phase: 'worker_boundary', event: 'SubagentStart', execution_id: 'retry', started_at: at(7) },
    { phase: 'worker_boundary', event: 'SubagentStop', execution_id: 'retry', started_at: at(16) },
    { phase: 'user_wait', started_at: at(25), duration_ms: 7000 },
    { phase: 'user_wait', started_at: at(25), duration_ms: 8000 },
  ]);
  const attempt = join(runtime, 'executions/retry');
  await mkdir(attempt, { recursive: true });
  await writeRows(join(attempt, 'subagents.jsonl'), [
    { event: 'SubagentStart', agent_id: 'review', agent_type: 'tactical_contract_reviewer', session_id: 'reviewer', recorded_at: at(10) },
    { event: 'SubagentStop', agent_id: 'review', agent_type: 'tactical_contract_reviewer', session_id: 'reviewer', recorded_at: at(13), result: 'CANARY_PRIVATE_REVIEW' },
  ]);
  await writeRows(join(attempt, 'native-observations.jsonl'), [
    { event: 'SubagentStart', agent_id: 'worker', agent_type: 'tactical_implementation_agent', session_id: 'worker', observed_at: at(7) },
    { event: 'SubagentStop', agent_id: 'worker', agent_type: 'tactical_implementation_agent', session_id: 'worker', observed_at: at(16) },
  ]);
  await writeFile(join(attempt, 'feedback.json'), JSON.stringify({ gate_rejections: [{ execution_id: 'retry', instruction: 'CANARY_PRIVATE_REJECTION' }] }));
  assert.equal(run('1', 'usage', ['--thread', main, '--thread', main, '--since', now]).status, 'complete');
  const reportText = await readFile(reportPath('usage'), 'utf8');
  const report = JSON.parse(reportText);
  assert.equal(report.threads.length, 2);
  assert.deepEqual(report.tokens, { input_tokens: 14, cached_input_tokens: 4, output_tokens: 6, reasoning_output_tokens: 2 });
  assert.equal(report.calls, 8);
  assert.equal(report.copied_calls_excluded, 1);
  assert.equal(report.compactions, 2);
  assert.equal(report.threads[0].compactions.length, 1);
  assert.deepEqual(report.threads[1].compactions, [{ line: 3, turn_id: 'stage-turn', at: now }]);
  assert.deepEqual(report.candidates, { read: 2, missing_path: 1, search: 2, test: 2, repeated_command: 1, unchanged_agent_list: 1 });
  assert.doesNotMatch(reportText, /CANARY_PRIVATE_|npm test/);
  const timing = report.workflow_timing;
  assert.equal(timing.status, 'recorded');
  assert.deepEqual(timing.durations.provider_worker, { samples: 1, total_ms: 9000, max_ms: 9000 });
  assert.equal(timing.durations.independent_review.total_ms, 3000);
  assert.equal(timing.durations.dispatch_to_binding.total_ms, 2000);
  assert.equal(timing.durations.next_to_spawn.total_ms, 80);
  assert.equal(timing.durations.ticket_readiness.total_ms, 30);
  assert.equal(timing.durations.user_wait.total_ms, 7000);
  assert.equal(timing.durations.local_runner.total_ms, null);
  assert.equal(timing.stage_repeats, 3);
  assert.equal(timing.retries_after_failure, 1);
  assert.equal(timing.first_pass_acceptance_rate, 1 / 3);
  assert.match(await readFile(join(root, '.io/runtime/e2e/usage/telemetry.md'), 'utf8'), /워크플로우 단계 시간/);
  assert.equal(run('1', 'partial', ['--thread', main, '--thread', missing]).status, 'partial');
  assert.equal(JSON.parse(await readFile(reportPath('partial'), 'utf8')).missing[0].thread_id, missing);

  const claudeProject = join(claudeHome, 'projects', 'project');
  const subagents = join(claudeProject, main, 'subagents');
  await mkdir(subagents, { recursive: true });
  const claudeEntry = (type, fields) => ({ type, sessionId: main, timestamp: now, ...fields });
  const bash = { type: 'tool_use', name: 'Bash', id: 'claude-call', input: { command: "rg 'npm test' CANARY_PRIVATE_PATH" } };
  const usage = { input_tokens: 3, cache_read_input_tokens: 7, cache_creation_input_tokens: 2, output_tokens: 2 };
  const assistant = (id, content, overrides = {}) => claudeEntry('assistant', { ...overrides, message: { id, content, usage } });
  await writeFile(join(claudeProject, `${main}.jsonl`), [
    assistant('same', [bash]),
    claudeEntry('assistant', { message: { id: 'same', content: [], usage: { output_tokens: 5 } } }),
  ].map(JSON.stringify).join('\n'));
  await writeFile(join(subagents, 'agent-a1.jsonl'), [
    assistant('same', [bash], { agentId: 'a1' }),
    assistant('own', [{ ...bash, id: 'own-call', input: { command: 'env CI=1 node --import ./setup.mjs --test test.mjs' } }], { agentId: 'a1' }),
    claudeEntry('system', { agentId: 'a1', subtype: 'compact_boundary', uuid: 'compact', content: 'CANARY_PRIVATE_SUMMARY' }),
  ].map(JSON.stringify).join('\n'));
  assert.equal(run('1', 'claude', ['--provider', 'claude-code', '--thread', main, '--since', now]).status, 'complete');
  const claudeText = await readFile(reportPath('claude'), 'utf8');
  const claude = JSON.parse(claudeText);
  assert.deepEqual(claude.tokens, { input_tokens: 24, cached_input_tokens: 14, cache_creation_input_tokens: 4, output_tokens: 7 });
  assert.deepEqual(claude.candidates, { search: 1, test: 1 });
  assert.equal(claude.copied_calls_excluded, 1);
  assert.equal(claude.compactions, 1);
  assert.doesNotMatch(claudeText, /CANARY_PRIVATE_PATH|CANARY_PRIVATE_SUMMARY|npm test/);
  const invalid = spawnSync(process.execPath, [join(root, script), '--root', root, '--run-id', '../outside'], {
    env: { ...process.env, HARNESS_E2E_TELEMETRY: '1' }, encoding: 'utf8',
  });
  assert.notEqual(invalid.status, 0);

  await writeFile(join(root, 'app.txt'), 'project change\n');
  for (const path of [script, guide]) await unlink(join(root, path));
  const diagnostics = (await runDoctor({ root, sourceRoot })).diagnostics;
  for (const path of [script, guide]) assert.ok(diagnostics.some((item) => item.code === 'execution_asset_missing' && item.path.endsWith(path)));
  await updateProject({ sourceRoot, targetRoot: root });
  assert.equal(run('1', 'updated', ['--thread', main]).status, 'complete');
  assert.match(await readFile(join(root, '.harness/internal-skills/e2e-test/GUIDE.md'), 'utf8'), /HARNESS_E2E_TELEMETRY=1/);
  for (const path of [guide, script, '.io/runtime/e2e/updated/telemetry.json', '.io/runtime/e2e/updated/telemetry.md']) git('check-ignore', '-v', path);
  assert.equal(statusWithoutManagedGitignore(root).trim(), '?? app.txt');
  assert.equal(await readFile(join(root, 'app.txt'), 'utf8'), 'project change\n');
});
