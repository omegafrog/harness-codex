import './support/trusted-codex-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { RERUN_FEEDBACK } from '../.harness/src/workflow/answer-text.mjs';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { transformSourceContent } from '../.harness/src/installer/transforms.mjs';
import { STAGE_CONTRACT } from '../.harness/src/installer/stage-contract.mjs';
import { FRESH_AGENT_TYPES, HELPER_SKILLS, freshAgentDecision, helperBinding, helperSpawnBindings } from '../.harness/scripts/harness-fresh-agent.mjs';
import { SOLO_STAGE_SKILLS, resolveSkillBinding, stageAgentProfile } from '../.harness/src/workflow/stage-runtime.mjs';
import { checklistBlock } from '../.harness/src/workflow/stage-references.mjs';
import { CODEX_ASSIGNMENT_BUDGET_CHARS, buildAssignment, inlineSchema, writeAssignmentFile, guideReadRanges } from '../.harness/src/workflow/stage-assignment.mjs';
import { writeOutputSchema } from '../.harness/src/workflow/output-schema.mjs';
import { spawnInstruction } from '../.harness/src/workflow/stage-cli.mjs';
import { consumerWorkflow, sourceRoot } from './support/consumer-workflow.mjs';
import { quietDiscussion } from './support/discussion.mjs';

const read = (path) => readFile(join(sourceRoot, path), 'utf8');
const scratch = async (t) => { const dir = await mkdtemp(join(tmpdir(), 'harness-assign-')); t.after(() => rm(dir, { recursive: true, force: true })); return dir; };

test('solo stages run on the profile without Agent, for every provider, and only with the profile installed', async (t) => {
  const root = await scratch(t);
  assert.equal(await stageAgentProfile({ root, profile: null, skill: 'bounded-context', provider: 'claude-code' }), 'workflow_stage', 'an install without the solo profile keeps workflow_stage');
  assert.equal(await stageAgentProfile({ root, profile: null, skill: 'bounded-context', provider: 'codex' }), 'workflow_stage', 'Codex without the solo profile keeps workflow_stage');
  await mkdir(join(root, '.codex/agents'), { recursive: true });
  await writeFile(join(root, '.codex/agents/workflow_stage_solo.toml'), 'name = "workflow_stage_solo"\n');
  for (const skill of SOLO_STAGE_SKILLS) assert.equal(await stageAgentProfile({ root, profile: null, skill, provider: 'claude-code' }), 'workflow_stage_solo', skill);
  for (const skill of SOLO_STAGE_SKILLS) assert.equal(await stageAgentProfile({ root, profile: null, skill, provider: 'codex' }), 'workflow_stage_solo', `${skill} on Codex`);
  for (const skill of ['stakeholder-analysis', 'event-storming', 'requirements-fix', 'domain-model', 'tactical-technology', 'tactical-design']) assert.equal(await stageAgentProfile({ root, profile: null, skill, provider: 'claude-code' }), 'workflow_stage', skill);
  assert.equal(await stageAgentProfile({ root, profile: 'to_ticket', skill: 'bounded-context', provider: 'claude-code' }), 'to_ticket', 'a declared role is kept');
});

test('no solo stage GUIDE delegates to a helper agent', async () => {
  for (const skill of SOLO_STAGE_SKILLS) {
    const text = await read(`.harness/internal-skills/${skill}/GUIDE.md`);
    assert.doesNotMatch(text, /code_researcher|diagram_creator|stakeholder_persona|code-research/, `${skill} delegates`);
  }
});

test('requirements-fix starts the independent gap reviewer, so it keeps the profile with the Agent tool on both providers', async () => {
  assert.ok(!SOLO_STAGE_SKILLS.includes('requirements-fix'));
  assert.match(await read('.harness/internal-skills/requirements/GUIDE.md'), /requirements_gap_reviewer/);
  assert.match(await read('.codex/agents/workflow_stage.toml'), /^name = "workflow_stage"$/m);
});

test('the solo profile differs from workflow_stage only by name and by the Agent tool', async () => {
  const stage = await read('.codex/agents/workflow_stage.toml'), solo = await read('.codex/agents/workflow_stage_solo.toml');
  assert.equal(solo.replaceAll('workflow_stage_solo', 'workflow_stage').replace(/^description = .*$/m, ''), stage.replace(/^description = .*$/m, ''));
  assert.match(solo, /^sandbox_mode = "workspace-write"$/m);
  assert.match(solo, /\[skills\]\ninclude_instructions = false/);
  const withAgent = transformSourceContent(Buffer.from(stage), 'claude-agent-v1'), without = transformSourceContent(Buffer.from(solo), 'claude-agent-v1');
  assert.match(withAgent, /^tools: Bash, Read, Edit, Write, Agent$/m);
  assert.match(without, /^tools: Bash, Read, Edit, Write$/m);
  assert.match(without, /^name: workflow_stage_solo$/m);
  assert.ok(without.includes(STAGE_CONTRACT.slice(0, 200)), 'the stage contract is injected');
  for (const type of ['workflow_stage', 'workflow_stage_solo']) assert.ok(FRESH_AGENT_TYPES.includes(type));
  assert.match(await read('.harness/src/workflow/execution-audit.mjs'), /'workflow_stage', 'workflow_stage_solo'/);
});

test('the stage contract delegates code research to a worker with a subagent tool, never tells one without it to give up, and points at the assignment file', () => {
  assert.match(STAGE_CONTRACT, /Code research: this rule covers source and test facts only; the documents your input lists .* are your inputs, so read every one you need yourself/);
  assert.match(STAGE_CONTRACT, /When you have a subagent tool \(Agent on Claude Code, spawn_agent on Codex\) and need facts/);
  assert.match(STAGE_CONTRACT, /not being able to delegate is never a reason to return `blocked`, `failed` or `DEPENDENCY_INCOMPLETE`/);
  assert.doesNotMatch(STAGE_CONTRACT, /read only the files you edit and the few files the GUIDE names/);
  assert.match(STAGE_CONTRACT, /when the caller gives an `assignment_path`, read only that file/);
});

