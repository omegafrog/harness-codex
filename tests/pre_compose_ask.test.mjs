// E2E 2026-12-08 finding 1 (ADR-016 D1/D7): the worktree choice asked on the primary checkout before any workflow exists is
// runner-owned. `next --request` records the ask and the request; a fresh session's `next` sees them in `conversation`,
// and `reply` resolves the choice by option id, never by reading the user's words.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { consumerWorkflow } from './support/consumer-workflow.mjs';

const REQUEST = '계산기 웹 앱 만들어. 유저 인증과 커뮤니티 기능 있어야 해';
const clean = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(CLAUDE|CODEX_THREAD_ID|CODEX_SESSION_ID|HARNESS_PROVIDER_ID|HARNESS_STAGE_EXECUTION_ID)/.test(key)));
function harness(cwd, args) {
  const run = spawnSync(process.execPath, [join(cwd, '.harness/scripts/harness.mjs'), ...args], { cwd, encoding: 'utf8', env: { ...clean, CODEX_THREAD_ID: randomUUID() } });
  assert.equal(run.status, 0, run.stderr || run.stdout);
  return JSON.parse(run.stdout);
}
const composedRequest = async (workspace) => JSON.parse(await readFile(join(workspace, '.io/worktree.json'), 'utf8'));

test('a fresh session answering "new" composes a new workflow with the original request', async (t) => {
  const { primary, workspace } = await consumerWorkflow(t, REQUEST);
  const asked = harness(primary, ['next', '--request', REQUEST, '--plan-set-id', 'calculator']);
  assert.equal(asked.kind, 'ask', JSON.stringify(asked));
  const options = asked.questions[0].options;
  assert.equal(options[0].id, 'new');
  assert.ok(options.length <= 4);
  assert.ok(options.some((option) => option.label.includes(workspace)), JSON.stringify(options));
  // A fresh session knows only the answer: `next` hands it the pending ask and the request.
  const fresh = harness(primary, ['next']);
  assert.equal(fresh.kind, 'ask');
  assert.equal(fresh.conversation.last_ask.request, REQUEST);
  assert.equal(fresh.conversation.last_ask.code, 'WORKTREE_CHOICE');
  const done = harness(primary, ['reply', '--text', '새 workflow 시작', '--choices', JSON.stringify([{ question_id: 'worktree-choice', option_id: 'new' }])]);
  assert.equal(done.kind, 'done', JSON.stringify(done));
  assert.ok(done.workspace && done.workspace !== workspace);
  assert.match(JSON.stringify(await composedRequest(done.workspace)), /calculator/);
  assert.equal(done.conversation.last_reply.text, '새 workflow 시작');
  // The pending ask is resolved: the next fresh `next` no longer asks.
  assert.notEqual(harness(primary, ['next']).kind, 'ask');
});

test('choosing an existing worktree names its path and composes nothing', async (t) => {
  const { primary, workspace } = await consumerWorkflow(t, REQUEST);
  const asked = harness(primary, ['next', '--request', REQUEST]);
  const option = asked.questions[0].options.find((item) => item.label.includes(workspace));
  const done = harness(primary, ['reply', '--text', '기존 거 이어서', '--intent', option.id]);
  assert.equal(done.kind, 'done', JSON.stringify(done));
  assert.equal(done.workspace, workspace);
  assert.match(done.instruction, /cd|change directory/i);
});

test('without a matching worktree the request is composed directly', async (t) => {
  const { primary, workspace } = await consumerWorkflow(t, REQUEST);
  const done = harness(primary, ['next', '--request', '다른 기능 만들어', '--plan-set-id', 'other']);
  assert.equal(done.kind, 'done', JSON.stringify(done));
  assert.ok(done.workspace && done.workspace !== workspace);
});

// E2E 2026-12-08 finding 2: a fresh session gets the user's answer as its turn text and passes it to `next --request`.
test('a fresh session passing the exact option label to next --request resolves the pending choice', async (t) => {
  const { primary, workspace } = await consumerWorkflow(t, REQUEST);
  assert.equal(harness(primary, ['next', '--request', REQUEST, '--plan-set-id', 'calculator']).kind, 'ask');
  const done = harness(primary, ['next', '--request', '새 workflow 시작']);
  assert.equal(done.kind, 'done', JSON.stringify(done));
  assert.ok(done.workspace && done.workspace !== workspace);
  assert.match(JSON.stringify(await composedRequest(done.workspace)), /calculator/);
  assert.equal(done.conversation.last_reply.text, '새 workflow 시작');
});

test('a fresh session passing other text gets the pending ask back marked as the user reply', async (t) => {
  const { primary } = await consumerWorkflow(t, REQUEST);
  harness(primary, ['next', '--request', REQUEST]);
  const asked = harness(primary, ['next', '--request', '음 새로 해줘']);
  assert.equal(asked.kind, 'ask', JSON.stringify(asked));
  assert.equal(asked.code, 'WORKTREE_CHOICE');
  assert.equal(asked.reply_required, true);
  assert.equal(asked.user_message, '음 새로 해줘');
  assert.equal(asked.conversation.last_ask.request, REQUEST);
  assert.match(asked.instruction, /reply/);
});

// E2E 2026-12-08 finding 3: a fresh session runs only `harness-context.mjs --entry`; it must see the pending ask and be told
// to pass the user's message to `next --request`, even when an unrelated worktree reports a record mismatch.
test('entry routing shows the pending ask and routes the user message to next --request', async (t) => {
  const { primary } = await consumerWorkflow(t, REQUEST);
  assert.equal(harness(primary, ['next', '--request', REQUEST]).kind, 'ask');
  const run = spawnSync(process.execPath, [join(primary, '.harness/scripts/harness-context.mjs'), '--entry'], { cwd: primary, encoding: 'utf8', env: { ...clean, CODEX_THREAD_ID: randomUUID() } });
  assert.equal(run.status, 0, run.stderr || run.stdout);
  const entry = JSON.parse(run.stdout);
  assert.equal(entry.pending_ask?.code, 'WORKTREE_CHOICE', run.stdout);
  assert.equal(entry.pending_ask.request, REQUEST);
  assert.ok(entry.pending_ask.questions[0].options.every((option) => typeof option === 'string'));
  assert.match(entry.next, /next --request/);
  assert.ok(run.stdout.length < 4000, `entry stays small: ${run.stdout.length}`);
});
