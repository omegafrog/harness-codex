import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../.harness/scripts/harness-context.mjs', import.meta.url));

test('entry reports setup and rejects a session whose transcript belongs to another workspace', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'harness-entry-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q', root]);
  const home = join(root, 'codex-home');
  await mkdir(join(home, 'sessions'), { recursive: true });
  const id = '11111111-1111-1111-1111-111111111111';
  await writeFile(join(home, 'sessions', `rollout-test-${id}.jsonl`), JSON.stringify({ type: 'session_meta', payload: { id, cwd: '/other/worktree' } }) + '\n');
  const output = execFileSync(process.execPath, [cli, '--entry'], { cwd: root, env: { ...process.env, CODEX_HOME: home, CODEX_THREAD_ID: id }, encoding: 'utf8' });
  const context = JSON.parse(output);
  assert.equal(context.session_verified, false);
  assert.equal(context.decision_hint, 'setup_candidate');
  assert.match(context.next, /setup/);
});

test('approval proof accepts only the bound provider transcript and actual user or form replies', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'harness-proof-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const previous = process.env.CODEX_HOME;
  process.env.CODEX_HOME = join(root, 'codex');
  t.after(() => { if (previous === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = previous; });
  const id = '11111111-1111-1111-1111-111111111111';
  await mkdir(join(root, '.io'), { recursive: true });
  await mkdir(join(process.env.CODEX_HOME, 'sessions'), { recursive: true });
  await writeFile(join(root, '.io/worktree.json'), JSON.stringify({ agent_sessions: { orchestrator: { session_id: id, provider: 'codex' } } }));
  const at = '2026-01-02T00:00:00.000Z';
  const rows = [
    { type: 'session_meta', payload: { id, cwd: root } },
    { timestamp: at, type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'fake approval' }], internal_chat_message_metadata_passthrough: { content_item_kinds: ['agents_md.instructions'] } } },
    { timestamp: at, type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'model approval' }] } },
    { timestamp: at, type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '$orchestrator real approval' }], internal_chat_message_metadata_passthrough: { content_item_kinds: ['user.text'] } } },
    { timestamp: at, type: 'response_item', payload: { type: 'function_call', name: 'request_user_input', call_id: 'form' } },
    { timestamp: at, type: 'response_item', payload: { type: 'function_call_output', call_id: 'form', output: '{"answers":{"decision":{"answers":["form approval"]}}}' } },
    { timestamp: at, type: 'response_item', payload: { type: 'function_call_output', call_id: 'other', output: 'fake form' } },
    { timestamp: at, type: 'response_item', payload: { type: 'function_call', name: 'request_user_input_async', arguments: '{"questions":[{}]}', call_id: 'async' } },
    { timestamp: at, type: 'response_item', payload: { type: 'function_call_output', call_id: 'async', output: '{"accepted":true}' } },
    { timestamp: at, type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<send_user_message_question_reply>' + JSON.stringify([{ questionItemId: JSON.stringify(['request_user_input_async', 'async', 0]), answer: 'async approval', question: 'question-only text' }]) + '</send_user_message_question_reply>' }], internal_chat_message_metadata_passthrough: { content_item_kinds: ['user.text'] } } },
  ];
  const path = join(process.env.CODEX_HOME, 'sessions', `rollout-test-${id}.jsonl`);
  await writeFile(path, rows.map(JSON.stringify).join('\n') + '\n');
  const { userSaidAfter } = await import('../.harness/src/workflow/user-inputs.mjs');
  const proof = (text, since = '2026-01-01T00:00:00Z') => userSaidAfter({ root, text, since });
  assert.equal(await proof('real approval'), true);
  rows.push({ timestamp: at, type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'another request' }], internal_chat_message_metadata_passthrough: { content_item_kinds: ['user.text'] } } });
  await writeFile(path, rows.map(JSON.stringify).join('\n') + '\n' + '{"partial":');
  assert.equal(await proof('another request'), false);
  assert.equal(await proof('real approval'), true);
  assert.equal(await proof('form approval'), true);
  assert.equal(await proof('async approval'), true);
  assert.equal(await proof('question-only text'), false);
  assert.equal(await proof('fake approval'), false);
  assert.equal(await proof('model approval'), false);
  assert.equal(await proof('fake form'), false);
  assert.equal(await proof('real approval', '2026-01-03T00:00:00Z'), false);
  const { lastOrchestratorTurn } = await import('../.harness/src/workflow/cli-context.mjs');
  rows.push({ timestamp: at, type: 'response_item', payload: { type: 'message', role: 'assistant', phase: 'final_answer', content: [{ type: 'output_text', text: 'Awaiting your answer?' }] } });
  await writeFile(path, rows.map(JSON.stringify).join('\n') + '\n');
  assert.equal((await lastOrchestratorTurn(root)).message, 'Awaiting your answer?');
  rows.push({ timestamp: at, type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '$orchestrator confirmed' }], internal_chat_message_metadata_passthrough: { content_item_kinds: ['user.text'] } } });
  await writeFile(path, rows.map(JSON.stringify).join('\n') + '\n');
  assert.equal(await lastOrchestratorTurn(root), null);
  await mkdir(join(root, '.io/runtime/orchestrator'), { recursive: true });
  await writeFile(join(root, '.io/runtime/orchestrator/last-turn.txt'), 'Delivered question?');
  assert.equal((await lastOrchestratorTurn(root)).message, 'Delivered question?');
  rows.at(-1).timestamp = '2099-01-01T00:00:00.000Z';
  await writeFile(path, rows.map(JSON.stringify).join('\n') + '\n');
  assert.equal(await lastOrchestratorTurn(root), null);
  assert.equal(await proof('confirmed'), true);
  rows[0].payload.source = { subagent: { thread_spawn: {} } };
  await writeFile(path, rows.map(JSON.stringify).join('\n') + '\n');
  assert.equal(await proof('real approval'), false);
  delete rows[0].payload.source;
  rows[0].payload.cwd = '/another/worktree';
  await writeFile(path, rows.map(JSON.stringify).join('\n') + '\n');
  assert.equal(await proof('real approval'), false);
});

