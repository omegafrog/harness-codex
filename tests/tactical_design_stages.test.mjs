import './support/trusted-codex-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { LEGACY_ASSETS } from '../.harness/src/installer/legacy-assets.mjs';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { updateProject } from '../.harness/src/installer/update.mjs';
import { protectLocalInstallArtifacts } from '../.harness/src/installer/local-exclude.mjs';
import { runDoctor } from '../.harness/src/doctor/doctor.mjs';
import { clipRejection } from '../.harness/src/workflow/gate-rejection-clip.mjs';
import { checkTacticalDesign } from '../.harness/src/workflow/domain-model-gate.mjs';
import { PRE_SPEC_STAGES, REQUIREMENTS_STAGES, TACTICAL_DESIGN_STAGES, WORKTREE_STAGE } from '../.harness/src/workflow/worktree-stages.mjs';
import { MODELS, SETUP, STAGE_TIERS, consumerWorkflow, gitIn, sourceRoot, stakeholderAnalysisDocument } from './support/consumer-workflow.mjs';
import { READ_ONLY_REQUIREMENTS, READ_ONLY_DOCUMENT, REQUIREMENTS, STATELESS_DOCUMENT, STATELESS_REQUIREMENTS, tacticalDesignFixture, templateDocument, upTo, draft, fixedRequirements, throughRequirements } from './support/domain-model-fixture.mjs';
import { withDecisionContext } from './support/decision-question.mjs';

const TEMPLATE = '.harness/internal-skills/domain-model/references/template.md';
const LEGACY_TEMPLATE = '.harness/internal-skills/domain-model/references/legacy-template.md';
const DEEPENING = '.harness/internal-skills/domain-model/references/deepening.md';
const GATE = '.harness/scripts/harness-domain-model-check.mjs';
const GATE_LIBRARY = '.harness/src/workflow/domain-model-gate.mjs';
const README_PATH = 'README.md';
const TACTICAL_TIERS = { 'tactical-design': 'low_performance' };
const FINAL_STAGE = 'tactical-design';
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