test('the Claude ticket implementation profile drops the Codex-only, document and question rules; every other profile keeps the full contract', async () => {
  const toml = (name) => read(`.codex/agents/${name}.toml`);
  const claude = transformSourceContent(Buffer.from(await toml('tactical_implementation_agent')), 'claude-agent-v1');
  const codex = transformSourceContent(Buffer.from(await toml('tactical_implementation_agent')), 'codex-assets-v2');
  assert.match(claude, /^tools: Bash, Read, Edit, Write, Grep, Glob, Agent$/m);
  for (const gone of ['assignment_path', 'receive_command', 'Stage documents', 'document_draft_root', 'a bound result submission command', 'no listed area']) assert.ok(!claude.includes(gone), `Claude profile still says "${gone}"`);
  assert.match(claude, /- Submit: there is no receive command\. Your final message is the one JSON object/);
  assert.match(claude, /- Questions: this stage never asks the user: return `result\.questions` as `\[\]`/);
  assert.match(claude, /Gate rejection retry/);
  assert.match(claude, /- Gates: the runner runs every completion gate/);
  // The status and code pairing is stated once, by the schema; the profile only keeps what the schema cannot say.
  assert.doesNotMatch(claude, /Keep status and code paired/);
  assert.ok(claude.length < codex.length - 1000, `${claude.length} of ${codex.length}`);
  // Codex keeps its assignment file and receive command, and drops only the document and question rules.
  for (const kept of ['`assignment_path`', 'receive_command']) assert.ok(codex.includes(kept), `Codex profile lost "${kept}"`);
  for (const gone of ['Stage documents', '\n- Questions:']) assert.ok(!codex.includes(gone), `Codex profile still says "${gone}"`);
  // A Claude profile that writes documents or asks keeps the full contract, byte for byte.
  for (const name of ['workflow_stage', 'to_ticket', 'tactical_designer', 'frontend_implementation_agent', 'implementation_agent']) {
    const text = transformSourceContent(Buffer.from(await toml(name)), 'claude-agent-v1');
    for (const kept of ['assignment_path', 'Stage documents', 'receive_command']) assert.ok(text.includes(kept), `${name} lost "${kept}"`);
    assert.ok(text.includes(STAGE_CONTRACT), `${name} has the unchanged contract`);
  }
});

test('the prompt copy of the schema keeps the status pairing once and shortens rarely used keys, while the stored schema keeps every rule', async (t) => {
  const dir = await scratch(t);
  const input = { execution_id: 'tactical-code-schema', skill: 'tactical-code', scope: '요청', context: { stage_id: 'tactical-code' }, input_refs: [] };
  const path = join(dir, 'return.schema.json');
  await writeOutputSchema({ root: sourceRoot, input, prefix: 'runtime/executions/tactical-code-schema', path, provider: 'claude-code' });
  const stored = JSON.parse(await readFile(path, 'utf8')), prompt = inlineSchema(stored);
  const count = (value) => (JSON.stringify(value).match(/Keep status and code paired/g) ?? []).length;
  assert.ok(count(stored) > 1, 'the stored schema states the pairing wherever it is validated');
  assert.equal(count(prompt), 1, 'the prompt states it once, on the envelope status');
  assert.match(prompt.properties.status.description, /Keep status and code paired/);
  const keys = prompt.properties.result.properties, storedKeys = stored.properties.result.properties;
  assert.ok(keys.owner_stage.description.length < 220 && keys.owner_stage.description.length < storedKeys.owner_stage.description.length);
  assert.match(keys.owner_stage.description, /schema_path/);
  assert.equal(keys.artifact_contents.items, undefined, 'the item shape is read from schema_path when needed');
  assert.match(keys.artifact_contents.description, /schema_path/);
  assert.ok(storedKeys.artifact_contents.items, 'the stored schema still validates the item shape');
  assert.deepEqual(storedKeys.status.enum, keys.status.enum, 'the allowed values stay in the prompt copy');
  assert.deepEqual(stored.required, prompt.required);
  assert.equal(keys.summary.minLength, 1);
  assert.equal(keys.artifacts.items.properties.base.enum.length, 3);
  assert.equal(keys.artifacts.items.description, undefined);
  assert.equal(prompt.properties.result.additionalProperties, undefined, 'stated once in the note above the schema');
});

test('the tactical-code prompt carries the implementation principle, leaves out the request text and gives the header paths relative to the workspace root', async (t) => {
  const dir = await scratch(t);
  const input = { execution_id: 'tactical-code-prompt', skill: 'tactical-code', scope: 'REQUEST-TEXT-MARKER', context: { stage_id: 'tactical-code', plan_id: 'api' }, input_refs: [] };
  const inputPath = join(dir, 'input.json');
  await writeFile(inputPath, JSON.stringify(input));
  await writeOutputSchema({ root: sourceRoot, input, prefix: 'runtime/executions/tactical-code-prompt', path: join(dir, 'return.schema.json'), provider: 'claude-code' });
  const launched = (stage_id, extra = {}) => ({ stage_id, execution_id: input.execution_id, guide: join(sourceRoot, '.harness/internal-skills/tactical-code/GUIDE.md'), input_path: inputPath, schema_path: join(dir, 'return.schema.json'), ...extra });
  for (const stage of ['tactical-design', 'interface']) {
    for (const provider of ['claude-code', 'codex']) {
      const text = buildAssignment(sourceRoot, launched(stage), { provider });
      assert.ok(text.includes(checklistBlock(sourceRoot, stage).join('\n')), `${stage} ${provider}`);
      assert.match(text, /- C-TRACE: /);
    }
  }
  const code = buildAssignment(sourceRoot, launched('tactical-code'), { provider: 'claude-code' });
  assert.ok(!code.includes('REQUEST-TEXT-MARKER'), 'a ticket stage works from its ticket, not from the request text');
  assert.match(code, new RegExp(`- workspace_root: ${sourceRoot.replace(/[$()*+.?[\\\]^{|}]/g, '\\$&')} \\(`));
  assert.match(code, /\n- guide: \.harness\/internal-skills\/tactical-code\/GUIDE\.md\n/);
  assert.doesNotMatch(code, /document_draft_root|Write completed documents/, 'a stage without a draft root is not told to write documents');
  // Another stage keeps the request text, and a draft root still gets the document sentence.
  const other = buildAssignment(sourceRoot, launched('tactical-technology', { document_draft_root: join(dir, 'drafts') }), { provider: 'claude-code' });
  assert.ok(other.includes('REQUEST-TEXT-MARKER'));
  assert.match(other, /Write completed documents under document_draft_root at their canonical relative paths\./);
  assert.ok(other.includes(`- document_draft_root: ${join(dir, 'drafts')}`), 'paths used with file tools stay absolute');
});

