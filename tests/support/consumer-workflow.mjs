// A consumer project with a prepared workflow worktree, driven the way the orchestrator drives each stage:
// prepare, start, bind, the stage writes its documents, finish. Shared by the tests of the pre-spec flow.
import { callerLabels, requiredRecords, symbolFoundFor } from '../../.harness/src/workflow/tactical-contract-review.mjs';
import { parseRequirements, readContextDesign } from '../../.harness/src/workflow/domain-model-gate.mjs';
import { SOLO_STAGE_SKILLS } from '../../.harness/src/workflow/stage-runtime.mjs';
import { designApprovalCovers, designApprovalSource, isCurrentStage } from '../../.harness/src/workflow/worktree-stages.mjs';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { updateProject } from '../../.harness/src/installer/update.mjs';
import { codexUserPrompt } from './codex-user-prompt.mjs';
import { stakeholderAnalysisSkipped } from '../../.harness/src/workflow/domain-model-gate.mjs';
import { withDiscussion } from './discussion.mjs';

// Procedure records (flow, state, failures, existing, calls) the validator asks of a non-unchanged entry, all satisfied.
const procedure = (assignment, id) => {
  const need = requiredRecords({ checked_procedures: 2, caller_labels: callerLabels(assignment.caller_locations || {}), symbol_found: symbolFoundFor(assignment) }, id);
  const found = Object.fromEntries((assignment.symbol_facts || []).map((fact) => [fact.symbol, fact.found[0] || 'new']));
  return { flow: [{ value: 'fixture value', from: 'input' }], state: [], failures: [], existing: need.existing.map((symbol) => ({ symbol, found: found[symbol] })), calls: need.calls.map((at) => ({ at, match: 'yes' })) };
};

// The tactical reviewer's coverage ledger: every id the Harness-written assignment requires, marked ok.
export async function reviewLedger(workspace, executionId, result) {
  if (!result || result.verdict === undefined) return result;
  try {
    const assignment = JSON.parse(await readFile(join(workspace, '.io/runtime/executions', executionId, 'tactical-review-assignment.json'), 'utf8'));
    // Evidence names a path that exists: the source location Harness found for the id's symbol, else a workspace document.
    const found = new Map((assignment.symbol_facts || []).filter((fact) => fact.found.length).map((fact) => [fact.symbol, fact.found[0]]));
    const evidence = (id) => [...found].find(([symbol]) => id.includes(symbol.split('.')[0]))?.[1] || 'CONTEXT.md';
    return { ...result, checked: assignment.required_ids.map((id, index) => ({ id, result: result.verdict === 'revise' && index === 0 ? 'gap' : 'ok', evidence: evidence(id), paths: [evidence(id)], ...procedure(assignment, id) })), traces: (assignment.requirement_ids || []).map((requirement_id) => ({ requirement_id, path: `${requirement_id} -> fixture caller -> fixture outcome`, evidence: 'consumer workflow fixture' })) };
  } catch { return result; }
}
import { protectLocalInstallArtifacts } from '../../.harness/src/installer/local-exclude.mjs';