test('installed consumers get the tactical design assets, Git ignores them and keeps the plan set and project model documents visible', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'tactical-consumer-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const git = gitIn(root);
  execFileSync('git', ['init', '-q', root]);
  await mkdir(join(root, 'docs/architecture'), { recursive: true });
  await writeFile(join(root, 'app.txt'), 'original application\n');
  await writeFile(join(root, 'CONTEXT.md'), '# 프로젝트 컨텍스트\n');
  await writeFile(join(root, 'CONTEXT-MAP.md'), '# 소비자 소유 관계\n');
  await writeFile(join(root, 'docs/architecture/domain-model.md'), '# 소비자 모델 색인\n');
  git('add', 'app.txt', 'CONTEXT.md', 'CONTEXT-MAP.md', 'docs');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-qm', 'fixture');
  await writeFile(join(root, 'app.txt'), 'ongoing application change\n');
  await protectLocalInstallArtifacts(root, sourceRoot);
  await updateProject({ sourceRoot, targetRoot: root, initialize: true });
  await writeFile(join(root, '.harness/harness.yaml'), SETUP);

  const managed = [
    ...TACTICAL_DESIGN_STAGES.map((name) => `.harness/internal-skills/${name}/GUIDE.md`),
    TEMPLATE, LEGACY_TEMPLATE, DEEPENING, GATE,
    '.harness/src/workflow/worktree-stages.mjs',
    '.harness/src/workflow/stage-commit.mjs',
    '.harness/src/workflow/stage-input.mjs',
    '.harness/src/workflow/requirements-restart.mjs',
    GATE_LIBRARY, '.harness/src/workflow/execution-state.mjs', '.harness/scripts/harness-native-stage.mjs',
    '.harness/scripts/harness-result.mjs',
    '.codex/skills/setup/assets/CONTEXT-MAP.md',
  ];
  const lock = JSON.parse(await readFile(join(root, '.harness/harness-lock.json'), 'utf8'));
  for (const path of managed) {
    assert.ok(existsSync(join(root, path)), `installed: ${path}`);
    assert.ok(lock.files[path], `lock inventory: ${path}`);
    assert.match(git('check-ignore', '-v', path), /info\/exclude/, `ignored: ${path}`);
    assert.equal(await readFile(join(root, path), 'utf8'), await read(lock.files[path].source_path), `same content as its source: ${path}`);
  }

  // The tiers resolve from the installed guides, and the installed gate and flow lists are the source ones.
  const binding = (skill) => JSON.parse(execFileSync(process.execPath, [join(root, '.harness/scripts/harness-stage-runtime.mjs'), 'binding', '--root', root, '--skill', skill], { cwd: root, encoding: 'utf8' }));
  for (const [stage, tier] of Object.entries(TACTICAL_TIERS)) assert.deepEqual(binding(stage), { skill: stage, provider: 'codex', model_tier: tier, model: MODELS[tier], reasoning_effort: tier === 'high_performance' ? 'high' : tier === 'low_performance' ? 'minimal' : 'medium' }, stage);
  const installedStages = await import(pathToFileURL(join(root, '.harness/src/workflow/worktree-stages.mjs')));
  assert.deepEqual([...installedStages.PRE_SPEC_STAGES], PRE_SPEC_STAGES);
  const installedCommit = await import(pathToFileURL(join(root, '.harness/src/workflow/stage-commit.mjs')));
  assert.deepEqual(installedCommit.restartDocuments('tactical-design', 'x'), ['docs/specs/x/tactical-design.md', 'docs/specs/x/domain-model.md', 'docs/architecture/domain-model.md', 'CONTEXT.md', 'CONTEXT-MAP.md'], 'a restart restores the document under its current and its legacy name');
  assert.equal(typeof installedCommit.migrateLegacyTacticalDesign, 'function', 'the installed runner carries the legacy rename');
  assert.deepEqual(installedCommit.restartDocuments('bounded-context', 'x'), ['docs/specs/x', 'CONTEXT.md', 'CONTEXT-MAP.md', 'docs/architecture/domain-model.md']);

  // The installed gate runs from the consumer on the template's own example, and on a context without an Aggregate.
  const document = await templateDocument(sourceRoot);
  await mkdir(join(root, 'docs/specs/community'), { recursive: true });
  await writeFile(join(root, 'docs/specs/community/requirements.md'), REQUIREMENTS);
  await writeFile(join(root, 'docs/specs/community/tactical-design.md'), document);
  const gate = (...extra) => spawnSync(process.execPath, [join(root, GATE), '--requirements', join(root, 'docs/specs/community/requirements.md'), '--tactical-design', join(root, 'docs/specs/community/tactical-design.md'), ...extra], { cwd: root, encoding: 'utf8' });
  assert.equal(gate().status, 0, gate().stdout);
  await writeFile(join(root, 'docs/specs/community/tactical-design.md'), document.replace('| BIZ-03 | 신고 | 신고 | 신고를 접수한다 |\n', ''));
  assert.equal(gate().status, 1);
  assert.match(JSON.parse(gate().stdout).errors[0].message, /BIZ-03 maps to no model/);
  assert.equal(JSON.parse(gate().stdout).errors[0].owner_stage, 'tactical-design');
  assert.equal(gate('--stage', 'domain-model').status, 1, 'the installed gate has no stage to select');
  assert.match(gate('--stage', 'domain-model').stderr, /^Usage: harness-domain-model-check\.mjs/);
  await writeFile(join(root, 'docs/specs/community/requirements.md'), STATELESS_REQUIREMENTS);
  await writeFile(join(root, 'docs/specs/community/tactical-design.md'), STATELESS_DOCUMENT);
  assert.equal(gate().status, 0, `a bounded context with no state lifecycle and a Value Object that enforces its rules passes: ${gate().stdout}`);
  await writeFile(join(root, 'docs/specs/community/tactical-design.md'), STATELESS_DOCUMENT.replace(/^\| (?:INV|EX)-\d+ \| - \|.*\n/gm, ''));
  assert.equal(gate().status, 1);
  assert.deepEqual(JSON.parse(gate().stdout).errors.map((error) => error.code), ['RULE_NO_ENFORCEMENT', 'RULE_NO_ENFORCEMENT'], 'a rule that no behaviour enforces does not');
  await writeFile(join(root, 'docs/specs/community/requirements.md'), READ_ONLY_REQUIREMENTS);
  await writeFile(join(root, 'docs/specs/community/tactical-design.md'), READ_ONLY_DOCUMENT);
  assert.equal(gate().status, 0, `a read-only Aggregate, an unmerged immediate decision and a Value Object context pass: ${gate().stdout}`);
  await writeFile(join(root, 'docs/specs/community/requirements.md'), REQUIREMENTS);
  const current = /```markdown\n([\s\S]+?)\n```/.exec(await read(TEMPLATE))[1];
  const currentRequirements = `# 요구사항

### BIZ-01 게시글 작성

- INV-01 본문이 비어 있으면 게시글을 작성할 수 없다.
`;
  const currentPath = 'docs/specs/community/tactical-design.md';
  await writeFile(join(root, 'docs/specs/community/requirements.md'), currentRequirements);
  await writeFile(join(root, currentPath), current);
  assert.equal(gate().status, 0, gate().stdout);
  await writeFile(join(root, currentPath), current.replace('<li><code>text: 본문 내용</code>', '<li>포함 위치 — 게시글 본문</li><li><code>text: 본문 내용</code>'));
  assert.equal(gate().status, 0, 'Value Object inclusion metadata is not a field');
  await writeFile(join(root, currentPath), current.replace('<li><code>text: 본문 내용</code> — 비어 있을 수 없음(INV-01)</li>', '<li>포함 위치 — 게시글 본문</li>'));
  assert.ok(JSON.parse(gate().stdout).errors.some(({ code }) => code === 'MODEL_FIELDS_INCOMPLETE'), 'inclusion metadata cannot replace typed fields');
  await writeFile(join(root, currentPath), current.replace('| PostBody.from |', '| PostBody.missing |'));
  assert.equal(JSON.parse(gate().stdout).errors[0].code, 'RULE_METHOD_UNKNOWN');
  await writeFile(join(root, currentPath), current.replace('<li><code>postId: 게시글 식별</code> — 게시글 하나를 구별한다</li>', ''));
  assert.equal(JSON.parse(gate().stdout).errors[0].code, 'MODEL_FIELDS_INCOMPLETE');
  await writeFile(join(root, currentPath), current.replace(/^\| AS-01.*\n/m, ''));
  assert.ok(JSON.parse(gate().stdout).errors.some(({ code }) => code === 'BIZ_WITHOUT_APPLICATION_METHOD'));
  await writeFile(join(root, currentPath), current.replace('/ 롤백 저장 오류 시', ''));
  assert.equal(JSON.parse(gate().stdout).errors[0].code, 'TRANSACTION_INCOMPLETE');
  await writeFile(join(root, currentPath), current);
  const installedGate = await import(pathToFileURL(join(root, GATE_LIBRARY)));
  const workspaceGate = () => installedGate.checkWorkspaceTacticalDesign({ root, planSetId: 'community' });
  const stageGate = (skill) => installedGate.evaluateTacticalDesignGate({ root, input: { skill, context: { plan_set_id: 'community' } }, envelope: { status: 'completed', code: 'OK' } });
  await writeFile(join(root, currentPath), current.replace('<li><code>postId: 게시글 식별</code> — 게시글 하나를 구별한다</li>', ''));
  assert.ok((await stageGate('tactical-design')).errors.some(({ code }) => code === 'MODEL_FIELDS_INCOMPLETE'));
  await writeFile(join(root, currentPath), current.replace('| PostBody.from |', '| PostBody.missing |'));
  assert.ok((await stageGate('tactical-design')).errors.some(({ code }) => code === 'RULE_METHOD_UNKNOWN'));
  await writeFile(join(root, currentPath), current.replace('/ 롤백 저장 오류 시', ''));
  assert.ok((await stageGate('tactical-design')).errors.some(({ code }) => code === 'TRANSACTION_INCOMPLETE'));
  await writeFile(join(root, currentPath), current);
  assert.ok((await stageGate('tactical-design')).errors.some(({ code }) => code === 'CLASS_DIAGRAM_ARTIFACT_INVALID'));
  assert.equal((await workspaceGate()).errors[0].code, 'CLASS_DIAGRAM_ARTIFACT_INVALID');
  const diagrams = 'docs/specs/community/diagrams';
  await mkdir(join(root, diagrams));
  const plantUml = '@startuml\nclass Post\nclass PostBody\nPost *-- PostBody\n@enduml\n';
  await writeFile(join(root, diagrams, 'community.class.puml'), plantUml);
  assert.equal((await workspaceGate()).ok, true);
  await mkdir(join(root, 'docs/adr'));
  await writeFile(join(root, 'docs/adr/post.md'), '# 게시글 도메인 판단\n');

  // Plan set documents, the project's model rows and the glossary are project-owned and stay visible next to application changes.
  await writeFile(join(root, 'docs/architecture/domain-model.md'), '# 소비자 모델 색인\n\n| 커뮤니티 / 게시글 | accepted-target |\n');
  await writeFile(join(root, 'CONTEXT.md'), '# 프로젝트 컨텍스트\n\n- 신고\n');
  const status = git('status', '--short', '--untracked-files=all');
  assert.match(status, /\?\? docs\/specs\/community\/tactical-design\.md/);
  assert.match(status, /\?\? docs\/specs\/community\/requirements\.md/);
  assert.match(status, /\?\? docs\/adr\/post\.md/);
  assert.match(status, /\?\? docs\/specs\/community\/diagrams\/community\.class\.puml/);
  assert.match(status, /^ M docs\/architecture\/domain-model\.md$/m, 'the project model document is project-owned');
  assert.match(status, /^ M CONTEXT\.md$/m, 'the glossary is project-owned');
  assert.match(status, /^ M app\.txt$/m, 'application changes stay visible and untouched');
  assert.doesNotMatch(status, /\.codex\/|\.harness\/|\.claude\/|\.agents\/|\.io\//, 'Harness-managed files stay out of commits');
  for (const path of ['docs/specs/community/tactical-design.md', 'docs/architecture/domain-model.md', 'CONTEXT.md', 'CONTEXT-MAP.md']) assert.throws(() => git('check-ignore', '-q', path), `not ignored: ${path}`);

  // Doctor accepts the installation, reports a missing tactical asset, and update restores it without touching project documents.
  let doctor = await runDoctor({ root, sourceRoot });
  assert.equal(doctor.diagnostics.some((item) => item.code === 'execution_asset_missing'), false);
  const removed = [TEMPLATE, LEGACY_TEMPLATE, DEEPENING, GATE, GATE_LIBRARY, '.harness/internal-skills/aggregate-design/GUIDE.md'];
  for (const path of removed) await unlink(join(root, path));
  await writeFile(join(root, '.harness/internal-skills/context-boundary/GUIDE.md'), 'outdated guide\n');
  // Guides of the merged stages, as the releases shipped them, are retired by the update (skipped when the history is not available).
  const retiredGuides = LEGACY_ASSETS.filter((asset) => ['domain-service', 'integration-design'].some((name) => asset.path === `.harness/internal-skills/${name}/GUIDE.md`));
  assert.equal(retiredGuides.length, 2);
  const shipped = [];
  for (const asset of retiredGuides) {
    const shown = spawnSync('git', ['show', `${asset.release}:${asset.path}`], { cwd: sourceRoot });
    if (shown.status !== 0 || createHash('sha256').update(shown.stdout).digest('hex') !== asset.sha256) continue;
    await mkdir(join(root, dirname(asset.path)), { recursive: true });
    await writeFile(join(root, asset.path), shown.stdout);
    shipped.push(asset.path);
  }
  doctor = await runDoctor({ root, sourceRoot });
  for (const path of removed) assert.ok(doctor.diagnostics.some((item) => item.code === 'execution_asset_missing' && item.path === join(root, path)), `missing: ${path}`);
  await updateProject({ sourceRoot, targetRoot: root });
  for (const path of shipped) assert.equal(existsSync(join(root, path)), false, `retired: ${path}`);
  for (const path of [...removed, '.harness/internal-skills/context-boundary/GUIDE.md']) assert.equal(await readFile(join(root, path), 'utf8'), await read(path), `restored: ${path}`);
  // `harness-codex update` replaces a runner from before the gate enforcement, so installed consumers start enforcing it.
  const outdated = [GATE_LIBRARY, '.harness/scripts/harness-native-stage.mjs', '.harness/src/workflow/execution-state.mjs'];
  for (const path of outdated) await writeFile(join(root, path), 'outdated\n');
  await updateProject({ sourceRoot, targetRoot: root, force: true });
  for (const path of outdated) assert.equal(await readFile(join(root, path), 'utf8'), await read(path), `updated: ${path}`);
  for (const path of managed) assert.match(git('check-ignore', '-v', path), /info\/exclude/, `still ignored after update: ${path}`);
  assert.equal((await runDoctor({ root, sourceRoot })).diagnostics.some((item) => item.code === 'execution_asset_missing'), false);
  assert.equal(await readFile(join(root, currentPath), 'utf8'), current);
  assert.equal(await readFile(join(root, 'docs/adr/post.md'), 'utf8'), '# 게시글 도메인 판단\n');
  assert.equal((await workspaceGate()).ok, true);
  assert.equal(await readFile(join(root, 'app.txt'), 'utf8'), 'ongoing application change\n');
  assert.equal(await readFile(join(root, 'CONTEXT-MAP.md'), 'utf8'), '# 소비자 소유 관계\n');
  assert.match(git('status', '--short', '--untracked-files=all'), /\?\? docs\/specs\/community\/tactical-design\.md/);
});