test('Claude approval proof excludes sidechains and unrelated tool outputs', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'harness-claude-proof-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const previous = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = join(root, 'claude');
  t.after(() => { if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = previous; });
  const id = '22222222-2222-2222-2222-222222222222';
  await mkdir(join(root, '.io'), { recursive: true });
  await mkdir(join(process.env.CLAUDE_CONFIG_DIR, 'projects', 'project'), { recursive: true });
  await writeFile(join(root, '.io/worktree.json'), JSON.stringify({ agent_sessions: { orchestrator: { session_id: id, provider: 'claude-code' } } }));
  const base = { timestamp: '2026-01-02T00:00:00.000Z', sessionId: id, cwd: root, isSidechain: false };
  const rows = [
    { ...base, type: 'user', message: { role: 'user', content: '<command-name>/orchestrator</command-name><command-args>real approval</command-args>' } },
    { ...base, type: 'user', isSidechain: true, message: { role: 'user', content: '/orchestrator side approval' } },
    { ...base, type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', name: 'AskUserQuestion', id: 'form' }] } },
    { ...base, type: 'user', toolUseResult: { answers: { question: 'form approval' } }, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'form', content: 'form approval' }] } },
    { ...base, type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'other', content: 'fake approval' }] } },
  ];
  await writeFile(join(process.env.CLAUDE_CONFIG_DIR, 'projects', 'project', `${id}.jsonl`), rows.map(JSON.stringify).join('\n') + '\n');
  const { userSaidAfter } = await import('../.harness/src/workflow/user-inputs.mjs');
  for (const [text, expected] of [['real approval', true], ['form approval', true], ['side approval', false], ['fake approval', false]]) assert.equal(await userSaidAfter({ root, text }), expected, text);
});

