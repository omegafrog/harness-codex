import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeGuardDecision } from '../.harness/scripts/harness-write-guard.mjs';
import { TOOL_LOCK_REASON } from '../.harness/src/workflow/orchestrator-tool-lock.mjs';
import { consumerWorkflow, gitIn } from './support/consumer-workflow.mjs';

const env = { ...process.env };
delete env.HARNESS_STAGE_EXECUTION_ID;

async function worktree({ harness = true } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'tool-lock-'));
  await mkdir(join(root, '.io/runtime/next-launch'), { recursive: true });
  await mkdir(join(root, '.io/runtime/orchestrator'), { recursive: true });
  await writeFile(join(root, '.io/worktree.json'), JSON.stringify({ schema_version: 1, state: 'active', workspace: root }));
  if (harness) {
    await mkdir(join(root, '.harness/scripts'), { recursive: true });
    await writeFile(join(root, '.harness/scripts/harness-native-stage.mjs'), '');
  }
  await mkdir(join(root, '.io/runtime/orchestrator/hook-sessions'), { recursive: true });
  await writeFile(join(root, '.io/runtime/orchestrator/hook-sessions/s'), '');
  await writeFile(join(root, '.io/runtime/orchestrator/state.json'), JSON.stringify({ status: 'running' }));
  await writeFile(join(root, '.io/runtime/next-launch/exec-1.json'), JSON.stringify({ execution_id: 'exec-1', stage_id: 'domain-model', agent_profile: 'workflow_stage' }));
  await writeFile(join(root, '.io/runtime/orchestrator/next-pending.json'), 'null\n');
  // Session 's' invoked the orchestrator skill (recorded marker).
  await mkdir(join(root, '.io/runtime/orchestrator/hook-sessions'), { recursive: true });
  await writeFile(join(root, '.io/runtime/orchestrator/hook-sessions/s'), '');
  return root;
}
const decide = (root, tool, input, extra = {}) => writeGuardDecision({ hook_event_name: 'PreToolUse', session_id: 's', cwd: root, tool_name: tool, tool_use_id: 'c', tool_input: input, ...extra }, env);
const bash = (command) => ({ command });