const projectModel = (version) => `# 모델 색인\n\n| Context / 모델 ID | 상태 | Root / 소유 코드 | 규칙 ID → enforcement | 데이터 / transaction | 공개 계약 / 통신 | deployment / extraction trigger | 근거 |\n|---|---|---|---|---|---|---|---|\n| 커뮤니티 / 게시글 | accepted-target | ${version} | - | - | - | - | docs/specs |\n`;
const question = (id, title) => withDecisionContext({ question_id: id, title, options: [{ id: 'a', label: '첫째', consequence: '첫째 결과', evidence: [] }, { id: 'b', label: '둘째', consequence: '둘째 결과', evidence: [] }], recommended_option_id: 'a', rationale: '요구사항이 그렇게 말한다', decision_kind: null });
// The rule a design answer adds to the owning BIZ, and the rows that map it.
const NEW_RULE = '  - INV-05 신고는 접수한 뒤 하루 안에 닫힌다 — 출처: answers.json `q-deadline`\n';
const withNewRule = (document) => document
  .replace('| EX-01 | 인증 | 인증 시스템 | 방문자 판별은 외부 시스템이 한다 |\n', (row) => `${row}| INV-05 | 신고 | 신고 | 닫는 기한은 신고의 규칙이다 |\n`)
  .replace('| INV-04 | 신고 | Domain Service | Aggregate 안 |\n', (row) => `${row}| INV-05 | 신고 | \`신고.닫기()\` | Aggregate 안 |\n`);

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


