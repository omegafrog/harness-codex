import './support/trusted-codex-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { LEGACY_ASSETS } from '../.harness/src/installer/legacy-assets.mjs';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, unlink, writeFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { updateProject } from '../.harness/src/installer/update.mjs';
import { protectLocalInstallArtifacts } from '../.harness/src/installer/local-exclude.mjs';
import { runDoctor } from '../.harness/src/doctor/doctor.mjs';
import { clipRejection } from '../.harness/src/workflow/gate-rejection-clip.mjs';
import { PRE_SPEC_STAGES, REQUIREMENTS_STAGES, TACTICAL_DESIGN_STAGES, WORKTREE_STAGE } from '../.harness/src/workflow/worktree-stages.mjs';
import { MODELS, SETUP, STAGE_TIERS, consumerWorkflow, gitIn, sourceRoot } from './support/consumer-workflow.mjs';
import { READ_ONLY_REQUIREMENTS, READ_ONLY_DOCUMENT, REQUIREMENTS, STATELESS_DOCUMENT, STATELESS_REQUIREMENTS, tacticalDesignFixture, templateDocument, draft, throughRequirements } from './support/domain-model-fixture.mjs';
import { withDecisionContext } from './support/decision-question.mjs';

const TEMPLATE = '.harness/internal-skills/domain-model/references/template.md';
const LEGACY_TEMPLATE = '.harness/internal-skills/domain-model/references/legacy-template.md';
const DEEPENING = '.harness/internal-skills/domain-model/references/deepening.md';
const GATE = '.harness/scripts/harness-domain-model-check.mjs';
const GATE_LIBRARY = '.harness/src/workflow/domain-model-gate.mjs';
const README_PATH = 'README.md';
const TACTICAL_TIERS = { 'tactical-design': 'high_performance' };
const read = (path) => readFile(join(sourceRoot, path), 'utf8');