test('a Codex start writes one 0600 assignment file with the Claude worker content and the Codex submission rules', async (t) => {
  const { workspace } = await consumerWorkflow(t, '게시글 삭제 기능을 추가해줘');
  const run = spawnSync(process.execPath, [join(workspace, '.harness/scripts/harness-native-stage.mjs'), 'launch', '--stage-id', 'discover'], { cwd: workspace, encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr || run.stdout);
  const launched = JSON.parse(run.stdout);
  assert.equal(launched.assignment_path, join(workspace, '.io/runtime/executions', launched.execution_id, 'assignment.md'));
  assert.equal((await stat(launched.assignment_path)).mode & 0o777, 0o600);
  const text = await readFile(launched.assignment_path, 'utf8');
  for (const part of ['<guide>', '<input>', '<schema>', '<reference path=']) assert.ok(text.includes(part), part);
  assert.match(text, /Open a document or a reference only at the GUIDE step that names it/);
  assert.doesNotMatch(text, /In your first turn read every document|"tracked_files"/, 'the discussion reads step by step and is told of no code');
  assert.ok(text.includes(`- execution_id: ${launched.execution_id}`));
  const taskName = launched.next.spawn.match(/task_name: "([a-z0-9_]+)"/)[1];
  assert.match(taskName, /^discover_run_\d{3}_[g-z]{3}$/);
  assert.equal(launched.task_name, undefined, 'the task name is only in next.spawn');
  const receive = `node .harness/scripts/harness-native-stage.mjs receive --execution-id ${launched.execution_id} --agent-id '/root/${taskName}'`;
  assert.ok(text.includes(`- agent_id: /root/${taskName}\n- receive_command: ${receive}\n`));
  assert.match(text, /exact `receive_command` above/);
  assert.doesNotMatch(text, /there is no receive command/);
  assert.match(launched.next.spawn, /send only that path/);
  assert.doesNotMatch(launched.next.spawn, /After bind/);
  assert.ok(launched.next.spawn.includes(`task_name: "${taskName}", message: "${launched.assignment_path}", fork_turns: "none"`), launched.next.spawn);
  assert.match(launched.next.spawn, /wait_agent timeout_ms 600000, .*list_agents.*followup_task/);
  // Every configured helper is listed with exactly the values the fresh-agent hook accepts.
  const listed = [...text.matchAll(/^- agent_type "(\w+)", fork_turns "(\w+)", model "([^"]+)", reasoning_effort "([^"]+)"$/gm)];
  assert.deepEqual(listed.map(([, type]) => type), ['stakeholder_persona']);
  // Only the helper types the stage's own guide names are listed; the rest would invite a worker to take an agent thread.
  assert.deepEqual(listed.map(([, type]) => type), helperSpawnBindings(workspace).map((helper) => helper.agent_type).filter((type) => type === 'stakeholder_persona'));
  for (const [, agent_type, fork_turns, model, reasoning_effort] of listed) {
    assert.equal(freshAgentDecision({ hook_event_name: 'PreToolUse', tool_name: 'spawn_agent', cwd: workspace, tool_input: { agent_type, fork_turns, model, reasoning_effort } }), null, agent_type);
  }
  // The expected id binds without a further message to the worker.
  const bound = spawnSync(process.execPath, [join(workspace, '.harness/scripts/harness-native-stage.mjs'), 'bind', '--execution-id', launched.execution_id, '--agent-id', `/root/${taskName}`], { cwd: workspace, encoding: 'utf8' });
  assert.equal(bound.status, 0, bound.stderr || bound.stdout);
  assert.deepEqual(JSON.parse(bound.stdout), { status: 'running', execution_id: launched.execution_id, agent_id: `/root/${taskName}`, receive_command: receive });
  // The Claude prompt is built from the same content: only the submission paragraphs differ.
  const full = { stage_id: 'discover', execution_id: launched.execution_id, ...Object.fromEntries(['guide', 'input_path', 'schema_path', 'output_path', 'document_draft_root', 'answers_path'].map((k) => [k, (text.match(new RegExp(`- ${k}: (.+)`)) || [])[1]]).filter(([, v]) => v).map(([k, v]) => [k, join(workspace, v)])) };
  const claude = buildAssignment(workspace, full, { provider: 'claude-code' });
  assert.ok(claude.includes('there is no receive command'));
  assert.doesNotMatch(buildAssignment(workspace, full, { provider: 'claude-code', helpers: helperSpawnBindings(workspace) }), /Helper agents|spawn_agent values/);
  assert.deepEqual(helperSpawnBindings(tmpdir()), [], 'unreadable bindings are omitted');
  // This guide is small enough to travel whole with both providers.
  assert.ok(claude.includes('<guide>') && text.includes('<guide>'));
  const body = (value) => value.slice(value.indexOf('<input>'), value.lastIndexOf('\n\n'));
  // Codex sizes the assignment for one read and may leave references as path-only `not-inlined` entries; guide, input and schema are shared.
  const shared = (value) => body(value).slice(0, body(value).indexOf('<reference path='));
  assert.ok(shared(text).includes('<schema>'));
  assert.equal(shared(claude), shared(text));
  const refPaths = (value) => [...value.matchAll(/<reference path="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(refPaths(claude), refPaths(text), 'both providers list the same references');
  // A recorded discussion is handed over with where it stands and the answers it lacks; without one nothing is said.
  assert.doesNotMatch(claude, /<discussion_record>/);
  const planSetId = full.input_path.split('/').at(-4), records = join(workspace, '.io/runtime/stakeholders', planSetId), earlier = join(workspace, '.io/runtime/executions/discover-run-000-ggg');
  await mkdir(records, { recursive: true }); await mkdir(earlier, { recursive: true });
  await writeFile(join(records, 'discussion.json'), JSON.stringify({ ...quietDiscussion(), issues: [{ issue_id: 'ISS-01', name: '환불 기간', options: [], decision: { option_id: 'O1', source: 'e:1' } }] }));
  await writeFile(join(earlier, 'result.json'), JSON.stringify({ questions: [{ question_id: 'discover-run-000-ggg:1', title: 'ISS-01 기간이 지나면?' }] }));
  await writeFile(join(earlier, 'answers.json'), JSON.stringify([{ question_id: 'discover-run-000-ggg:1', answer: '거절한다' }]));
  const taken = buildAssignment(workspace, { ...full, answers_path: join(earlier, 'answers.json') }, { provider: 'claude-code' });
  assert.match(taken, /- ISS-01 환불 기간: decided/);
  assert.match(taken, /discover-run-000-ggg:1 \(asked: ISS-01 기간이 지나면\?\): 거절한다/);
  // An interview is taken over with what it holds, the answer it waits for and only its own section of the rules.
  await writeFile(join(records, 'discussion.json'), JSON.stringify({ ...quietDiscussion(), interview: { moments: [{ id: 'M-01', name: '환불을 신청한다', state: 'open' }], items: [], answers: [], asked: [{ question_id: 'discover-run-000-ggg:1' }] } }));
  const talking = buildAssignment(workspace, { ...full, answers_path: join(earlier, 'answers.json') }, { provider: 'claude-code' });
  assert.match(talking, /M-01 환불을 신청한다: 아직 모름[\s\S]*discover-run-000-ggg:1[^\n]*거절한다[\s\S]*sections="0b"/);
  // The launch repeats none of the assignment's paths.
  assert.equal(launched.guide, undefined);
  assert.doesNotMatch(spawnInstruction({ agent_profile: 'workflow_stage', binding: { provider: 'codex' } }), /assignment_path/);
});

test('the assignment file is never written through a link', async (t) => {
  const root = await scratch(t);
  const session = join(root, '.io'), directory = join(session, 'runtime/executions/e1');
  await mkdir(directory, { recursive: true });
  await writeFile(join(root, 'target.txt'), 'keep');
  await symlink(join(root, 'target.txt'), join(directory, 'assignment.md'));
  await assert.rejects(writeAssignmentFile({ session, executionId: 'e1', directory, text: 'x' }));
  assert.equal(await readFile(join(root, 'target.txt'), 'utf8'), 'keep');
});

test('a helper agent of a workflow worktree must start with the configured low-tier model and effort', async (t) => {
  const root = await scratch(t);
  await mkdir(join(root, '.io'), { recursive: true });
  await writeFile(join(root, '.io/worktree.json'), '{}');
  await mkdir(join(root, '.harness/internal-skills/code-research'), { recursive: true });
  await mkdir(join(root, '.harness/internal-skills/requirements-gap-review'), { recursive: true });
  await mkdir(join(root, '.harness/internal-skills/stakeholder-persona'), { recursive: true });
  for (const skill of ['code-research', 'stakeholder-persona', 'requirements-gap-review']) await writeFile(join(root, `.harness/internal-skills/${skill}/GUIDE.md`), '---\nmodel_tier: low_performance\n---\n# x\n');
  const yaml = (model) => `agents:\n  provider: codex\n  claude-code:\n    low_performance_model: other\n    low_performance_reasoning_effort: high\n  codex:\n    low_performance_model: ${model} # cheap\n    low_performance_reasoning_effort: "low"\n`;
  await writeFile(join(root, '.harness/harness.yaml'), yaml('gpt-6-luna'));
  const spawn = (agent_type, extra = {}, cwd = root) => freshAgentDecision({ hook_event_name: 'PreToolUse', tool_name: 'spawn_agent', cwd, tool_input: { agent_type, fork_turns: 'none', ...extra } });
  assert.deepEqual(helperBinding('code_researcher', root), { model: 'gpt-6-luna', reasoning_effort: 'low' });
  for (const type of ['code_researcher', 'stakeholder_persona', 'requirements_gap_reviewer']) {
    assert.match(spawn(type), /model "gpt-6-luna" and reasoning_effort "low"/);
    assert.match(spawn(type, { model: 'gpt-6.1-sol', reasoning_effort: 'low' }), /received model gpt-6.1-sol/);
    assert.equal(spawn(type, { model: 'gpt-6-luna', reasoning_effort: 'low' }), null);
  }
  await mkdir(join(root, 'sub/dir'), { recursive: true });
  assert.equal(spawn('code_researcher', { model: 'gpt-6-luna', reasoning_effort: 'low' }, join(root, 'sub/dir')), null, 'a subdirectory resolves the worktree');
  assert.match(spawn('code_researcher', {}, join(root, 'sub/dir')), /gpt-6-luna/);
  assert.equal(spawn('plan_reviewer'), null, 'other fresh types are not bound');
  assert.match(spawn('plan_reviewer', { fork_turns: 'all' }), /fresh context/);
  assert.match(spawn('code_researcher', { fork_turns: undefined }), /fresh context/);
  // Anything unreadable allows the start.
  assert.equal(spawn('code_researcher', {}, tmpdir()), null, 'outside a workflow worktree');
  await writeFile(join(root, '.harness/harness.yaml'), 'agents: [');
  assert.equal(spawn('code_researcher'), null, 'no configured binding');
  await rm(join(root, '.harness/harness.yaml'));
  assert.equal(spawn('code_researcher'), null, 'config missing');
  await writeFile(join(root, '.harness/harness.yaml'), yaml('changed-model'));
  assert.match(spawn('code_researcher', { model: 'gpt-6-luna', reasoning_effort: 'low' }), /changed-model/, 'a later setup change applies at once');
});

test('tactical design delegates only invariant decisions to a high-tier read-only helper', async (t) => {
  const { workspace } = await consumerWorkflow(t, '기록을 저장한다');
  const worker = await resolveSkillBinding({ root: workspace, skill: 'tactical-design' });
  const helper = await resolveSkillBinding({ root: workspace, skill: 'invariant-boundary-decision', helper: true, workflowBinding: { provider: 'codex', model: 'wrong', reasoning_effort: 'low' } });
  assert.deepEqual([worker.model_tier, worker.model], ['high_performance', 'codex-high']);
  assert.deepEqual([helper.model_tier, helper.model], ['high_performance', 'codex-high']);
  assert.deepEqual(helperBinding('invariant_boundary_decider', workspace), { model: 'codex-high', reasoning_effort: 'high' });
  const spawn = (model) => freshAgentDecision({ hook_event_name: 'PreToolUse', tool_name: 'spawn_agent', cwd: workspace, tool_input: { agent_type: 'invariant_boundary_decider', fork_turns: 'none', model, reasoning_effort: 'high' } });
  assert.match(spawn('codex-light'), /codex-high/);
  assert.equal(spawn('codex-high'), null);
  const profile = await readFile(join(workspace, '.codex/agents/invariant_boundary_decider.toml'), 'utf8');
  const claude = await readFile(join(workspace, '.claude/agents/invariant_boundary_decider.md'), 'utf8');
  assert.match(profile, /sandbox_mode = "workspace-write"/);
  assert.match(claude, /permissionMode: acceptEdits/);
  const guide = await readFile(join(workspace, '.harness/internal-skills/tactical-design/GUIDE.md'), 'utf8');
  assert.match(guide, /before writing `aggregate-design`/);
  assert.match(guide, /never substitute the current stage's model/);
});

test('a Codex assignment over the budget demotes the largest references to path pointers; the Claude text is unchanged', async (t) => {
  const dir = await scratch(t);
  const root = join(dir, 'root');
  const refs = { big: 'B'.repeat(13000), mid: 'M'.repeat(9000), small: 'S'.repeat(2000) };
  for (const name of Object.keys(refs)) { await mkdir(join(root, 'refs'), { recursive: true }); await writeFile(join(root, 'refs', `${name}.md`), refs[name]); }
  const { STAGE_REFERENCES } = await import('../.harness/src/workflow/stage-references.mjs');
  STAGE_REFERENCES['budget-probe'] = Object.keys(refs).map((name) => ({ path: `refs/${name}.md` }));
  t.after(() => { delete STAGE_REFERENCES['budget-probe']; });
  await writeFile(join(dir, 'GUIDE.md'), 'GUIDE-BODY');
  await writeFile(join(dir, 'input.json'), JSON.stringify({ marker: 'INPUT-BODY' }));
  await writeFile(join(dir, 'schema.json'), JSON.stringify({ type: 'object', marker: 'SCHEMA-BODY' }));
  const launched = { stage_id: 'budget-probe', execution_id: 'e1', guide: join(dir, 'GUIDE.md'), input_path: join(dir, 'input.json'), schema_path: join(dir, 'schema.json') };
  const claude = buildAssignment(root, launched, { provider: 'claude-code' });
  assert.ok(claude.includes('B'.repeat(13000)) && !claude.includes('not-inlined'), 'Claude keeps every reference inline');
  const codex = buildAssignment(root, launched, { provider: 'codex' });
  assert.ok(codex.length <= CODEX_ASSIGNMENT_BUDGET_CHARS, `${codex.length}`);
  for (const marker of ['GUIDE-BODY', 'INPUT-BODY', 'SCHEMA-BODY']) assert.ok(codex.includes(marker));
  assert.match(codex, /<reference path="refs\/big\.md" not-inlined="[^"]+"\/>/);
  assert.ok(codex.includes('M'.repeat(9000)) && codex.includes('S'.repeat(2000)), 'only as many as needed are demoted, largest first');
  assert.match(codex, /single `cat`/);
  assert.match(codex, /If the tool truncates the output, read the missing portions in line ranges/);
  assert.match(codex, /not that your context is full/);
  assert.match(codex, /its size is never a reason to return blocked/);
  assert.ok(!claude.includes('single `cat`'));
});

test('a helper binding is the helper tier the hook enforces, not the stage worker binding', async (t) => {
  const root = await scratch(t);
  await mkdir(join(root, '.harness/internal-skills/requirements-gap-review'), { recursive: true });
  await writeFile(join(root, '.harness/internal-skills/requirements-gap-review/GUIDE.md'), '---\nmodel_tier: low_performance\n---\n# x\n');
  await writeFile(join(root, '.harness/harness.yaml'), 'agents:\n  provider: codex\n  codex:\n    low_performance_model: gpt-6-luna\n    low_performance_reasoning_effort: low\n');
  const stage = JSON.stringify({ provider: 'codex', model: 'gpt-6-luna', reasoning_effort: 'medium' });
  const skill = 'requirements-gap-review';
  assert.equal((await resolveSkillBinding({ root, skill, executionProvider: 'codex', requestedStageBinding: stage })).reasoning_effort, 'medium');
  const helper = await resolveSkillBinding({ root, skill, executionProvider: 'codex', requestedStageBinding: stage, helper: true });
  assert.deepEqual({ model: helper.model, reasoning_effort: helper.reasoning_effort }, { model: 'gpt-6-luna', reasoning_effort: 'low' });
});

test('every role the fresh-agent hook binds gets the hook binding from the helper binding command, not the stage worker binding', async (t) => {
  // Same files twice: the hook only reads a directory marked as a workflow worktree, the binding command refuses an unreadable record.
  const root = await scratch(t), plain = await scratch(t);
  await mkdir(join(root, '.io'), { recursive: true });
  await writeFile(join(root, '.io/worktree.json'), '{}');
  for (const dir of [root, plain]) for (const [skill, tier] of Object.entries({ 'code-research': 'low', 'interface-section-writer': 'high', 'stakeholder-persona': 'low', 'requirements-gap-review': 'low', 'tactical-contract-review': 'high', 'design-consistency-review': 'high', 'plan-review': 'low', 'invariant-boundary-decision': 'high' })) {
    await mkdir(join(dir, `.harness/internal-skills/${skill}`), { recursive: true });
    await writeFile(join(dir, `.harness/internal-skills/${skill}/GUIDE.md`), `---\nmodel_tier: ${tier}_performance\n---\n# x\n`);
  }
  const config = 'agents:\n  provider: codex\n  codex:\n    low_performance_model: low-m\n    low_performance_reasoning_effort: low\n    implementation_model: impl-m\n    implementation_reasoning_effort: medium\n    high_performance_model: high-m\n    high_performance_reasoning_effort: high\n';
  for (const dir of [root, plain]) await writeFile(join(dir, '.harness/harness.yaml'), config);
  const worker = { provider: 'codex', model: 'worker-m', reasoning_effort: 'xhigh' };
  const roles = Object.entries(HELPER_SKILLS);
  assert.equal(roles.length, 9);
  for (const [agent_type, skill] of roles) {
    const hook = helperBinding(agent_type, root);
    const own = await resolveSkillBinding({ root: plain, skill, executionProvider: 'codex', workflowBinding: worker, helper: true });
    assert.deepEqual({ model: own.model, reasoning_effort: own.reasoning_effort }, hook, agent_type);
    const cli = spawnSync(process.execPath, [join(sourceRoot, '.harness/scripts/harness-stage-runtime.mjs'), 'binding', '--root', plain, '--skill', skill], { encoding: 'utf8' });
    const printed = JSON.parse(cli.stdout || '{}');
    assert.deepEqual({ model: printed.model, reasoning_effort: printed.reasoning_effort }, hook, `${agent_type}: ${cli.stderr}`);
  }
});

test('the technology writer runs on its own configured model; the other section writers and projects without the setting do not change', async (t) => {
  const root = await scratch(t);
  await mkdir(join(root, '.io'), { recursive: true });
  await writeFile(join(root, '.io/worktree.json'), '{}');
  await mkdir(join(root, '.harness/internal-skills/interface-section-writer'), { recursive: true });
  await writeFile(join(root, '.harness/internal-skills/interface-section-writer/GUIDE.md'), '---\nmodel_tier: high_performance\n---\n# x\n');
  const base = 'agents:\n  codex:\n    high_performance_model: high-m\n    high_performance_reasoning_effort: medium\n';
  const write = (extra) => writeFile(join(root, '.harness/harness.yaml'), `${base}${extra}`);
  const listed = () => helperSpawnBindings(root).map(({ task_name, model, reasoning_effort }) => [task_name, model, reasoning_effort]);
  await write('');
  assert.deepEqual(listed(), [[undefined, 'high-m', 'medium']]);
  await write('    technology_research_model: research-m\n    technology_research_reasoning_effort: high\n');
  assert.deepEqual(listed(), [[undefined, 'high-m', 'medium'], ['technology', 'research-m', 'high']]);
  const start = (task_name, model, reasoning_effort) => freshAgentDecision({ hook_event_name: 'PreToolUse', tool_name: 'spawn_agent', cwd: root, tool_input: { agent_type: 'interface_section_writer', task_name, fork_turns: 'none', model, reasoning_effort } });
  assert.equal(start('technology', 'research-m', 'high'), null);
  assert.match(start('technology', 'high-m', 'medium'), /model "research-m" and reasoning_effort "high"/);
  assert.equal(start('api', 'high-m', 'medium'), null);
  await write('    technology_research_model: research-m\n');
  await writeFile(join(root, 'input.json'), JSON.stringify({ skill: 'interface', context: {} }));
  await writeFile(join(root, 'schema.json'), '{"type":"object","properties":{}}');
  const claude = 'agents:\n  claude-code:\n    high_performance_model: opus\n    high_performance_reasoning_effort: medium\n';
  const plain = await scratch(t);
  await mkdir(join(plain, '.harness/internal-skills/interface-section-writer'), { recursive: true });
  await writeFile(join(plain, '.harness/internal-skills/interface-section-writer/GUIDE.md'), '---\nmodel_tier: high_performance\n---\n# x\n');
  const resolved = async (technologyResearch) => (await resolveSkillBinding({ root: plain, skill: 'interface-section-writer', executionProvider: 'claude-code', helper: true, technologyResearch })).model;
  await writeFile(join(plain, '.harness/harness.yaml'), claude);
  assert.equal(await resolved(true), 'opus');
  await writeFile(join(plain, '.harness/harness.yaml'), `${claude}    technology_research_model: fable\n`);
  assert.deepEqual([await resolved(true), await resolved(false)], ['fable', 'opus']);
  const text = buildAssignment(sourceRoot, { stage_id: 'interface', execution_id: 'x', guide_path: join(sourceRoot, '.harness/internal-skills/interface/GUIDE.md'), guide: join(sourceRoot, '.harness/internal-skills/interface/GUIDE.md'), input_path: join(root, 'input.json'), schema_path: join(root, 'schema.json') }, { provider: 'codex', helpers: helperSpawnBindings(root) });
  assert.match(text, /- agent_type "interface_section_writer" with task_name "technology", fork_turns "none", model "research-m", reasoning_effort "medium"/);
});

test('the assignment names the absolute ref bases and inlines the reopen dependency_gap_result', async (t) => {
  const dir = await scratch(t);
  const session = join(dir, 'wt', '.io');
  await mkdir(join(session, 'runtime', 'executions', 'x-1'), { recursive: true });
  await writeFile(join(session, 'runtime', 'executions', 'x-1', 'result.json'), JSON.stringify({ status: 'BLOCKED', marker: 'GAP-RESULT-MARKER' }));
  await writeFile(join(dir, 'GUIDE.md'), 'GUIDE-BODY');
  await writeFile(join(dir, 'schema.json'), JSON.stringify({ type: 'object' }));
  await writeFile(join(dir, 'input.json'), JSON.stringify({ session_directory: session, input_refs: [{ base: 'session', path: 'runtime/executions/x-1/result.json', kind: 'dependency_gap_result' }] }));
  const launched = { stage_id: 'interface', execution_id: 'e1', guide: join(dir, 'GUIDE.md'), input_path: join(dir, 'input.json'), schema_path: join(dir, 'schema.json') };
  for (const provider of ['claude-code', 'codex']) {
    const text = buildAssignment(dir, launched, { provider });
    assert.ok(text.includes(`\`base: workspace\` = ${dir}`) && text.includes(`\`base: session\` = ${session}`), provider);
    assert.match(text, /<dependency_gap_result path="[^"]+\/wt\/\.io\/runtime\/executions\/x-1\/result\.json">\n[^\n]*GAP-RESULT-MARKER/);
    assert.match(text, /<focus>\n.*Change only what the dependency gap covers/);
  }
});

test('a user revision puts the request text in the assignment as this execution work, and no block appears without it', async (t) => {
  const dir = await scratch(t);
  const make = (context) => ({ execution_id: 'rev-prompt', skill: 'tactical-design', scope: 's', context: { stage_id: 'tactical-design', ...context }, input_refs: [] });
  const feedbackPath = join(dir, 'feedback.json');
  await writeFile(feedbackPath, JSON.stringify({ feedback: 'REVISION-REQUEST-MARKER rename every cell', inbound: {} }));
  const build = async (input, extra) => {
    const inputPath = join(dir, 'input.json'), schemaPath = join(dir, 'return.schema.json');
    await writeFile(inputPath, JSON.stringify(input));
    await rm(schemaPath, { force: true }); // each build is another execution
    await writeOutputSchema({ root: sourceRoot, input, prefix: 'runtime/executions/rev-prompt', path: schemaPath, provider: 'claude-code' });
    const launched = { stage_id: 'tactical-design', execution_id: 'rev-prompt', guide: join(sourceRoot, '.harness/internal-skills/tactical-design/GUIDE.md'), input_path: inputPath, schema_path: schemaPath, ...extra };
    return ['claude-code', 'codex'].map((provider) => buildAssignment(sourceRoot, launched, { provider }));
  };
  for (const text of await build(make({ user_revision: true }), { feedback_path: feedbackPath })) {
    assert.match(text, /User revision — .*REVISION-REQUEST-MARKER rename every cell/);
    assert.match(text, /before starting any reviewer/);
    assert.match(text, /result\.request_items/);
  }
  for (const text of await build(make({}), { feedback_path: feedbackPath })) assert.doesNotMatch(text, /User revision —/);
  await writeFile(feedbackPath, JSON.stringify({ feedback: 'Upstream rewind: a gap\n<user_words>\n비밀번호는 뺀다\n</user_words>' }));
  for (const text of await build(make({}), { feedback_path: feedbackPath })) assert.match(text, /let this stage run again with these words[^]*- 비밀번호는 뺀다/, 'a path alone is skipped');
  for (const text of await build(make({ user_revision: true }), { feedback_path: feedbackPath })) assert.equal(text.split('비밀번호는 뺀다').length, 2, 'not said twice');
  await writeFile(feedbackPath, JSON.stringify({ feedback: RERUN_FEEDBACK }));
  for (const text of await build(make({ user_revision: true }), { feedback_path: feedbackPath })) {
    assert.match(text, /Do not edit a document up front/);
    assert.doesNotMatch(text, /User revision —|narrow reason/, 'a plain rerun asks for no change');
  }
  for (const text of await build(make({ user_revision: true }), { feedback_path: join(dir, 'missing.json') })) assert.doesNotMatch(text, /User revision —/);
});

test('a design stage assignment indexes the headings of its documents and locates the ids a user revision names', async (t) => {
  // A consumer worktree as it really is: linked, with the plan set only in its record, never in the stage input.
  const primary = await scratch(t), root = join(primary, 'linked');
  const git = (...args) => assert.equal(spawnSync('git', ['-C', primary, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args]).status, 0, args.join(' '));
  git('init', '-q');
  git('commit', '-qm', 'base', '--allow-empty');
  git('worktree', 'add', '-qb', 'feature/test', root);
  await mkdir(join(root, '.io'), { recursive: true });
  await writeFile(join(root, '.io/worktree.json'), JSON.stringify({ plan_set_id: 'p1' }));
  await mkdir(join(root, 'docs/specs/p1'), { recursive: true });
  await writeFile(join(root, 'docs/specs/p1/requirements.md'), '# Req\n\n## Rules\n\nBIZ-001 rule\n\n## Other\n\nx\n');
  await writeFile(join(root, 'docs/specs/p1/tactical-design.md'), `# Design\n\n## Order\n\n\`\`\`\n## not a heading\n\`\`\`\n\n### Detail\n\n${Array.from({ length: 400 }, (_, i) => `#### Deep ${i}`).join('\n')}\n`);
  await writeFile(join(root, 'guide.md'), 'guide');
  await writeFile(join(root, 'schema.json'), '{}');
  await writeFile(join(root, 'feedback.json'), JSON.stringify({ feedback: 'BIZ-001을 고쳐라; EX-999 too' }));
  const launch = async (stage_id, context) => {
    await writeFile(join(root, 'input.json'), JSON.stringify({ context }));
    return buildAssignment(root, { stage_id, execution_id: 'e1', guide: join(root, 'guide.md'), input_path: join(root, 'input.json'), schema_path: join(root, 'schema.json'), feedback_path: 'feedback.json' });
  };
  const text = await launch('tactical-design', { user_revision: true });
  const index = text.slice(text.indexOf('<document_index>'), text.indexOf('</document_index>'));
  assert.match(index, /shift after your own edits/);
  assert.match(index, /docs\/specs\/p1\/requirements\.md \(9 lines\)\n {2}1-9 # Req\n {2}3-6 ## Rules\n {2}7-9 ## Other\n/);
  assert.match(index, /## Order\n {2}9-\d+ ### Detail\n/);
  assert.doesNotMatch(index, /not a heading|Deep 1|domain-model/);
  const focus = text.slice(text.indexOf('<focus>'), text.indexOf('</focus>'));
  assert.match(focus, /Ids named: BIZ-001, EX-999/);
  assert.match(focus, /requirements\.md: 3-6 \(Rules\) \[BIZ-001\]/);
  assert.match(focus, /Do not read whole reference files/);
  assert.doesNotMatch(focus, /template\.md/);
  assert.match(await launch('requirements', { user_revision: true }), /template\.md, coverage\.md\) apply to the changed items only/);
  assert.doesNotMatch(await launch('tactical-design', {}), /<focus>/);
  assert.doesNotMatch(await launch('tactical-design', { requirement_input_scope: { ids: ['INV-01'], files: [{ path: 'docs/specs/p1/requirements-review.md' }] } }), /requirements-review|requirement_input_scope/);
  assert.doesNotMatch(await launch('tactical-code', {}), /<document_index>/);
  assert.doesNotMatch(await launch('interface', {}), /<document_index>/, 'no interface document exists yet');
  await rm(join(root, '.io/worktree.json'));
  assert.doesNotMatch(await launch('tactical-design', {}), /<document_index>/, 'no plan set, no index');
});

test('a focused run lists reference line ranges instead of reference text or whole-file pointers', async (t) => {
  const dir = await scratch(t);
  const references = '.harness/internal-skills/requirements-fix/references';
  await mkdir(join(dir, references), { recursive: true });
  await writeFile(join(dir, references, 'template.md'), '# T\n\n```\n## Shape\nTEMPLATE-BODY\n```\n');
  await writeFile(join(dir, references, 'coverage.md'), '# C\n\n### Rules (`INV`)\nCOVERAGE-BODY\n\n### Other\nx\n');
  await writeFile(join(dir, 'GUIDE.md'), `# G\n\n${'guide line\n'.repeat(2000)}`);
  await writeFile(join(dir, 'schema.json'), '{}');
  await writeFile(join(dir, 'feedback.json'), JSON.stringify({ feedback: 'change INV-44' }));
  const launch = async (provider, context) => {
    await writeFile(join(dir, 'input.json'), JSON.stringify({ context }));
    return buildAssignment(dir, { stage_id: 'requirements', execution_id: 'e1', guide: join(dir, 'GUIDE.md'), input_path: join(dir, 'input.json'), schema_path: join(dir, 'schema.json'), feedback_path: 'feedback.json' }, { provider });
  };
  for (const provider of ['claude-code', 'codex']) {
    const text = await launch(provider, { user_revision: true });
    assert.match(text, /<reference_index path="[^"]+template\.md" shows="every heading">\n {2}1-3 # T\n {2}4-6 ## Shape\n<\/reference_index>/, provider);
    assert.match(text, /<reference_index path="[^"]+coverage\.md" shows="sections naming the focused ids">\n {2}3-5 ### Rules \(`INV`\)\n<\/reference_index>/, provider);
    assert.doesNotMatch(text, /TEMPLATE-BODY|COVERAGE-BODY|<reference path=/, provider);
    const normal = await launch(provider, {});
    assert.doesNotMatch(normal, /<reference_index|only the ranges for the steps/, provider);
  }
  assert.match(await launch('codex', { user_revision: true }), /read the first range, then only the ranges for the steps you perform/);
});

test('guide read ranges cover the whole guide and each fits one read', () => {
  const guide = ['# Guide', '## A', 'a'.repeat(300), '## Long', ...Array(30).fill('b'.repeat(100)), '## Z', 'z'].join('\n') + '\n';
  const lines = guide.split('\n'), ranges = guideReadRanges(guide, 1000);
  assert.equal(ranges[0].from, 1);
  assert.equal(ranges.at(-1).to, lines.length - 1);
  ranges.forEach((r, i) => {
    if (i) assert.equal(r.from, ranges[i - 1].to + 1);
    assert.ok(lines.slice(r.from - 1, r.to).join('\n').length < 1000);
  });
  assert.deepEqual(ranges[0].headings, ['# Guide', '## A']);
});