test('the orchestrator may run next and reply', async () => {
  const root = await worktree();
  try {
    assert.equal(decide(root, 'Bash', bash('node .harness/scripts/harness.mjs next')), null);
    assert.equal(decide(root, 'Bash', bash('node .harness/scripts/harness.mjs next --review')), null);
    assert.equal(decide(root, 'Bash', bash('node .harness/scripts/harness.mjs next --timing on --timing-only')), null);
    assert.equal(decide(root, 'Bash', bash('node .harness/scripts/harness.mjs next --timing off --timing-only')), null);
    assert.equal(decide(root, 'Bash', bash("node .harness/scripts/harness.mjs next --request 'bounded change' --timing on")), null);
    assert.equal(decide(root, 'Bash', bash('node .harness/scripts/harness.mjs next --timing unknown --timing-only')), TOOL_LOCK_REASON);
    assert.equal(decide(root, 'Bash', bash('node .harness/scripts/harness.mjs next --timing on --timing-only; rm extra')), TOOL_LOCK_REASON);
    assert.equal(decide(root, 'Bash', bash('node .harness/scripts/harness.mjs next --review; rm private')), TOOL_LOCK_REASON);
    assert.equal(decide(root, 'Bash', bash('node .harness/scripts/harness.mjs next --take-over')), null);
    assert.equal(decide(root, 'Bash', bash('node .harness/scripts/harness.mjs next --cancel-current')), null);
    assert.equal(decide(root, 'Bash', bash('node .harness/scripts/harness.mjs next --bind-worker /root/workflow_stage')), null);
    assert.equal(decide(root, 'Bash', bash('node .harness/scripts/harness.mjs next --bind-worker ../workflow_stage')), TOOL_LOCK_REASON);
    assert.equal(decide(root, 'Bash', bash("node .harness/scripts/harness.mjs reply --text 'ok; fine' --intent approve")), null);
    assert.equal(decide(root, 'Bash', bash('node .harness/scripts/harness.mjs next && rm x')), TOOL_LOCK_REASON);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('only the recorded refused interface revision may use the native launch fallback', async () => {
  const root = await worktree();
  try {
    const command = "node .harness/scripts/harness-native-stage.mjs launch --stage-id interface --user-revision true --feedback '승인한 설계를 재검토'";
    assert.equal(decide(root, 'Bash', bash(command)), TOOL_LOCK_REASON);
    const dir = join(root, '.io/runtime/orchestrator');
    await writeFile(join(dir, 'state.json'), JSON.stringify({ orchestrator_session_id: 's', status: 'running', current_stage: 'to-ticket', stages: { 'to-ticket': { status: 'failed' }, interface: { status: 'completed', code: 'OK' } } }));
    await writeFile(join(dir, 'last-reply.json'), JSON.stringify({ reply: { intent: 'revise', revise_stage: 'interface', text: '승인한 설계를 재검토' }, handled_as: { status: 'rejected', reason: '{"error":"Feedback target does not match stage state","code":"FEEDBACK_REFUSED"' } }));
    assert.equal(decide(root, 'Bash', bash(command)), null);
    for (const other of [command.replace('재검토', '변경'), command.replace('interface', 'to-ticket'), command + ' --take-over true', command + '; rm x']) assert.equal(decide(root, 'Bash', bash(other)), TOOL_LOCK_REASON, other);
    assert.equal(decide(root, 'Bash', bash(command), { session_id: 'other' }), null, 'an unbound plain session is not governed');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('the orchestrator may update Harness in its own worktree only', async () => {
  const root = await worktree();
  const other = await mkdtemp(join(tmpdir(), 'tool-lock-other-'));
  try {
    await mkdir(join(root, 'harness/bin'), { recursive: true });
    const script = join(root, 'harness/bin/harness-install.mjs');
    await writeFile(script, '');
    await writeFile(join(root, 'harness/bin/other.mjs'), '');
    for (const command of [`node ${script} update --project ${root}`, `node '${script}' update`, `node ${script} update --provider claude-code --no-backup`, 'node harness/bin/harness-install.mjs update --project .', 'npx --yes github:omegafrog/harness-codex update --project .']) assert.equal(decide(root, 'Bash', bash(command)), null, command);
    for (const command of [`node ${script} update --force`, `node ${script} install`, `node ${script} update --project ${other}`, `node ${script} update; rm x`, `node ${join(root, 'harness/bin/missing/harness-install.mjs')} update`, `node ${join(root, 'harness/bin/other.mjs')} update`, `node ${script} update --provider nope`, 'npx --yes github:omegafrog/harness-codex update --project . && rm x', 'npx --yes github:other/repo update']) assert.equal(decide(root, 'Bash', bash(command)), TOOL_LOCK_REASON, command);
  } finally { await rm(root, { recursive: true, force: true }); await rm(other, { recursive: true, force: true }); }
});

test('maintenance checks work while a workflow is active', async () => {
  const root = await worktree();
  const other = await mkdtemp(join(tmpdir(), 'tool-lock-other-'));
  try {
    for (const command of ['git rev-parse --show-toplevel', 'git status --short', 'git status --short --untracked-files=all', 'git status --short --branch', 'git check-ignore -v .harness/scripts/harness.mjs .harness/harness.yaml', 'git check-ignore -v -- .harness/scripts/harness.mjs', 'node .harness/scripts/harness-doctor.mjs --project . --json', 'cat .harness/internal-skills/harness-maintenance/GUIDE.md', `cat ${root}/.codex/skills/harness-update/SKILL.md`, 'test -f .harness/harness-lock.json', 'test -f .codex/harness-lock.json']) assert.equal(decide(root, 'Bash', bash(command)), null, command);
    for (const command of ['git status --short; rm x', 'git check-ignore -v --no-index .harness/a', 'git check-ignore -v ../other', 'git check-ignore -v "$(touch bad)"', 'git check-ignore -v .harness/a; rm x', 'git reset --hard', `node .harness/scripts/harness-doctor.mjs --project ${other} --json`, 'node .harness/scripts/harness-doctor.mjs --json | sh', 'cat .harness/internal-skills/harness-maintenance/GUIDE.md; rm x', 'test -f src/app.js']) assert.equal(decide(root, 'Bash', bash(command)), TOOL_LOCK_REASON, command);
    assert.equal(decide(root, 'Read', { file_path: '.harness/internal-skills/harness-maintenance/GUIDE.md' }), null);
  } finally { await rm(root, { recursive: true, force: true }); await rm(other, { recursive: true, force: true }); }
});

test('the orchestrator may spawn exactly what next issued', async () => {
  const root = await worktree();
  try {
    assert.equal(decide(root, 'Agent', { subagent_type: 'workflow_stage', prompt: 'harness-execution: exec-1' }), null);
    assert.equal(decide(root, 'Agent', { subagent_type: 'general-purpose', prompt: 'harness-execution: exec-1' }), TOOL_LOCK_REASON);
    assert.equal(decide(root, 'Agent', { subagent_type: 'workflow_stage', prompt: 'harness-execution: exec-2' }), TOOL_LOCK_REASON);
    assert.equal(decide(root, 'Agent', { subagent_type: 'workflow_stage', prompt: 'harness-stage: domain-model' }), null, 'legacy dispatch');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('other orchestrator tools are refused with one line', async () => {
  const root = await worktree();
  try {
    for (const command of ['rm docs/model.md', 'node .harness/scripts/harness-native-stage.mjs launch --stage-id x']) assert.equal(decide(root, 'Bash', bash(command)), TOOL_LOCK_REASON, command);
    // The skill's read-only entry step stays allowed so a fresh session can orient (E2E 2026-12-07 claude-2).
    assert.equal(decide(root, 'Bash', bash('node .harness/scripts/harness-context.mjs --entry')), null);
    assert.equal(decide(root, 'Grep', { pattern: 'x' }), TOOL_LOCK_REASON);
    assert.equal(decide(root, 'Read', { file_path: 'src/app.js' }), TOOL_LOCK_REASON);
    // A pending ask frees the session (see the test below), so the pending-artifact read is no longer a lock exception.
    assert.equal(decide(root, 'Read', { file_path: join(root, 'docs/model.md') }), TOOL_LOCK_REASON);
    const saved = join(homedir(), '.claude/projects/-proj/s/tool-results/out.txt');
    assert.equal(decide(root, 'Read', { file_path: saved }), null, 'the session\'s own saved tool output');
    assert.equal(decide(root, 'Read', { file_path: saved.replace('/s/', '/other/') }), TOOL_LOCK_REASON);
    assert.equal(decide(root, 'Read', { file_path: saved.replace('tool-results', 'notes') }), TOOL_LOCK_REASON);
    for (const tool of ['AskUserQuestion', 'request_user_input', 'request_user_input_async', 'functions.request_user_input_async']) {
      assert.equal(decide(root, tool, { questions: [] }), null, tool);
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('subagents and sessions outside a workflow worktree are unaffected', async () => {
  const root = await worktree();
  const plain = await worktree({ harness: false });
  try {
    assert.equal(decide(root, 'Bash', bash('ls'), { agent_id: 'a-1', agent_type: 'workflow_stage' }), null);
    assert.equal(decide(root, 'Grep', { pattern: 'x' }, { agent_id: 'a-1' }), null);
    assert.equal(decide(plain, 'Bash', bash('ls')), null);
    assert.equal(decide(plain, 'Agent', { subagent_type: 'x', prompt: 'y' }), null);
  } finally { await rm(root, { recursive: true, force: true }); await rm(plain, { recursive: true, force: true }); }
});

test('a Harness source checkout can be inspected and repaired during an active workflow', async () => {
  const root = await worktree();
  try {
    await mkdir(join(root, 'bin'), { recursive: true });
    await writeFile(join(root, 'package.json'), JSON.stringify({ name: '@omegafrog/harness-codex' }));
    await writeFile(join(root, 'bin/harness-install.mjs'), '');
    assert.equal(decide(root, 'Bash', bash('rg -n issue .harness')), null);
    assert.equal(decide(root, 'Bash', bash('node --test tests/orchestrator_tool_lock.test.mjs')), null);
    assert.equal(decide(root, 'Read', { file_path: 'package.json' }), null);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('installed consumer permits questions while retaining its workflow tool lock', async (t) => {
  const { workspace } = await consumerWorkflow(t, '게시글 삭제');
  const before = gitIn(workspace)('status', '--short', '--untracked-files=all');
  const installed = await import(join(workspace, '.harness/scripts/harness-write-guard.mjs'));
  await mkdir(join(workspace, '.io/runtime/orchestrator/hook-sessions'), { recursive: true });
  await writeFile(join(workspace, '.io/runtime/orchestrator/hook-sessions/cw'), '');
  await writeFile(join(workspace, '.io/runtime/orchestrator/state.json'), JSON.stringify({ status: 'running' }));
  const check = (tool_name, tool_input) => installed.writeGuardDecision({ hook_event_name: 'PreToolUse', session_id: 'cw', cwd: workspace, tool_name, tool_input }, env);
  assert.equal(check('request_user_input_async', { questions: [] }), null);
  assert.equal(check('Bash', bash('rm app.txt')), TOOL_LOCK_REASON);
  assert.equal(gitIn(workspace)('status', '--short', '--untracked-files=all'), before);
});

test('only sessions started through the orchestrator skill are governed', async () => {
  const root = await worktree();
  try {
    const ls = bash('rm x');
    assert.equal(decide(root, 'Bash', ls, { session_id: 'plain' }), null);
    assert.equal(decide(root, 'Agent', { prompt: 'anything', subagent_type: 'x' }, { session_id: 'plain' }), null);
    assert.equal(decide(root, 'Edit', { file_path: join(root, 'src/app.js') }, { session_id: 'plain' }), null);
    const tp = (name, lines) => { const p = join(root, name); return writeFile(p, lines.map((l) => JSON.stringify(l)).join('\n') + '\nnot json\n').then(() => p); };
    // In Claude Code a `$orchestrator` mention in the prompt is not an invocation; the slash command is.
    const m = await tp('m.jsonl', [{ type: 'user', message: { role: 'user', content: 'You are the Harness orchestrator ($orchestrator skill); run next' } }]);
    assert.equal(decide(root, 'Bash', ls, { session_id: 'sm', transcript_path: m }), null);
    const a = await tp('a.jsonl', [{ type: 'user', message: { role: 'user', content: '<command-name>/orchestrator</command-name> 계속해' } }]);
    assert.equal(decide(root, 'Bash', ls, { session_id: 'sa', transcript_path: a }), TOOL_LOCK_REASON);
    assert.equal(decide(root, 'Bash', ls, { session_id: 'sa' }), TOOL_LOCK_REASON);
    const c = await tp('c.jsonl', [{ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '[$orchestrator 계속해](S1)' }] } }]);
    assert.equal(decide(root, 'Bash', ls, { session_id: 'sc', transcript_path: c }), TOOL_LOCK_REASON);
    const d = await tp('d.jsonl', [
      { type: 'assistant', message: { role: 'assistant', content: 'use $orchestrator' } },
      { type: 'user', message: { role: 'user', content: 'what is the orchestrator doing' } }]);
    assert.equal(decide(root, 'Bash', ls, { session_id: 'sd', transcript_path: d }), null);
    await writeFile(join(root, '.io/runtime/orchestrator/state.json'), JSON.stringify({ orchestrator_session_id: 'se', status: 'running' }));
    assert.equal(decide(root, 'Bash', ls, { session_id: 'se' }), null, 'owning the workflow without invoking the skill is not governed');
    assert.equal(decide(root, 'Bash', ls, { session_id: 's' }), TOOL_LOCK_REASON);
    for (const status of ['completed', 'cancelled', 'failed']) {
      await writeFile(join(root, '.io/runtime/orchestrator/state.json'), JSON.stringify({ orchestrator_session_id: 'se', status }));
      assert.equal(decide(root, 'Bash', ls, { session_id: 'se' }), null);
      assert.equal(decide(root, 'Bash', ls, { session_id: 's' }), null);
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('the orchestrator may read, probe the environment and talk to the user but not do stage work', async () => {
  const root = await worktree();
  try {
    const allowed = ['cat .codex/skills/orchestrator/SKILL.md', 'cat .codex/skills/orchestrator/SKILL.md && git status -sb',
      'cat .io/runtime/executions/tactical-design-1cd5/assignment.md',
      "sed -n '1,240p' .codex/skills/orchestrator/SKILL.md && sed -n '1,220p' .io/runtime/executions/requirements-849a/assignment.md",
      'cat .codex/skills/orchestrator/SKILL.md && node .harness/scripts/harness.mjs next', 'node .harness/scripts/harness-context.mjs',
      'ghostex agent-guide', "ghostex needs-you status 'waiting' --detail 'approve?'", 'ghostex needs-you add x', 'docker info',
      'timeout 30s docker run --rm hello-world', 'graphify query "who calls next"', 'ls 2>/dev/null | wc -l', `cat ${root}/a.md`, 'git log --oneline -5', 'git branch --show-current'];
    for (const command of allowed) assert.equal(decide(root, 'Bash', bash(command)), null, command);
    const blocked = ['node .harness/scripts/harness-native-stage.mjs launch --stage-id x', './gradlew build', 'npm test', 'rm a', 'mv a b', 'cp a b',
      'git commit -m x', 'git add .', 'git checkout x', 'git reset --hard', 'git stash', 'git diff --output=x', "sed -i 's/a/b/' f", "sed -n '1w out' f",
      'tee x', 'echo hi > x', 'echo hi >> x', 'find . -exec rm {} ;', 'find . -delete', 'cat $(ls)', 'cat `ls`', 'cat /etc/passwd', 'cat ../../x',
      'cat foo > bar', 'echo $(rm -rf x)', 'cat a && rm b', 'docker run ubuntu', 'docker rm x', 'graphify build'];
    for (const command of blocked) assert.equal(decide(root, 'Bash', bash(command)), TOOL_LOCK_REASON, command);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('the lock governs only while Harness drives: free with a pending ask or a waiting/blocked/stopped status', async () => {
  const root = await worktree();
  try {
    const dir = join(root, '.io/runtime/orchestrator');
    assert.equal(decide(root, 'Read', { file_path: 'src/app.js' }), TOOL_LOCK_REASON);
    await writeFile(join(dir, 'next-pending.json'), JSON.stringify({ kind: 'ask', code: 'E2E_BLOCKED' }));
    assert.equal(decide(root, 'Read', { file_path: 'src/app.js' }), null);
    assert.equal(decide(root, 'Bash', bash('rm x')), null);
    await writeFile(join(dir, 'next-pending.json'), 'null\n');
    for (const status of ['waiting', 'blocked', 'stopped']) {
      await writeFile(join(dir, 'state.json'), JSON.stringify({ status }));
      assert.equal(decide(root, 'Read', { file_path: 'src/app.js' }), null, status);
    }
    await writeFile(join(dir, 'state.json'), JSON.stringify({ status: 'running' }));
    await rm(join(dir, 'next-pending.json'));
    assert.equal(decide(root, 'Read', { file_path: 'src/app.js' }), TOOL_LOCK_REASON);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('after a resume next the orchestrator may continue only that worker with SendMessage', async () => {
  const root = await worktree();
  try {
    assert.equal(decide(root, 'SendMessage', { to: 'agent-1', message: 'go' }), TOOL_LOCK_REASON, 'no resume yet');
    assert.equal(decide(root, 'ToolSearch', { query: 'select:SendMessage' }), TOOL_LOCK_REASON, 'no resume yet');
    await writeFile(join(root, '.io/runtime/orchestrator/next-resume.json'), JSON.stringify({ execution_id: 'exec-1', agent_id: 'agent-1' }));
    assert.equal(decide(root, 'SendMessage', { to: 'agent-1', message: 'go' }), null);
    assert.equal(decide(root, 'ToolSearch', { query: 'select:SendMessage' }), null);
    assert.equal(decide(root, 'SendMessage', { to: 'agent-2', message: 'go' }), TOOL_LOCK_REASON);
    assert.equal(decide(root, 'ToolSearch', { query: 'select:WebFetch' }), TOOL_LOCK_REASON);
  } finally { await rm(root, { recursive: true, force: true }); }
});