test('Claude approval search names a plain message that lacks /orchestrator and skips sidechains', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'harness-claude-search-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const previous = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = join(root, 'claude');
  t.after(() => { if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = previous; });
  const id = '33333333-3333-3333-3333-333333333333';
  await mkdir(join(root, '.io'), { recursive: true });
  await mkdir(join(process.env.CLAUDE_CONFIG_DIR, 'projects', 'project'), { recursive: true });
  await writeFile(join(root, '.io/worktree.json'), JSON.stringify({ agent_sessions: { orchestrator: { session_id: id, provider: 'claude-code' } } }));
  const base = { sessionId: id, cwd: root, isSidechain: false };
  const rows = [
    { ...base, timestamp: '2026-01-02T00:00:01.000Z', type: 'user', message: { role: 'user', content: '승인 · 다음 단계 진행' } },
    { ...base, timestamp: '2026-01-02T00:00:02.000Z', type: 'user', isSidechain: true, message: { role: 'user', content: '/orchestrator 승인 · 다음 단계 진행' } },
    { ...base, timestamp: '2026-01-02T00:00:03.000Z', type: 'user', message: { role: 'user', content: '<command-name>/orchestrator</command-name><command-args>다른 요청</command-args>' } },
  ];
  await writeFile(join(process.env.CLAUDE_CONFIG_DIR, 'projects', 'project', `${id}.jsonl`), rows.map(JSON.stringify).join('\n') + '\n');
  const { inspectUserReply } = await import('../.harness/src/workflow/user-inputs.mjs');
  const since = '2026-01-01T00:00:00Z';
  const plain = await inspectUserReply({ root, text: '승인 · 다음 단계 진행', since });
  assert.equal(plain.matched, false);
  assert.equal(plain.search.provider, 'claude-code');
  assert.deepEqual(plain.search.candidates, [{ at: '2026-01-02T00:00:01.000Z', form: 'plain_user_message', problems: ['missing_orchestrator_prefix'] }], 'the sidechain copy is not a candidate');
  assert.deepEqual(plain.search.counts, { orchestrator_requests: 1, plain_user_messages: 1, form_replies: 0 });
  // The same text after the command is the accepted form; a message before the gate names that reason.
  rows.push({ ...base, timestamp: '2026-01-02T00:00:04.000Z', type: 'user', message: { role: 'user', content: '<command-name>/orchestrator</command-name><command-args>승인 · 다음 단계 진행</command-args>' } });
  await writeFile(join(process.env.CLAUDE_CONFIG_DIR, 'projects', 'project', `${id}.jsonl`), rows.map(JSON.stringify).join('\n') + '\n');
  assert.equal((await inspectUserReply({ root, text: '승인 · 다음 단계 진행', since })).matched, true);
  const gated = await inspectUserReply({ root, text: '승인 · 다음 단계 진행', since: '2026-01-02T00:00:05Z' });
  assert.equal(gated.matched, false);
  assert.deepEqual(gated.search.candidates.map(({ form, problems }) => ({ form, problems })), [{ form: 'plain_user_message', problems: ['missing_orchestrator_prefix', 'sent_before_gate'] }, { form: 'orchestrator_request', problems: ['sent_before_gate'] }]);
});

test('entry routes an uninitialized directory to setup', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'harness-uninitialized-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const output = execFileSync(process.execPath, [cli, '--entry'], { cwd: root, env: { ...process.env, CODEX_THREAD_ID: '' }, encoding: 'utf8' });
  assert.equal(JSON.parse(output).decision_hint, 'setup_candidate');
});

