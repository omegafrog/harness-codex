import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeGuardDecision, recordHelperToolOutput, READ_BUDGET_BYTES } from '../.harness/scripts/harness-write-guard.mjs';

async function workspace() {
  const root = await mkdtemp(join(tmpdir(), 'read-budget-'));
  await mkdir(join(root, '.io'), { recursive: true });
  await writeFile(join(root, '.io/worktree.json'), JSON.stringify({ schema_version: 1, state: 'active', workspace: root, session_directory: join(root, '.io') }));
  const big = join(root, 'a.txt');
  await writeFile(big, 'x'.repeat(99) + '\n'.repeat(1)).then(() => writeFile(big, ('y'.repeat(99) + '\n').repeat(1000)));
  return { root, big };
}
const read = (root, file, extra = {}, input = {}) => ({ hook_event_name: 'PreToolUse', session_id: 's', cwd: root, tool_name: 'Read', tool_input: { file_path: file, ...input }, ...extra });
const env = { ...process.env };
delete env.HARNESS_STAGE_EXECUTION_ID;
const reviewer = { agent_id: 'agent-1', agent_type: 'tactical_contract_reviewer' };

const post = (root, extra, response) => ({ hook_event_name: 'PostToolUse', session_id: 's', cwd: root, tool_name: 'Grep', tool_input: {}, tool_response: response, ...extra });

test('real tool output is counted by the post hook and denies every reading tool once over', async () => {
  const { root, big } = await workspace();
  try {
    assert.ok(READ_BUDGET_BYTES > 200 * 1024);
    recordHelperToolOutput(post(root, reviewer, { content: 'x'.repeat(200 * 1024) }), env);
    for (const tool of ['Read', 'Grep', 'Glob', 'Bash']) assert.equal(writeGuardDecision({ ...read(root, big, reviewer), tool_name: tool }, env), null);
    recordHelperToolOutput(post(root, reviewer, 'y'.repeat(100 * 1024)), env);
    for (const tool of ['Read', 'Grep', 'Glob', 'Bash', 'WebFetch', 'WebSearch']) {
      const denied = writeGuardDecision({ ...read(root, big, reviewer), tool_name: tool }, env);
      assert.match(denied, /read budget reached/);
      assert.match(denied, /unverified/);
    }
    assert.doesNotMatch(String(writeGuardDecision({ ...read(root, big, reviewer), tool_name: 'Write', tool_input: { file_path: join(root, '.io/result.json'), content: '{}' } }, env)), /read budget/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('the pre hook alone never adds to the total', async () => {
  const { root, big } = await workspace();
  try {
    for (let i = 0; i < 5; i += 1) assert.equal(writeGuardDecision(read(root, big, reviewer), env), null);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('non-helpers and unidentified callers are never limited', async () => {
  const { root, big } = await workspace();
  try {
    for (let i = 0; i < 5; i += 1) assert.equal(writeGuardDecision(read(root, big, { agent_id: 'w-1', agent_type: 'general-purpose' }), env), null);
    for (let i = 0; i < 5; i += 1) assert.equal(writeGuardDecision(read(root, big), env), null);
    recordHelperToolOutput(post(root, { agent_id: 'w-1', agent_type: 'general-purpose' }, 'z'.repeat(400 * 1024)), env);
    assert.equal(writeGuardDecision(read(root, big, { agent_id: 'w-1', agent_type: 'general-purpose' }), env), null);
  } finally { await rm(root, { recursive: true, force: true }); }
});
