import './support/trusted-codex-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspectUserReply, userWording } from '../.harness/src/workflow/user-inputs.mjs';

const SESSION = '019e0000-0000-7000-8000-0000000000c1';
const SINCE = '2026-11-21T09:00:00.000Z';
const LATER = '2026-11-21T09:05:00.000Z';

async function inspect(t, content, wanted = '승인', read = (options) => inspectUserReply({ ...options, allowPlainReply: true })) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'claude-array-')));
  await mkdir(join(root, '.io'), { recursive: true });
  await writeFile(join(root, '.io/worktree.json'), JSON.stringify({ agent_sessions: { orchestrator: { provider: 'claude-code', session_id: SESSION } } }));
  const previous = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = join(root, 'claude-config');
  t.after(() => { if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = previous; });
  await mkdir(join(root, 'claude-config/projects/p'), { recursive: true });
  const row = { type: 'user', sessionId: SESSION, cwd: root, timestamp: LATER, message: { role: 'user', content } };
  await writeFile(join(root, 'claude-config/projects/p', `${SESSION}.jsonl`), `${JSON.stringify(row)}\n`);
  return read({ root, text: wanted, since: SINCE });
}

test('an SDK-sent array of text blocks is a plain user message for the approval search', async (t) => {
  const result = await inspect(t, [{ type: 'text', text: '승인' }]);
  assert.equal(result.matched, true, JSON.stringify(result.search));
});

test('text beside a tool_result block is not a plain message', async (t) => {
  const result = await inspect(t, [{ type: 'text', text: '승인' }, { type: 'tool_result', tool_use_id: 'x', content: 'ok' }]);
  assert.equal(result.matched, false);
  assert.equal(result.search.counts.plain_user_messages, 0);
});

test('the survey counts an array text message under plain_user_messages when the text differs', async (t) => {
  const result = await inspect(t, [{ type: 'text', text: '다른 말' }]);
  assert.equal(result.matched, false);
  assert.equal(result.search.outcome, 'no_matching_message');
  assert.equal(result.search.counts.plain_user_messages, 1);
});

test('a reply copied with a letter changed gives back the words the user wrote, and no other text does', async (t) => {
  const said = '$orchestrator 요구사항을 승인해. 바뀐 업무만 반영하고, 결과를 보여준 뒤 멈춰줘. 도메인 모델은 아직 시작하지 마.\n\nMessage from another agent\nAgent: X';
  const own = (wanted) => inspect(t, said, wanted, userWording);
  assert.equal(await own('요구사항을 승인해. 바뀐 업무만 반영하고, 결과를 보여준 뒤 멈춰. 도메인 모델은 아직 시작하지 마.'), '요구사항을 승인해. 바뀐 업무만 반영하고, 결과를 보여준 뒤 멈춰줘. 도메인 모델은 아직 시작하지 마.');
  assert.equal(await own('요구사항을 승인해. 바뀐 업무만 반영하고, 결과를 보여준 뒤 멈춰줘.'), null, 'an exact copy needs nothing');
  assert.equal(await own('요구사항을 승인하고 도메인 모델까지 이어서 진행해. 결과는 나중에 보여줘도 돼.'), null, 'words the user did not write');
  assert.equal(await own('승인함'), null, 'a short text has no room for an error');
});