test('the tactical stages follow the requirements flow in one ordered list, and the orchestrator, the map, the README and every guide agree on it', async () => {
  assert.deepEqual(TACTICAL_DESIGN_STAGES, ['tactical-design']);
  assert.deepEqual(PRE_SPEC_STAGES, [...REQUIREMENTS_STAGES, ...TACTICAL_DESIGN_STAGES]);
  assert.equal(PRE_SPEC_STAGES.at(REQUIREMENTS_STAGES.length - 1), 'requirements');
  for (const stage of TACTICAL_DESIGN_STAGES) assert.ok(Object.values(WORKTREE_STAGE).includes(stage), `${stage} is a worktree stage`);
  assert.deepEqual(Object.keys(STAGE_TIERS).sort(), [...PRE_SPEC_STAGES, 'tactical-technology', 'tactical-ui', 'tactical-api', 'tactical-data', 'interface', 'to-ticket', 'tactical-code'].sort(), 'every stage in the pre-spec and tactical implementation flows has a declared tier in the shared fixture');

  const orchestrator = await read('.codex/skills/orchestrator/SKILL.md');
  assert.doesNotMatch(orchestrator, /\]\(references\//, 'the normal path of the entry skill links no reference');
  const map = await read('.codex/skills/orchestrator/references/workflow-map.md');
  assert.ok(map.includes(TACTICAL_DESIGN_STAGES.map((stage) => `\`${stage}\``).join(' → ')), 'the workflow map names the tactical flow in order');
  assert.match(map, /전술 설계가 모두 `completed\/OK`이면 중간 승인 없이 별도 `tactical-to-code` workflow/);
  assert.match(map, /`blocked\/DEPENDENCY_INCOMPLETE`/);
  const positions = PRE_SPEC_STAGES.map((stage) => map.indexOf(`\`${stage}\``));
  assert.ok(positions.every((position) => position >= 0) && positions.every((position, index) => index === 0 || position > positions[index - 1]), 'the workflow map names every stage in order');
  assert.match(map, /harness-domain-model-check\.mjs/);
  const readme = await read('README.md');
  assert.ok(readme.includes(TACTICAL_DESIGN_STAGES.map((stage) => `\`${stage}\``).join(' → ')));
  assert.match(readme, /#### 전술 설계 흐름/);
  for (const stage of TACTICAL_DESIGN_STAGES) assert.ok(readme.includes(`| \`${stage}\` |`), `${stage} has a README row`);
  const exec = await read('.harness/agents/EXEC.md');
  assert.ok(exec.includes(TACTICAL_DESIGN_STAGES.map((stage) => `\`${stage}\``).join('→')), 'the E2E procedure names the tactical flow');
  assert.match(await read('docs/architecture/enforcement-rules.md'), /TACTICAL_DESIGN_STAGES[\s\S]*harness-domain-model-check\.mjs/);
  assert.match(await read('docs/architecture/enforcement-rules.md'), /domain-model-gate\.mjs[\s\S]*FINAL_TACTICAL_STAGE[\s\S]*`gate_error`[\s\S]*`owner_stage`[\s\S]*recordExecutionState/, 'the enforcement map names where the runner rejects a failing last tactical stage');
  for (const path of ['.codex/skills/orchestrator/references/dispatch.md', '.codex/skills/orchestrator/references/state.md', '.codex/skills/orchestrator/SKILL.md', README_PATH]) assert.match(await read(path), /`gate_error`/, `${path} tells what the runner returns for a failing tactical gate`);
  assert.match(await read(DEEPENING), /`gate_error`[\s\S]*`owner_stage`/);
  for (const path of ['.codex/skills/orchestrator/references/dispatch.md', '.codex/skills/orchestrator/references/state.md', '.codex/skills/orchestrator/SKILL.md', README_PATH]) assert.match(await read(path), /`owner_stage`/, `${path} tells the orchestrator which stage owns a failing section`);
  assert.match(await read('.codex/skills/orchestrator/references/dispatch.md'), /workflow-rewind/);
  assert.match(await read('.codex/skills/orchestrator/references/input.md'), /--revise-stage <stage-id>/);

  const template = await read(TEMPLATE);
  assert.match(template, /<!-- tactical-design: context-components-v1 -->/);
  assert.match(template, /^## BC community$/m);
  assert.match(template, /\| 소유 모델 \| 규칙 \| 근거 \| 담당 메서드 \|/);
  assert.match(template, /diagrams\/community\.class\.svg/);
  assert.match(template, /docs\/adr\//);
  assert.doesNotMatch(template, /^## [1-7]\./m);
  const legacy = await templateDocument(sourceRoot);
  assert.match(legacy, /^## 6\. 컨텍스트 경계$/m);
  assert.match(legacy, /^## 7\. 결정 이력$/m);

  for (const [stage, tier] of Object.entries(TACTICAL_TIERS)) {
    const guide = await read(`.harness/internal-skills/${stage}/GUIDE.md`);
    assert.ok(guide.startsWith(`---\nmodel_tier: ${tier}\n---\n`), `${stage} declares its tier`);
    assert.match(guide, /domain-model\/references\/template\.md|\(references\/template\.md\)/, `${stage} links the template`);
    assert.match(guide, /references\/deepening\.md|\(references\/deepening\.md\)/, `${stage} uses the shared preflight and input rules`);
  }

  // Only the flow list decides the order: the package runs the tests that guard it.
  const scripts = JSON.parse(await read('package.json')).scripts.test;
  for (const file of ['tests/domain_model_check.test.mjs', 'tests/tactical_design_stages.test.mjs']) assert.ok(scripts.includes(file), `npm test runs ${file}`);
});

const projectModel = (version) => `# 모델 색인\n\n| Context / 모델 ID | 상태 | Root / 소유 코드 | 규칙 ID → enforcement | 데이터 / transaction | 공개 계약 / 통신 | deployment / extraction trigger | 근거 |\n|---|---|---|---|---|---|---|---|\n| 커뮤니티 / 게시글 | accepted-target | ${version} | - | - | - | - | docs/specs |\n`;
const question = (id, title) => withDecisionContext({ question_id: id, title, options: [{ id: 'a', label: '첫째', consequence: '첫째 결과', evidence: [] }, { id: 'b', label: '둘째', consequence: '둘째 결과', evidence: [] }], recommended_option_id: 'a', rationale: '요구사항이 그렇게 말한다', decision_kind: null });
// The rule a design answer adds to the owning BIZ, and the rows that map it.

test('tactical-design runs after the requirements flow, asks its decision in one batch, passes the whole gate and hands over to tactical-technology', async (t) => {
  const flow = await consumerWorkflow(t, '게시글 삭제 기능을 추가해줘');
  const { workspace, treeGit, invoke, runStage, planSetId, specPath } = flow;
  const { requirements, approval } = await throughRequirements(flow);
  const tacticalDesign = specPath('tactical-design.md');
  const art = (path, kind) => ({ path, kind });
  const { document } = tacticalDesignFixture();
  assert.deepEqual(treeGit('log', '--format=%s', '-2').trim().split('\n'), [...REQUIREMENTS_STAGES].reverse().map((stage) => `${stage}: ${planSetId}`));

  const asked = await runStage('tactical-design', { extraArgs: approval, status: 'action_required', code: 'USER_DECISION_REQUIRED', summary: '일관성 질문 1건', questions: [question('con-1', '[INV-01] 언제 닫혀야 하나요?')], expectCommit: false });
  assert.equal(asked.prepared.input.context.transition.from_stage, 'requirements');
  assert.ok(asked.prepared.input.input_refs.some((reference) => reference.path === requirements && reference.kind === 'requirements'));
  const designed = await runStage('tactical-design', {
    extraArgs: ['--answer', 'b'],
    files: { [tacticalDesign]: document, 'docs/architecture/domain-model.md': projectModel('v1') },
    artifacts: [art(tacticalDesign, 'tactical_design'), art('docs/architecture/domain-model.md', 'model_index')],
  });
  assert.deepEqual(designed.files, ['docs/architecture/domain-model.md', tacticalDesign].sort());
  assert.deepEqual(JSON.parse(await readFile(join(dirname(designed.started.output_path), 'answers.json'), 'utf8')).map((entry) => entry.answer), ['b']);
  assert.equal(designed.finished.status, 'completed');
  assert.equal(invoke(workspace, 'harness-domain-model-check.mjs', ['--workspace-root', workspace]).ok, true, 'the installed command agrees with the runner on the finished document');
  const next = invoke(workspace, 'harness-prepare-input.mjs', ['--verbose', '--stage-id', 'tactical-technology']);
  assert.equal(next.input.context.transition.from_stage, 'tactical-design');
  assert.ok(next.input.input_refs.some((reference) => reference.path === tacticalDesign && reference.kind === 'tactical_design'));
});


test('the runner rejects tactical-design while the whole document fails the gate, keeps it running with Git visibility intact, and accepts the repaired document', async (t) => {
  const flow = await consumerWorkflow(t, '게시글 삭제 기능을 추가해줘');
  const { workspace, treeGit, beginStage, submitStage, finishStage, passDesignReviews, planSetId, specPath } = flow;
  const { approval } = await throughRequirements(flow);
  const tacticalDesign = specPath('tactical-design.md');
  const artifacts = [{ path: tacticalDesign, kind: 'tactical_design' }];
  const { document } = tacticalDesignFixture();
  const stageState = async (stage) => JSON.parse(await readFile(join(workspace, '.io/runtime/orchestrator/state.json'), 'utf8')).stages[stage];
  const visible = () => treeGit('status', '--short', '--untracked-files=all').split('\n').filter(Boolean).sort();
  await writeFile(join(workspace, 'app.txt'), 'ongoing application change\n');

  const design = await beginStage('tactical-design', { extraArgs: approval });
  const broken = '# 전술 설계\n\n- 상태: draft\n';
  await submitStage(design, { files: { [tacticalDesign]: broken }, artifacts });
  const head = treeGit('rev-parse', 'HEAD').trim();
  const rejected = finishStage(design);
  assert.equal(rejected.status, 1, rejected.stdout);
  const rejection = JSON.parse(rejected.stdout);
  assert.equal(rejection.code, 'GATE_ERROR');
  assert.equal(rejection.status, 'gate_error');
  assert.equal(rejection.gate, 'domain_model_check');
  assert.equal(rejection.stage, 'tactical-design');
  assert.ok(rejection.errors.length > 0);
  const gateFeedback = JSON.parse(await readFile(rejection.feedback_path, 'utf8'));
  assert.deepEqual(rejection.retry_input.gate_rejection, clipRejection(gateFeedback.gate_rejections[0]));
  assert.equal(treeGit('rev-parse', 'HEAD').trim(), head, 'a rejected result is not committed');
  assert.equal((await stageState('tactical-design')).status, 'running');
  assert.deepEqual(visible(), [' M app.txt', `?? ${tacticalDesign}`].sort());
  assert.equal(await readFile(join(workspace, tacticalDesign), 'utf8'), broken, 'the gate does not edit the stage document');

  await writeFile(join(workspace, tacticalDesign), document);
  await passDesignReviews(design.prepared.input.execution_id);
  const accepted = finishStage(design);
  assert.equal(accepted.status, 0, accepted.stdout || accepted.stderr);
  assert.equal(JSON.parse(accepted.stdout).status, 'completed');
  assert.equal(treeGit('log', '-1', '--format=%s').trim(), `tactical-design: ${planSetId}`);
  assert.deepEqual(treeGit('show', '--name-only', '--format=', 'HEAD').trim().split('\n'), [tacticalDesign]);
  assert.deepEqual(visible(), [' M app.txt']);
  assert.equal(await readFile(join(workspace, 'app.txt'), 'utf8'), 'ongoing application change\n');
});

test('tactical-design finish needs a design review when flagged, accepts it after a passing ledger review, and skips it without the flag', async (t) => {
  for (const flagged of [true, false]) {
    await t.test(flagged ? 'flagged' : 'unflagged', async (t2) => {
      const flow = await consumerWorkflow(t2, '게시글 삭제 기능을 추가해줘');
      const { workspace, beginStage, submitStage, finishStage, passDesignReviews, specPath } = flow;
      const { approval } = await throughRequirements(flow);
      const tacticalDesign = specPath('tactical-design.md');
      const { document } = tacticalDesignFixture();
      const design = await beginStage('tactical-design', { extraArgs: approval });
      await submitStage(design, { files: { [tacticalDesign]: document }, artifacts: [{ path: tacticalDesign, kind: 'tactical_design' }] });
      const executionId = design.prepared.input.execution_id;
      if (!flagged) {
        const { findExecutionInput } = await import('../.harness/src/workflow/execution-input.mjs');
        const { path: rel } = await findExecutionInput(workspace, executionId);
        const path = join(workspace, rel);
        const input = JSON.parse(await readFile(path, 'utf8'));
        delete input.context.tactical_design_review_required;
        await writeFile(path, JSON.stringify(input));
        const done = finishStage(design);
        assert.equal(done.status, 0, done.stdout || done.stderr);
        return;
      }
      const refused = finishStage(design);
      assert.equal(refused.status, 1, refused.stdout);
      const out = JSON.parse(refused.stdout);
      assert.equal(out.gate, 'tactical_design_review', 'both reviews of the round are asked for at once');
      assert.equal(out.errors[0].code, 'DESIGN_RULES_UNCHECKED');
      const advisory = { category: 'nonblocking', owner_stage: 'application-service', summary: 'Document the reason this path remains a follow-up', evidence: 'tactical-design.md § BC posts; method PostService.delete', rationale: 'The approved deletion contract is already complete and does not require this documentation.' };
      await passDesignReviews(executionId, [advisory], 'tactical_contract_reviewer');
      const early = (await readFile(join(workspace, '.io/runtime/executions', executionId, 'subagents.jsonl'), 'utf8')).split('\n').filter(Boolean).map((line) => JSON.parse(line)).find((entry) => entry.event === 'SubagentStart');
      assert.notEqual(early.denied, true, 'the contract review runs beside the rule check');
      assert.match(JSON.parse(finishStage(design).stdout).errors[0].message, /Rules not judged yet/, 'only the rule check is left');
      await passDesignReviews(executionId, [advisory]);
      const accepted = finishStage(design);
      assert.equal(accepted.status, 0, accepted.stdout || accepted.stderr);
      const checked = await readdir(join(workspace, `.io/runtime/reviews/design-rules-${flow.planSetId}`));
      assert.ok(checked.length > 0, 'the installed hook stored a result per rule');
      const stageResult = JSON.parse(await readFile(join(workspace, '.io/runtime/executions', executionId, 'result.json'), 'utf8'));
      assert.deepEqual(stageResult.review_followups, [advisory], 'passing review advisories are visible in the returned stage result');
    });
  }
});