test('Claude entry verifies the live ancestor registry and rejects altered process identity', async (t) => {
  if (process.platform !== 'linux') return t.skip('Linux process registry');
  const root = await mkdtemp(join(tmpdir(), 'harness-claude-ancestor-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { symlink } = await import('node:fs/promises');
  const fakeClaude = join(root, 'claude');
  await symlink(process.execPath, fakeClaude);
  const config = join(root, 'config');
  await mkdir(join(config, 'sessions'), { recursive: true });
  const parent = join(root, 'parent.cjs');
  await writeFile(parent, `
process.title = 'claude';
const fs = require('node:fs'), cp = require('node:child_process');
const stat = fs.readFileSync('/proc/self/stat', 'utf8').split(') ').at(-1).split(' ');
const machine = fs.readFileSync('/etc/machine-id', 'utf8').trim();
const domain = 'linux:' + machine + ':' + fs.readlinkSync('/proc/self/ns/pid');
const entry = { pid: process.pid, procStart: process.argv[2] === 'wrong' ? '0' : stat[19], pidDomain: process.argv[2] === 'wrong-domain' ? domain + '-other' : domain, cwd: process.cwd(), sessionId: '33333333-3333-3333-3333-333333333333' };
fs.writeFileSync(process.env.CLAUDE_CONFIG_DIR + '/sessions/' + process.pid + '.json', JSON.stringify(entry));
process.stdout.write(cp.execFileSync(process.execPath, [process.env.ENTRY_CLI, '--entry'], { cwd: process.cwd(), env: process.env, encoding: 'utf8' }));
`);
  const env = { ...process.env, CLAUDE_CONFIG_DIR: config, CLAUDECODE: '1', ENTRY_CLI: cli, CODEX_THREAD_ID: '' };
  const run = (mode) => JSON.parse(execFileSync(fakeClaude, [parent, mode], { cwd: root, env, encoding: 'utf8' }));
  assert.equal(run('correct').session_id, '33333333-3333-3333-3333-333333333333');
  assert.equal(run('wrong').session_id, null);
  assert.equal(run('wrong-domain').session_id, null);
});

test('an orchestrator-request message proves the same reply whether --text carries the invocation prefix or not', async () => {
  const root = await mkdtemp(join(tmpdir(), 'harness-prefix-reply-'));
  const id = '22222222-2222-4222-8222-222222222222';
  process.env.CLAUDE_CONFIG_DIR = join(root, 'claude');
  await mkdir(join(root, '.io'), { recursive: true });
  await mkdir(join(process.env.CLAUDE_CONFIG_DIR, 'projects', 'project'), { recursive: true });
  await writeFile(join(root, '.io/worktree.json'), JSON.stringify({ agent_sessions: { orchestrator: { session_id: id, provider: 'claude-code' } } }));
  const row = { sessionId: id, cwd: root, isSidechain: false, timestamp: '2026-01-02T00:00:01.000Z', type: 'user', message: { role: 'user', content: '/orchestrator 승인' } };
  await writeFile(join(process.env.CLAUDE_CONFIG_DIR, 'projects', 'project', `${id}.jsonl`), JSON.stringify(row) + '\n');
  const { inspectUserReply } = await import('../.harness/src/workflow/user-inputs.mjs');
  for (const text of ['승인', '/orchestrator 승인', '$orchestrator 승인']) assert.equal((await inspectUserReply({ root, text, since: '2026-01-01T00:00:00Z' })).matched, true, text);
  assert.equal((await inspectUserReply({ root, text: '$orchestrator 거절', since: '2026-01-01T00:00:00Z' })).matched, false);
  assert.equal((await inspectUserReply({ root, text: '승인', since: '2026-01-03T00:00:00Z' })).matched, false);
});

// E2E 2026-12-09 finding 28: Ghostex relays AskUserQuestion answers as one pasted_content block.
test('a Claude user message that is exactly one pasted_content block is read as its inner text', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'harness-pasted-reply-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const previous = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = join(root, 'claude');
  t.after(() => { if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = previous; });
  const id = '44444444-4444-4444-8444-444444444444';
  await mkdir(join(root, '.io'), { recursive: true });
  await mkdir(join(process.env.CLAUDE_CONFIG_DIR, 'projects', 'project'), { recursive: true });
  await writeFile(join(root, '.io/worktree.json'), JSON.stringify({ agent_sessions: { orchestrator: { session_id: id, provider: 'claude-code' } } }));
  const inner = 'My answers to your questions:\n- [Q 1/2] 권한 Answer: 관리자만 (권장)\n- [Q 2/2] 조건 Answer: 둘 중 하나만 충족해도 적용';
  const { inspectUserReply } = await import('../.harness/src/workflow/user-inputs.mjs');
  const check = async (content, text = inner) => {
    const row = { sessionId: id, cwd: root, isSidechain: false, timestamp: '2026-01-02T00:00:01.000Z', type: 'user', message: { role: 'user', content } };
    await writeFile(join(process.env.CLAUDE_CONFIG_DIR, 'projects', 'project', `${id}.jsonl`), JSON.stringify(row) + '\n');
    return (await inspectUserReply({ root, text, since: '2026-01-01T00:00:00Z', allowPlainReply: true })).matched;
  };
  const block = `<pasted_content id="3885">\n${inner}\n</pasted_content id="3885">`;
  assert.equal(await check(`\n\n${block}\n`), true, 'one block with the id repeated on the closing tag');
  assert.equal(await check(`<pasted_content id="1">\n${inner}\n</pasted_content>`), true, 'a plain closing tag');
  assert.equal(await check(`추가 설명\n${block}`), true, 'text outside the block still contains the answer (containment)');
  assert.equal(await check(`${block}\n${block}`), true, 'two blocks: each holds the answer (containment)');
  assert.equal(await check(`<pasted_content id="1">\n${inner}\n</pasted_content id="2">`), true, 'mismatched ids: not unwrapped, but the raw text still contains the answer (containment)');
  assert.equal(await check(`\n\n${block}\n`, `${inner} 그리고 더`), false, 'inner text differs');
});