export const sourceRoot = fileURLToPath(new URL('../../', import.meta.url));
export const SETUP = `agents:
  provider: codex
  codex:
    high_performance_model: codex-high
    high_performance_reasoning_effort: high
    implementation_model: codex-implementation
    implementation_reasoning_effort: medium
    execution_model: codex-execution
    execution_reasoning_effort: low
    low_performance_model: codex-light
    low_performance_reasoning_effort: minimal
tracker:
  mode: local-markdown
  local_markdown:
    directory: docs/plans
`;
// The tier each requirements, tactical design and tactical implementation stage declares in its own GUIDE.
export const STAGE_TIERS = {
  discover: 'high_performance', requirements: 'high_performance',
  'tactical-design': 'high_performance',
  'tactical-technology': 'low_performance', 'tactical-ui': 'low_performance', 'tactical-api': 'low_performance', 'tactical-data': 'low_performance', interface: 'high_performance', 'to-ticket': 'high_performance', 'tactical-code': 'execution',
};
// The agent profile each tactical implementation stage runs under; every other stage runs as a plain workflow stage.
// Tactical implementation design stages (ADR-016 D3c: the merged `interface` stage) get the plan-set identity and the designer profile.
const implementationDesignStage = (stage) => stage === 'interface' || (stage.startsWith('tactical-') && stage !== 'tactical-design');
const STAGE_PROFILES = { 'to-ticket': 'to_ticket', 'tactical-code': 'tactical_implementation_agent' };
export const MODELS = { implementation: 'codex-implementation', execution: 'codex-execution', high_performance: 'codex-high', low_performance: 'codex-light' };
// A stakeholder-analysis.md that passes the runner's check: the requester is a participant and the requested feature is
// recorded as the requester's settled requirement, quoted from the request.
export const stakeholderAnalysisDocument = (request, feature = request) => `# Stakeholder 분석\n\n> ${request}\n\n## 요청과 범위\n\n### 참여자\n\n| ID | 구분 | 역할 | 실행 | 선택 근거 |\n|---|---|---|---|---|\n| REQUESTER | 요청자 | 요청자 | 요청 원문 | 요청에 적은 기능은 요청자가 정한 요구사항이다 |\n| LENS-DOMAIN | 전문가 관점 | 도메인 전문가 | 실행 | 기본 관점 |\n\n### 요청 기능\n\n| 요청 기능 | 요청 문구 | 제안자 | 결정 | 출처 | 내용 질문 |\n|---|---|---|---|---|---|\n| ${feature} | "${feature}" | REQUESTER | 확정 | 요청 원문 | - |\n\n### 미확정 사실\n\n| ID | 구분 | 사실 | 바뀌는 동작 | 처리 | 근거 |\n|---|---|---|---|---|---|\n| OPEN-01 | 이용 조건 | 이용 주체와 로그인 여부 | 권한 검사 | 해당 없음 | 사용자 화면이 없는 검증용 요청이다 |\n\n- 추천 조합 시나리오: 추천 선택지를 모두 같은 상황에 적용해도 서로 모순되지 않는다.\n`;
export const gitIn = (root) => (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' });

// The same consumer with Claude Code as the agent provider and orchestrator (models opus/sonnet), for the hook-driven stage path.
export const CLAUDE_SETUP = SETUP.replace(/codex/g, 'claude-code').replace(/claude-code-(high|implementation|execution|light)/g, (_, tier) => ({ high: 'opus', implementation: 'sonnet', execution: 'sonnet', light: 'haiku' })[tier]).replace('reasoning_effort: minimal', 'reasoning_effort: low');

const preparedPrimaries = new Map();
function preparedPrimary(provider) {
  if (preparedPrimaries.has(provider)) return preparedPrimaries.get(provider);
  const template = mkdtempSync(join(tmpdir(), 'consumer-template-'));
  process.on('exit', () => rmSync(template, { recursive: true, force: true }));
  const primary = join(template, 'main');
  mkdirSync(primary);
  const git = gitIn(primary);
  execFileSync('git', ['init', '-q', '-b', 'main', primary]);
  git('config', 'user.name', 'Stage test'); git('config', 'user.email', 'test@example.test');
  const ready = (async () => {
    await protectLocalInstallArtifacts(primary, sourceRoot);
    await updateProject({ sourceRoot, targetRoot: primary, initialize: true });
    await writeFile(join(primary, '.harness/harness.yaml'), provider === 'claude-code' ? CLAUDE_SETUP : SETUP);
    await writeFile(join(primary, '.harness/context-budget.json'), '{"schema_version":1,"context_window_tokens":10000,"max_plan_tokens":6000,"handoff_reserve_tokens":2000}\n');
    for (const path of ['.harness/agents/EXEC.md', '.harness/agents/execution.json', 'CONTEXT.md', 'CONTEXT-MAP.md', 'docs/contracts/product.md', 'docs/contracts/architecture.md', 'docs/contracts/manifest.json', 'docs/contracts/architecture.html']) {
      await mkdir(join(primary, path, '..'), { recursive: true }); await writeFile(join(primary, path), '');
    }
    await writeFile(join(primary, 'app.txt'), 'baseline\n');
    git('add', 'app.txt', '.gitignore', 'docs', '.harness/agents', 'CONTEXT.md', 'CONTEXT-MAP.md');
    git('commit', '-qm', 'baseline');
    return primary;
  })();
  preparedPrimaries.set(provider, ready);
  return ready;
}

export async function consumerWorkflow(t, request, { provider = 'codex' } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'requirements-stage-'));
  const primary = join(directory, 'main');
  t.after(() => rm(directory, { recursive: true, force: true }));
  // The installed, configured and committed primary repo is built once per process and provider, then copied; compose runs per case.
  cpSync(await preparedPrimary(provider), primary, { recursive: true, verbatimSymlinks: true });
  const git = gitIn(primary);
  const invoke = (cwd, script, args = [], input) => {
    const result = spawnSync(process.execPath, [join(cwd, '.harness/scripts', script), ...args], { cwd, encoding: 'utf8', input });
    assert.equal(result.status, 0, result.stderr || result.stdout);
    return JSON.parse(result.stdout);
  };
  const tree = invoke(primary, 'harness-compose-workspace.mjs', ['--root', primary, '--execution-id', 'compose-requirements', '--plan-set-id', 'community', '--request', request, '--orchestrator-provider', provider, '--orchestrator-session-id', randomUUID()]);
  const workspace = tree.workspace;
  const treeGit = gitIn(workspace);
  const planSetId = tree.plan_set_id;
  const specDirectory = `docs/specs/${planSetId}`;
  const specPath = (file) => execFileSync(process.execPath, [join(workspace, '.harness/scripts/harness-spec-path.mjs'), workspace, file], { cwd: workspace, encoding: 'utf8' }).trim();

  // The user's approval of the fixed requirements, logged as their own input after bounded-context finished.
  const REQUIREMENTS_APPROVAL = '확정된 요구사항을 승인합니다';
  async function approveRequirements(text = REQUIREMENTS_APPROVAL) {
    await codexUserPrompt(workspace, text);
    return ['--requirements-approved', 'true', '--approval-answer', text];
  }

  async function approveDesign(text = '이 설계 결과를 승인합니다') {
    await codexUserPrompt(workspace, text);
    return ['--design-approved', 'true', '--approval-answer', text];
  }

  // The orchestrator's steps before the stage does its own work: prepare, start and bind. The first domain-model start of
  // these flows carries the user's approval of the fixed requirements (requirements_stages tests the refusal without it).
  async function beginStage(stage, { extraArgs = [], approve = true } = {}) {
    if (stage === 'domain-model' && approve && !extraArgs.includes('--requirements-approved') && !extraArgs.includes('--feedback') && !extraArgs.includes('--answer')) {
      const state = JSON.parse(await readFile(join(workspace, '.io/runtime/orchestrator/state.json'), 'utf8'));
      if (!state.stages?.['domain-model']) extraArgs = [...extraArgs, ...await approveRequirements()];
    }
    // Likewise the first launch after a new design result carries the user's approval of it (design_approval_gate tests the refusal).
    if (designApprovalSource(stage) && approve && !['--design-approved', '--feedback', '--answer'].some((flag) => extraArgs.includes(flag))) {
      const state = JSON.parse(await readFile(join(workspace, '.io/runtime/orchestrator/state.json'), 'utf8'));
      if (isCurrentStage(state.stages?.[designApprovalSource(stage)]) && !designApprovalCovers(state.stages, stage)) extraArgs = [...extraArgs, ...await approveDesign()];
    }
    const prepared = invoke(workspace, 'harness-prepare-input.mjs', ['--verbose', '--stage-id', stage, ...extraArgs]);
    assert.equal(prepared.input.skill, stage);
    assert.equal(prepared.input.scope, request);
    assert.equal(prepared.input.context.stage_id, stage);
    assert.equal(prepared.input.context.plan_set_id, implementationDesignStage(stage) || stage === 'to-ticket' ? planSetId : undefined, 'only tactical implementation stages and to-ticket receive their canonical plan-set identity');
    const base = ['--root', workspace, '--worktree-ref', tree.worktree_ref, '--execution-id', prepared.input.execution_id];
    const started = invoke(workspace, 'harness-native-stage.mjs', ['start', ...base]);
    if (provider === 'codex') assert.equal(started.agent_profile, STAGE_PROFILES[stage] || (implementationDesignStage(stage) ? 'tactical_designer' : SOLO_STAGE_SKILLS.includes(stage) ? 'workflow_stage_solo' : 'workflow_stage'));
    assert.equal(started.guide, join(workspace, `.harness/internal-skills/${stage}/GUIDE.md`));
    const batch = stage === 'tactical-code' && (prepared.input.context.plan_ids?.length || 0) > 0;
    assert.equal(started.binding.model_tier, batch ? 'high_performance' : STAGE_TIERS[stage]);
    // STAGE_PROFILES and MODELS name the Codex bindings; the Claude bindings are asserted by claude_stage_dispatch.
    if (provider === 'codex') assert.equal(started.binding.model, MODELS[batch ? 'high_performance' : STAGE_TIERS[stage]]);
    const schema = JSON.parse(await readFile(started.schema_path, 'utf8'));
    assert.ok(schema.properties.result.properties.questions, 'the stage can return its user questions');
    invoke(workspace, 'harness-native-stage.mjs', ['bind', ...base, '--agent-id', `${prepared.input.execution_id}-agent`]);
    return { stage, prepared, started, base };
  }

  // The stage writes its documents and its output file.
  async function submitStage({ stage, started, prepared }, { files = {}, status = 'completed', code = 'OK', summary = '완료', artifacts = [], questions = [], commit_request = null, resultExtra = {} }) {
    // A ticket run is a batch of one: its files are written in the ticket worktree and integrated, as the batch worker does.
    const worktrees = stage === 'tactical-code' ? prepared?.input.context.ticket_worktrees : null;
    const sole = worktrees && Object.keys(worktrees).length === 1 && !('completed_plan_ids' in resultExtra) ? Object.keys(worktrees)[0] : null;
    const done = status === 'completed' && code === 'OK';
    const target = sole && done ? worktrees[sole] : workspace;
    for (const [path, content] of Object.entries(files)) {
      await mkdir(join(target, path, '..'), { recursive: true });
      const discussed = path.endsWith('/stakeholder-analysis.md') && !stakeholderAnalysisSkipped(content);
      await writeFile(join(target, path), discussed ? withDiscussion(join(workspace, '.io'), path.split('/').at(-2), content) : content);
    }
    if (target !== workspace && Object.keys(files).length) {
      const integrated = spawnSync(process.execPath, [join(workspace, '.harness/scripts/harness-ticket-integrate.mjs'), '--root', workspace, '--worktree', target], { cwd: workspace, encoding: 'utf8' });
      assert.equal(integrated.status, 0, integrated.stderr || integrated.stdout);
    }
    if (sole) resultExtra = { completed_plan_ids: done ? [sole] : [], ...resultExtra };
    // ADR-016 D5b: like the stage GUIDE, a worker that writes requirements.md re-renders its BIZ fields from requirements.json.
    for (const path of Object.keys(files).filter((path) => path.endsWith('/requirements.md'))) {
      const planSetId = path.split('/').at(-2);
      if (existsSync(join(workspace, path, '../requirements.json'))) spawnSync(process.execPath, [join(workspace, '.harness/scripts/harness-requirements.mjs'), 'render', '--plan-set-id', planSetId], { cwd: workspace, encoding: 'utf8' });
    }
    const coverage = stage !== 'tactical-design' ? {} : { rule_coverage: status === 'completed' && code === 'OK' ? await ruleCoverage() : null };
    const result = { ...coverage, schema_version: 1, skill: stage, status, code, summary, artifacts: artifacts.map(({ path, kind }) => ({ base: 'workspace', path, kind })), questions, review_request: null, owner_stage: null, dependency_gap: null, ...resultExtra, ...(commit_request ? { commit_request } : stage === 'tactical-code' ? { commit_request: null } : {}) };
    // A Codex launch leaves the output path to assignment.md; it is always runtime/executions/<id>/output.json.
    const outputPath = started.output_path ?? join(workspace, '.io/runtime/executions', started.execution_id, 'output.json');
    await writeFile(outputPath, JSON.stringify({ schema_version: 1, skill: result.skill, status, code, result }));
  }

  // Every approved rule bound to the first declared method of the written design; a design without contexts gets none.
  async function ruleCoverage() {
    const text = (name) => readFile(join(workspace, specDirectory, name), 'utf8').catch(() => '');
    const contexts = readContextDesign(await text('tactical-design.md')) || [];
    const [owner] = contexts.flatMap(({ id, models }) => models.flatMap((row) => {
      const method = /([\p{L}_$][\p{L}\p{N}_$]*)\s*\(/u.exec(row['메서드'])?.[1];
      return method ? [{ context: id, model: row['모델'].replaceAll('`', '').trim(), method }] : [];
    }));
    return owner ? parseRequirements(await text('requirements.md')).rules.map((rule_id) => ({ rule_id, ...owner })) : [];
  }

  // finish as the runner answers it, without asserting, for the tests that expect a rejection.
  const finishStage = ({ base }) => spawnSync(process.execPath, [join(workspace, '.harness/scripts/harness-native-stage.mjs'), 'finish', ...base], { cwd: workspace, encoding: 'utf8' });

  // The independent reviewers of tactical-data, as native hook events: the contract reviewer first, then the design consistency sweep on the same snapshot.
  // In tactical-design the consistency reviewer judges the rules Harness assigned to it; the start record names them.
  async function ruleVerdicts(executionId, reviewer) {
    const log = await readFile(join(workspace, '.io/runtime/executions', executionId, 'subagents.jsonl'), 'utf8').catch(() => '');
    const start = log.split('\n').filter(Boolean).map((line) => JSON.parse(line)).find((entry) => entry.agent_id === reviewer && entry.rule_statements);
    return start ? { rules: Object.entries(start.rule_statements).map(([id, keys]) => ({ id, says: Object.fromEntries(keys.map((key) => [key, 'noted'])), differs: [], verdict: 'same' })) } : {};
  }
  async function passDesignReviews(executionId, followups = [], only = null) {
    const reviews = [['tactical_contract_reviewer', { verdict: 'pass', findings: followups }], ['design_consistency_reviewer', { conflicts: [] }]];
    for (const [agentType, verdict] of reviews.filter(([type]) => !only || type === only)) {
      for (let again = 0; again < 12; again += 1) {
        let rangeStart = null, denied = false;
        const reviewer = randomUUID(), parent = randomUUID(), sessions = join(process.env.CODEX_HOME, 'sessions');
        await mkdir(sessions, { recursive: true });
        const transcript = join(sessions, `rollout-fixture-${reviewer}.jsonl`);
        await writeFile(transcript, JSON.stringify({ type: 'session_meta', payload: { id: reviewer, cwd: workspace, parent_thread_id: parent, source: { subagent: { thread_spawn: { parent_thread_id: parent, depth: 2, agent_role: agentType } } } } }) + '\n');
        for (const event of ['SubagentStart', 'SubagentStop']) {
          if (event === 'SubagentStop' && agentType === 'design_consistency_reviewer') Object.assign(verdict, await ruleVerdicts(executionId, reviewer));
          const hook = spawnSync(process.execPath, [join(workspace, '.harness/scripts/harness-agent-event.mjs')], { cwd: workspace, encoding: 'utf8', env: { ...process.env, HARNESS_STAGE_EXECUTION_ID: executionId, HARNESS_SESSION_DIR: join(workspace, '.io') }, input: JSON.stringify({ hook_event_name: event, session_id: 'fixture-review-session', agent_id: reviewer, agent_type: agentType, agent_transcript_path: transcript, cwd: workspace, ...(event === 'SubagentStop' ? { last_assistant_message: JSON.stringify(await reviewLedger(workspace, executionId, verdict)) } : {}) }) });
          assert.equal(hook.status, 0, hook.stderr);
          if (event === 'SubagentStart') {
            const log = await readFile(join(workspace, '.io/runtime/executions', executionId, 'subagents.jsonl'), 'utf8').catch(() => '');
            const started = log.split('\n').filter(Boolean).map((line) => JSON.parse(line)).find((entry) => entry.agent_id === reviewer && entry.event === 'SubagentStart');
            rangeStart = started?.range_bundle_path ? started : null; denied = started?.denied === true;
            // A range reviewer reads its whole bundle file, as the hook's read check expects.
            if (rangeStart) await appendFile(transcript, JSON.stringify({ type: 'response_item', payload: { type: 'function_call', name: 'shell', arguments: JSON.stringify({ cmd: `cat ${rangeStart.range_bundle_path}` }) } }) + '\n');
          }
        }
        if (!rangeStart || denied) break;
      }
    }
  }
  // One stage the way the orchestrator drives it: prepare, start, bind, the stage writes its documents, finish.
  async function runStage(stage, { files = {}, status = 'completed', code = 'OK', summary = '완료', artifacts = [], questions = [], extraArgs = [], expectCommit = true, commit_request = null, resultExtra = {} }) {
    const begun = await beginStage(stage, { extraArgs });
    const { prepared, started, base } = begun;
    await submitStage(begun, { files, status, code, summary, artifacts, questions, commit_request, resultExtra });
    // Most consumers exercise later workflow steps, not the independent reviewer. Emit its native hook events here;
    // tests of the gate itself use beginStage/submitStage/finishStage and explicitly control reviewer events.
    if (['tactical-data', 'interface', 'tactical-design'].includes(stage) && status === 'completed' && code === 'OK') {
      await passDesignReviews(prepared.input.execution_id);
    }
    const before = treeGit('rev-parse', 'HEAD').trim();
    const finished = invoke(workspace, 'harness-native-stage.mjs', ['finish', ...base]);
    assert.equal(finished.status, status);
    assert.equal(finished.code, code);
    const head = treeGit('rev-parse', 'HEAD').trim();
    if (expectCommit) {
      assert.notEqual(head, before, `${stage} committed its documents`);
      assert.equal(treeGit('log', '-1', '--format=%s').trim(), commit_request?.message || `${stage}: ${planSetId}`);
    } else assert.equal(head, before, `${stage} committed nothing`);
    return { prepared, started, finished, files: expectCommit ? treeGit('show', '--name-only', '--format=', 'HEAD').trim().split('\n').sort() : [] };
  }
  return { primary, workspace, tree, treeGit, invoke, runStage, passDesignReviews, beginStage, submitStage, finishStage, approveRequirements, approveDesign, planSetId, specDirectory, specPath, request };
}

// ADR-016 D14: to-ticket finishes only with a valid docs/plans/<plan-set-id>/tickets.json covering every BIZ item.
export async function writeTicketsJson(workspace, planSetId, ids = ['T-1']) {
  let biz = ['BIZ-01'];
  try { biz = JSON.parse(await readFile(join(workspace, 'docs/specs', planSetId, 'requirements.json'), 'utf8')).items.map((item) => item.id); } catch { /* no requirements.json */ }
  const tickets = ids.map((id, index) => ({ id, title: id, biz_ids: index === 0 ? biz : [biz[0]], depends_on: [], done_when: [`${id} is done`] }));
  const path = join(workspace, 'docs/plans', planSetId, 'tickets.json');
  await mkdir(join(workspace, 'docs/plans', planSetId), { recursive: true });
  await writeFile(path, `${JSON.stringify({ schema_version: 1, plan_set_id: planSetId, tickets }, null, 2)}\n`);
}