test('a skipped stakeholder-analysis makes the tactical stages record the skip without writing, and tactical-technology follows context-boundary', async (t) => {
  const flow = await consumerWorkflow(t, '게시글 삭제 기능을 추가해줘');
  const { workspace, treeGit, invoke, runStage, planSetId, specPath } = flow;
  const analysis = specPath('stakeholder-analysis.md');
  await runStage('discover', { files: { [analysis]: '# Stakeholder 분석\n\n- 판정: 생략\n- 근거: 기존 승인 Spec의 업무 하나 안의 변경\n' }, artifacts: [{ path: analysis, kind: 'stakeholder_analysis' }], summary: '생략 판정' });
  const head = treeGit('rev-parse', 'HEAD').trim();
  for (const stage of PRE_SPEC_STAGES.slice(1)) {
    const result = await runStage(stage, { summary: `생략: stakeholder-analysis 판정 생략 (${analysis})`, expectCommit: false });
    assert.equal(result.finished.result.artifacts.length, 0, `${stage} wrote nothing`);
  }
  assert.equal(treeGit('rev-parse', 'HEAD').trim(), head);
  assert.equal(existsSync(join(workspace, specPath('tactical-design.md'))), false, 'a skipped analysis leaves no tactical-design.md');
  const next = invoke(workspace, 'harness-prepare-input.mjs', ['--verbose', '--stage-id', 'tactical-technology']);
  assert.equal(next.input.context.transition.from_stage, 'tactical-design');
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

test('a stage relaunched after a block gets the previous result labelled as evidence of an earlier attempt, and the installed guides make it re-run the gate before it blocks again', async (t) => {
  const flow = await consumerWorkflow(t, '게시글 삭제 기능을 추가해줘');
  const { workspace, treeGit, runStage, specPath } = flow;
  const { approval } = await throughRequirements(flow);
  const tacticalDesign = specPath('tactical-design.md');
  const artifacts = [{ path: tacticalDesign, kind: 'tactical_design' }];
  const { document } = tacticalDesignFixture();
  await writeFile(join(workspace, 'app.txt'), 'ongoing application change\n');

  const staleSummary = 'DECISION_AGGREGATE_MISMATCH (EX-03): 요구사항을 다시 확인해야 한다';
  const blocked = await runStage('tactical-design', { extraArgs: approval, status: 'blocked', code: 'DEPENDENCY_INCOMPLETE', summary: staleSummary, expectCommit: false, resultExtra: { owner_stage: 'requirements', dependency_gap: staleSummary } });
  assert.equal(blocked.prepared.input.context.previous_result_note, undefined, 'a first run has no previous attempt');
  assert.equal(blocked.prepared.input.context.previous_result_ref, undefined);

  const feedback = 'Harness가 업데이트되어 그 gate 검사는 제거되었습니다. tactical-design을 재실행하세요.';
  const relaunched = await runStage('tactical-design', { extraArgs: ['--feedback', feedback], files: { [tacticalDesign]: document }, artifacts });
  const { context, input_refs: refs } = relaunched.prepared.input;
  assert.match(context.previous_result_note, /evidence of an earlier attempt/);
  assert.match(context.previous_result_note, /Re-run the check on the current files before relying on any of them/);
  assert.equal(context.previous_result_ref, `runtime/executions/${blocked.prepared.input.execution_id}/result.json`);
  assert.ok(refs.some((reference) => reference.kind === 'previous_execution_result' && reference.path === context.previous_result_ref));
  assert.equal(JSON.parse(await readFile(join(dirname(relaunched.started.output_path), 'feedback.json'), 'utf8')).feedback, feedback);
  assert.equal(relaunched.finished.status, 'completed');

  const revision = await runStage('tactical-design', { extraArgs: ['--feedback', '중복 판정 기준을 하루로 바꿔 줘', '--user-revision', 'true'], files: { [tacticalDesign]: `${document}\n<!-- 사용자 수정 -->\n` }, artifacts });
  assert.equal(revision.prepared.input.context.user_revision, true);
  assert.equal(revision.prepared.input.context.previous_result_note, undefined, 'a revision of a completed stage is not a retry of an attempt');

  const owned = [DEEPENING, '.harness/src/workflow/stage-input.mjs'];
  for (const path of owned) {
    assert.equal(await readFile(join(workspace, path), 'utf8'), await read(path), `installed: ${path}`);
    assert.match(treeGit('check-ignore', '-v', path), /info\/exclude/, `ignored: ${path}`);
  }
  assert.match(await readFile(join(workspace, DEEPENING), 'utf8'), /## 최종 검증과 차단 후 재개[\s\S]*현재 문서[\s\S]*harness-domain-model-check\.mjs --workspace-root <absolute workspace root>/);
  assert.match(await readFile(join(workspace, '.codex/agents/workflow_stage.toml'), 'utf8'), /`context\.previous_result_note`\): re-run the check on the current files/);
  const status = treeGit('status', '--short', '--untracked-files=all');
  assert.match(status, /^ M app\.txt$/m);
  assert.doesNotMatch(status, /\.codex\/|\.harness\/|\.claude\/|\.agents\/|\.io\//);
});

test('a plan set that an earlier Harness started is renamed to tactical-design.md when tactical-design is prepared, keeps its history and keeps Git visibility', async (t) => {
  const flow = await consumerWorkflow(t, '게시글 삭제 기능을 추가해줘');
  const { workspace, treeGit, beginStage, submitStage, finishStage, passDesignReviews, planSetId, specPath } = flow;
  const { requirements, approval } = await throughRequirements(flow);
  const legacy = specPath('domain-model.md');
  const current = specPath('tactical-design.md');
  const projectIndex = 'docs/architecture/domain-model.md';
  const { document } = tacticalDesignFixture();
  const visible = () => treeGit('status', '--short', '--untracked-files=all').split('\n').filter(Boolean).sort();
  // The earlier Harness wrote and committed the document as domain-model.md, next to the project's own model index.
  await mkdir(join(workspace, dirname(projectIndex)), { recursive: true });
  await writeFile(join(workspace, legacy), `${document}\n<!-- 이전 Harness -->\n`);
  await writeFile(join(workspace, projectIndex), projectModel('v1'));
  treeGit('add', legacy, projectIndex);
  treeGit('commit', '-qm', `domain-model: ${planSetId}`);
  await writeFile(join(workspace, 'app.txt'), 'ongoing application change\n');

  const design = await beginStage('tactical-design', { extraArgs: approval });
  assert.equal(existsSync(join(workspace, legacy)), false, 'the legacy name is gone before the stage runs');
  assert.match(await readFile(join(workspace, current), 'utf8'), /이전 Harness/);
  assert.equal(await readFile(join(workspace, projectIndex), 'utf8'), projectModel('v1'), 'the project model index is never renamed');
  assert.deepEqual(visible(), [' M app.txt', `R  ${legacy} -> ${current}`].sort());

  await submitStage(design, { files: { [current]: document }, artifacts: [{ path: current, kind: 'tactical_design' }] });
  await passDesignReviews(design.prepared.input.execution_id);
  const accepted = finishStage(design);
  assert.equal(accepted.status, 0, accepted.stdout || accepted.stderr);
  assert.equal(treeGit('log', '-1', '--format=%s').trim(), `tactical-design: ${planSetId}`);
  assert.equal(treeGit('ls-tree', '--name-only', 'HEAD', '--', legacy).trim(), '');
  assert.deepEqual(treeGit('log', '--follow', '--format=%s', '--', current).trim().split('\n'), [`tactical-design: ${planSetId}`, `domain-model: ${planSetId}`], 'history follows the file across the rename');
  assert.deepEqual(visible(), [' M app.txt']);

  for (const path of ['.harness/scripts/harness-prepare-input.mjs', '.harness/src/workflow/stage-commit.mjs']) assert.match(treeGit('check-ignore', '-v', path), /info\/exclude/, `ignored: ${path}`);
  for (const path of [current, legacy, projectIndex, requirements]) assert.throws(() => treeGit('check-ignore', '-q', path), `not ignored: ${path}`);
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
      assert.equal(out.gate, 'tactical_design_review');
      assert.equal(out.errors[0].reason, 'MISSING');
      const advisory = { category: 'nonblocking', owner_stage: 'application-service', summary: 'Document the reason this path remains a follow-up', evidence: 'tactical-design.md § BC posts; method PostService.delete', rationale: 'The approved deletion contract is already complete and does not require this documentation.' };
      await passDesignReviews(executionId, [advisory]);
      const accepted = finishStage(design);
      assert.equal(accepted.status, 0, accepted.stdout || accepted.stderr);
      const stageResult = JSON.parse(await readFile(join(workspace, '.io/runtime/executions', executionId, 'result.json'), 'utf8'));
      assert.deepEqual(stageResult.review_followups, [advisory], 'passing review advisories are visible in the returned stage result');
    });
  }
});
