import './support/trusted-codex-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { updateProject } from '../.harness/src/installer/update.mjs';
import { protectLocalInstallArtifacts } from '../.harness/src/installer/local-exclude.mjs';
import { runDoctor } from '../.harness/src/doctor/doctor.mjs';
import { WORKTREE_STAGE, MERGED_STAGE_PARTS, REQUIREMENTS_STAGES, TACTICAL_DESIGN_STAGES } from '../.harness/src/workflow/worktree-stages.mjs';
import { MODELS, SETUP, STAGE_TIERS, consumerWorkflow, gitIn, sourceRoot } from './support/consumer-workflow.mjs';

const TEMPLATE = '.harness/internal-skills/requirements-fix/references/template.md';
// ADR-016 D3a: the guides and the workflow map still describe the parts the merged stages run in order.
const PART_STAGES = REQUIREMENTS_STAGES.flatMap((stage) => MERGED_STAGE_PARTS[stage]);
const read = (path) => readFile(join(sourceRoot, path), 'utf8');
const fenced = (text, language) => [...text.matchAll(new RegExp('```' + language + '\\n([\\s\\S]*?)\\n```', 'g'))].map((match) => match[1]);

test('the requirements.md template, the stage guides and the orchestrator agree on the flow and the shape', async () => {
  // The orchestrator entry links the map, which owns the detailed stage order.
  assert.deepEqual(REQUIREMENTS_STAGES, ['discover', 'requirements']);
  for (const stage of REQUIREMENTS_STAGES) assert.ok(Object.values(WORKTREE_STAGE).includes(stage), `${stage} is a worktree stage`);
  const orchestrator = await read('.codex/skills/orchestrator/SKILL.md');
  assert.doesNotMatch(orchestrator, /\]\(references\//);
  assert.doesNotMatch(orchestrator, /먼저 `bounded-context`부터 `--restart-requirements true`/);
  const map = await read('.codex/skills/orchestrator/references/workflow-map.md');
  for (const flow of [REQUIREMENTS_STAGES, MERGED_STAGE_PARTS.requirements]) assert.ok(map.includes(flow.map((stage) => `\`${stage}\``).join(' → ')), 'the workflow map names the flow in order');

  // The template owns the final shape.
  const template = await read(TEMPLATE);
  const document = fenced(template, 'markdown').find((block) => block.startsWith('# 요구사항 명세'));
  assert.ok(document, 'the template carries the document shape');
  assert.deepEqual([...document.matchAll(/^## (.+)$/gm)].map((match) => match[1]), ['목표', '업무 목록', '2. 업무', '6. 공통', '요청 원문', '7. 출처 기록']);
  assert.match(document, /^- 상태: draft \| fixed$/m);
  // Subdomains, contexts and the event flow have their own documents; requirements.md only links them.
  assert.match(document, /\]\(\.\.\/\.\.\/\.\.\/CONTEXT-MAP\.md\)/);
  assert.doesNotMatch(document, /서브도메인 후보|바운디드 컨텍스트|비교한 대안|도메인 이벤트 \|/);
  const map1 = fenced(template, 'markdown').find((block) => block.startsWith('## 2. 경계'));
  const setupMap = await read('.codex/skills/setup/assets/CONTEXT-MAP.md');
  for (const header of ['| 요구사항 | SD | 이름 | 업무 범위 | 포함 업무 | 근거 | 상태 |', '| Context ID | Bounded Context | 책임 | 주 입력 | 주 출력 | 경계 이유 | 상태·기존 기록 | 출처 |']) {
    assert.ok(map1.includes(header), header);
    assert.ok(setupMap.includes(header), `a new project's map has the same columns: ${header}`);
  }
  assert.match(map1, /\| community\(BIZ-01, BIZ-02\) \|[^\n]*\| fixed \|/, 'a row carries the context of its BIZ');
  assert.doesNotMatch(document, /\| 용어 \|/, 'terms live in CONTEXT.md only');
  assert.match(document, /\]\(\.\.\/\.\.\/\.\.\/CONTEXT\.md\)/);
  const biz = document.slice(document.indexOf('### BIZ-01'), document.indexOf('## 6. 공통'));
  for (const heading of ['흐름', '핵심 규칙', '완료 조건', '예외']) assert.match(biz, new RegExp(`^#### ${heading}(?:: \\S.*)?$`, 'm'), heading);
  for (const field of ['상태', '통과', '컨텍스트', '참여한 stakeholder']) assert.doesNotMatch(biz, new RegExp(`^- ${field}:`, 'm'), field);
  assert.doesNotMatch(biz, /변경 이력/, 'a document holds only what is valid now');
  assert.doesNotMatch(biz, /^- (?:시작 조건|응답|이벤트 흐름):/m, 'the purpose and the normal scenario already say these');
  assert.match(biz, /INV-01/); assert.match(biz, /EX-01/); assert.match(biz, /AC-01/);
  for (const source of ['요청 원문', 'CAND-02 채택', '사용자 결정', '요청 해석(에이전트 제안)']) assert.ok(template.includes(source), `source: ${source}`);
  for (const heading of ['6.1 범위·비목표', '6.2 우선순위·트레이드오프', '6.3 업무 상태·전이', '6.4 E2E 시나리오']) assert.ok(document.includes(heading), heading);
  assert.doesNotMatch(document, /\]\(diagrams\/events\/<name>\.svg\)/, 'the template no longer links a rendered .svg');

  // The record keeps the roles' positions and the user's decisions; the requirements they settle live in requirements.md.
  const analysis = await read('.harness/internal-skills/stakeholder-analysis/references/output-template.md');
  assert.doesNotMatch(analysis, /요구사항 초안\n|## 7\./);
  assert.match(analysis, /사용자 결정, 역할별 최종 입장, 사용자 의도, 의도 대조, 추가 제안/);
  assert.match(await read('.harness/internal-skills/discover/GUIDE.md'), /Writing any document other than `stakeholder-analysis\.md`/);

  // One guide does the whole second stage; the former stage names only point at it.
  const guide = await read('.harness/internal-skills/requirements/GUIDE.md');
  for (const part of ['requirements-fix/references/template.md', '`판정: 생략`', 'context.workspace.preflight', 'context.workspace.documents', '[ddd-design](../ddd-design/GUIDE.md)', 'model-continuity.md', 'language-lifecycle.md', '`accepted-target`', '`result.owner_stage: stakeholder-analysis`', 'No event diagram is drawn', '`상태` to `fixed` automatically']) assert.ok(guide.includes(part), part);
  assert.doesNotMatch(guide, /hotspot|\.puml|`core`|harness-spec-path|harness-workspace-preflight|stakeholder_persona/);
  assert.match(guide, /upstream, downstream, each context's responsibility, the communication contract[^`]*`전달 방식`[^\n]*`판단 소유자`/);
  assert.match(guide, /Write `미정` with the reason when the evidence does not say/);
  assert.match(guide, /has no `판단 소유자` column gets the column added/);
  for (const former of ['subdomain-candidates', 'ubiquitous-language', 'subdomain-classification', 'requirements-fix', 'bounded-context']) {
    const pointer = await read(`.harness/internal-skills/${former}/GUIDE.md`);
    assert.match(pointer, /^---\nmodel_tier: (implementation|high_performance|low_performance)\n---/, former);
    assert.match(pointer, /\]\(\.\.\/requirements\/GUIDE\.md\)/, former);
  }
  const dispatch = await read('.codex/skills/orchestrator/references/dispatch.md');
  assert.match(dispatch, /`prompt`를 바꾸지 않고 서브에이전트 하나를 띄운다/);
  // The map template every new project gets carries the decision owner next to the contract, and the guide's wording matches it.
  assert.match(await read('.codex/skills/setup/assets/CONTEXT-MAP.md'), /^\| Upstream \| Downstream \| Upstream 책임 \| Downstream 책임 \| 통신 계약 \| 판단 소유자 \| 상태·근거 \|\n\|---\|---\|---\|---\|---\|---\|---\|$/m);
  // The user sees which stakeholder each candidate question came from, by role and participant ID.
  const analysisGuide = (await read('.harness/internal-skills/discover/GUIDE.md')) + await read('.harness/internal-skills/stakeholder-analysis/references/ask-and-record.md');
  assert.match(analysisGuide, /Start each question title with the stakeholders it came from, each by the role and ID of the participant table/);
  assert.match(analysisGuide, /`\[제안: 요청 해석\(에이전트\)\] OPEN-01/);
  assert.doesNotMatch(await read('.harness/internal-skills/stakeholder-persona/GUIDE.md'), /Events mode|mode: events/);
  const coverage = await read('.harness/internal-skills/requirements-fix/references/coverage.md');
  assert.match(coverage, /확정 조건/);
  assert.doesNotMatch(`${guide}\n${coverage}`, /product-spec\/GUIDE\.md|grill-with-docs|how-to-grill/);

  // The Product guide and the DDD guide treat requirements.md as a fixed input.
  assert.match(await read('.harness/internal-skills/product-spec/GUIDE.md'), /`상태: fixed`[\s\S]*requirements\.md BIZ-xx/);
  assert.match(await read('.harness/internal-skills/ddd-design/GUIDE.md'), /do not compare the boundaries again/);
});

// Attempt 008: a feedback recovery of event-storming spawned a persona and interrupted it 2.6 seconds later. The tables from
// the first run already held the persona output, so the guides must say when a resumed run spawns none.
test('a feedback or recovery run reuses the recorded persona output and the guides name the markers the runner writes for it', async () => {
  const input = await read('.harness/src/workflow/stage-input.mjs');
  assert.ok(input.includes('previous_result_ref') && input.includes("kind: 'previous_execution_result'"), 'the runner writes both resume markers');
  const analysis = await read('.harness/internal-skills/discover/GUIDE.md');
  assert.match(analysis, /the ledger holds everything else, so read no earlier input or result/);
  assert.match(analysis, /never rerun a role whose reply is recorded/);
});

test('the requester is a stakeholder: requested features are settled, and a persona candidate anchored in the request is never dropped as out of scope', async () => {
  const { checkStakeholderAnalysis } = await import('../.harness/src/workflow/stakeholder-analysis-gate.mjs');
  const request = '$orchestrator 계산기 웹 앱 만들어. 유저 인증과 커뮤니티 기능 있어야 해.';
  const participants = '| ID | 구분 | 역할 | 실행 | 선택 근거 |\n|---|---|---|---|---|\n| REQUESTER | 요청자 | 요청자 | 요청 원문 | 요청 기능 |\n| LENS-DOMAIN | 전문가 관점 | 도메인 전문가 | 실행 | 기본 관점 |\n';
  const features = (decision = '확정', phrase = '커뮤니티 기능') => `| 요청 기능 | 요청 문구 | 제안자 | 결정 | 출처 | 내용 질문 |\n|---|---|---|---|---|---|\n| 커뮤니티 | "${phrase}" | REQUESTER | ${decision} | 요청 원문 | q:4 |\n`;
  const observation = (anchor) => `| 제안자 | 관찰 | 요청 앵커 | 근거 |\n|---|---|---|---|\n| LENS-DOMAIN | 게시물 작성자만 수정한다 | "${anchor}" | 근거 |\n`;
  const openFacts = '\n### 미확정 사실\n\n| ID | 구분 | 사실 | 바뀌는 동작 | 처리 | 근거 |\n|---|---|---|---|---|---|\n| OPEN-01 | 이용 조건 | 이용 주체 | 권한 | 확정 | 요청 원문 "유저 인증" |\n';
  const codes = (analysis) => checkStakeholderAnalysis({ request, analysis: analysis + openFacts }).errors.map(({ code }) => code);
  assert.deepEqual(codes(`# 분석\n\n${participants}\n${features()}\n${observation('결제 기능')}`), [], 'an observation anchored outside the request is kept out of scope');
  assert.deepEqual(codes(`# 분석\n\n${participants}\n${features()}\n${observation('유저 인증과 커뮤니티 기능')}`), ['ANCHORED_CANDIDATE_EXCLUDED'], 'the E2E defect: an anchored community candidate was moved out of scope');
  assert.deepEqual(codes(`# 분석\n\n${features()}`), ['REQUESTER_MISSING']);
  assert.deepEqual(codes(`# 분석\n\n${participants}`), ['REQUESTED_FEATURES_MISSING']);
  const asked = checkStakeholderAnalysis({ request, analysis: `# 분석\n\n${participants}\n${features('대기')}` + openFacts });
  assert.deepEqual(asked.errors, [], 'a requested feature recorded as not settled is a format note, not a refusal');
  assert.deepEqual(asked.notes.map(({ code }) => code), ['REQUESTED_FEATURE_ASKED']);
  const unquoted = checkStakeholderAnalysis({ request, analysis: `# 분석\n\n${participants}\n${features('확정', '게시판 기능')}` + openFacts });
  assert.deepEqual(unquoted.errors, [], 'a quote not found in the request is a format note');
  assert.deepEqual(unquoted.notes.map(({ code }) => code), ['REQUESTED_FEATURE_NOT_QUOTED']);
  assert.deepEqual(codes(`# 분석\n\n${participants}\n${features()}\n| 제안자 | 관찰 | 근거 |\n|---|---|---|\n| LENS-DOMAIN | 관찰 | 근거 |\n`), ['OBSERVATION_ANCHOR_MISSING']);
  assert.ok(checkStakeholderAnalysis({ request, analysis: '# 분석\n\n- 판정: 생략\n' }).ok, 'a skipped analysis is not checked');

  const candidates = await read('.harness/internal-skills/requirements/GUIDE.md');
  assert.match(candidates, /다른 활동의 규칙·예외·정책에 묻힌 독립 완료도 드러낸다/);
  assert.match(candidates, /`result\.owner_stage: stakeholder-analysis`/);
  const analysisGuide = (await read('.harness/internal-skills/discover/GUIDE.md')) + await read('.harness/internal-skills/stakeholder-analysis/references/ask-and-record.md');
  assert.match(analysisGuide, /Asking whether something the request itself names is in scope/);
  assert.match(analysisGuide, /split the idea into its parts once/);
  assert.match(analysisGuide, /A goal such as `RAG 개선` alone is no part/);
  // discover does the discussion only; the work of later stages is not in its guide.
  assert.doesNotMatch(await read('.harness/internal-skills/discover/GUIDE.md'), /hotspot|\.puml|`BIZ|`CAND|gap_reviewer/);
});

test('a BIZ field is written once: a second field of the same name is rejected, placeholders filled in place pass', async () => {
  const { checkRequirementsDocument } = await import('../.harness/src/workflow/requirements-document-gate.mjs');
  const biz = (extra = '') => `### BIZ-03 로그인 (SD-02)\n\n- 상태: draft\n- 업무 규칙: 없음 — 후속 stage가 채운다\n- 예외 시나리오:\n  - EX-02 로그인 실패를 알린다 — 출처: answers.json \`q:3\`\n- 이벤트 흐름:\n\n  | 순서 | 행위자 |\n  |---|---|\n  | 1 | 사용자 |\n${extra}- 출처·변경 이력:\n  - event-storming: 반영\n`;
  const other = '### BIZ-04 게시글 읽기 (SD-03)\n\n- 업무 규칙: 없음 — 후속 stage가 채운다\n- 예외 시나리오: 없음 — 후속 stage가 채운다\n\n## 4. 서브도메인 간 이벤트\n\n- 예외 시나리오: 문서 공통 절의 같은 이름은 BIZ 밖이다\n';
  const ok = checkRequirementsDocument({ requirements: `# 요구사항 명세\n\n${biz()}\n${other}`, stage: 'event-storming' });
  assert.deepEqual(ok.errors, [], 'the same field in different BIZ sections, or outside a BIZ, is not a duplicate');
  // The E2E defect: event-storming appended a second 업무 규칙 and 예외 시나리오 to BIZ-03 instead of filling them in place.
  const appended = biz('- 업무 규칙:\n  - INV-01 규칙 — 출처: answers.json `q:1`\n- 예외 시나리오:\n  - EX-02 로그인 실패를 알린다\n');
  const failed = checkRequirementsDocument({ requirements: `# 요구사항 명세\n\n${appended}\n${other}`, stage: 'event-storming' });
  assert.deepEqual(failed.errors, [], 'a repeated field is a format note, not a refusal');
  assert.deepEqual(failed.notes.filter(({ code }) => code === 'DUPLICATE_FIELD').map(({ why }) => /^(BIZ-\d+)/.exec(why)[1]), ['BIZ-03', 'BIZ-03']);
  assert.match(failed.notes[0].why, /업무 규칙" 2 times/);
  const na = (axis) => `| BIZ-03 | ${axis} | 전체 | 해당 없음 | 로그인은 이 항목을 따로 정하지 않는 업무다 |`;
  const display = ['| BIZ-03 | 입력·출처 | 계정 정보 | 확정 | INV-03 |', '| BIZ-03 | 결과 | 전체 | 확정 | AC-01 |', na('대상 판정'), na('대상 없음'), '| BIZ-03 | 실패 | 계정 정보 | 확정 | EX-02 |', na('중복·재실행'), na('권한·공개'), na('보존·되돌림')].join('\n');
  const fixed = `## 2. 업무\n\n${biz('- 완료 조건:\n  - AC-01 세션이 생성된다\n').replace('없음 — 후속 stage가 채운다', 'INV-03 이메일은 계정당 하나다')}\n## 6. 공통\n\n### 6.5 업무 결정 점검\n\n| BIZ | 축 | 대상 | 판정 | 근거 |\n|---|---|---|---|---|\n${display}\n\n### 6.6 빈틈 검토\n\n없음 — 검토자가 실행됐고 남은 추측이 없다\n`;
  const complete = (requirements) => checkRequirementsDocument({ requirements, stage: 'requirements-fix', complete: true });
  assert.equal(complete(fixed).ok, true);
  assert.deepEqual(complete(fixed.replace('INV-03 이메일은 계정당 하나다', '없음 — 후속 stage가 채운다')).errors.map(({ code }) => code), ['BIZ_REQUIREMENT_INCOMPLETE', 'DECISION_COVERAGE_INCOMPLETE']);
  assert.equal(complete(fixed.replace('AC-01 세션이 생성된다', 'AC-01 TODO')).ok, false);
  assert.match(await read(TEMPLATE), /같은 이름의 절을 BIZ 끝에 새로 덧붙이지 않는다/);
});

const REQUEST = '게시글 삭제 기능을 추가해줘';

test('a skipped stakeholder-analysis makes later stages record the skip, then tactical-to-code follows tactical design', async (t) => {
  const flow = await consumerWorkflow(t, REQUEST);
  const { workspace, treeGit, invoke, runStage, planSetId, specPath } = flow;
  const analysis = specPath('stakeholder-analysis.md');
  const skipped = await runStage('discover', {
    files: { [analysis]: `# Stakeholder 분석\n\n- 판정: 생략\n- 근거: 기존 승인 Spec의 업무 하나 안의 변경\n` },
    artifacts: [{ path: analysis, kind: 'stakeholder_analysis' }],
    summary: '생략 판정',
  });
  assert.deepEqual(skipped.files, [analysis]);
  const head = treeGit('rev-parse', 'HEAD').trim();
  for (const stage of REQUIREMENTS_STAGES.slice(1)) {
    const result = await runStage(stage, { summary: `생략: stakeholder-analysis 판정 생략 (${analysis})`, expectCommit: false });
    assert.equal(result.finished.result.artifacts.length, 0, `${stage} wrote nothing`);
  }
  assert.equal(treeGit('rev-parse', 'HEAD').trim(), head);
  assert.equal(existsSync(join(workspace, `docs/specs/${planSetId}/requirements.md`)), false, 'a skipped analysis leaves no requirements.md');
  const premature = spawnSync(process.execPath, [join(workspace, '.harness/scripts/harness-prepare-input.mjs'), '--stage-id', 'spec-me'], { cwd: workspace, encoding: 'utf8' });
  assert.notEqual(premature.status, 0);
  assert.match(premature.stderr, /spec-me has been removed/);
  for (const stage of TACTICAL_DESIGN_STAGES) await runStage(stage, { summary: `생략: stakeholder-analysis 판정 생략 (${analysis})`, expectCommit: false });
  const next = invoke(workspace, 'harness-prepare-input.mjs', ['--verbose', '--stage-id', 'tactical-technology']);
  assert.equal(next.input.context.stage_id, 'tactical-technology');
});

// Design diagrams are rendered by the installed local renderer; the render itself needs Java, Graphviz and the cached pinned PlantUML jar.
const JAR = join(process.env.XDG_CACHE_HOME || join(process.env.HOME || '', '.cache'), 'harness-codex/plantuml/plantuml-1.2024.7.jar');
const toolsAvailable = ['java', 'dot'].every((command) => spawnSync(command, command === 'java' ? ['-version'] : ['-V'], { stdio: 'ignore' }).status === 0) && existsSync(JAR);

test('a diagram renders to SVG and a broken one fails the renderer', { skip: toolsAvailable ? false : 'Java, Graphviz or the cached PlantUML jar is unavailable' }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'diagrams-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const examples = ['@startuml\n|회원|\nstart\n:게시글을 올린다;\nstop\n@enduml', '@startuml\nrectangle "게시판" as A\nrectangle "신고" as B\nA --> B : 글이 삭제됨\n@enduml'];
  const renderer = join(sourceRoot, '.harness/tools/plantuml-render.mjs');
  const render = (file) => spawnSync(process.execPath, [renderer, '--workspace', directory, '--jar', JAR, file], { encoding: 'utf8' });
  for (const [index, source] of examples.entries()) {
    const name = index === 0 ? 'SD-01.events' : 'cross-subdomain.events';
    await writeFile(join(directory, `${name}.puml`), `${source}\n`);
    const result = render(join(directory, `${name}.puml`));
    assert.equal(result.status, 0, result.stderr);
    const svg = await readFile(join(directory, `${name}.svg`), 'utf8');
    assert.match(svg, /<svg[\s>]/);
    assert.match(svg, /harness-source-sha256: [0-9a-f]{64}/, 'the renderer stamps the source hash');
  }
  // A syntax error exits non-zero, so the stage cannot treat its picture as a successful render.
  await writeFile(join(directory, 'broken.events.puml'), '@startuml\n|회원|\nstart\n:명령\n@enduml\n');
  const broken = render(join(directory, 'broken.events.puml'));
  assert.notEqual(broken.status, 0);
  assert.match(broken.stderr, /render failed/);
});

test('the requirements stage completes only with 상태: fixed in the header and every BIZ; requirements-fix and a skipped analysis keep draft', async () => {
  const { checkRequirementsDocument } = await import('../.harness/src/workflow/requirements-document-gate.mjs');
  const doc = (header, biz) => `# 요구사항 명세\n\n- 상태: ${header}\n\n## 3. 업무\n\n### BIZ-01 로그인\n\n- 상태: ${biz}\n`;
  const notFixed = (requirements, extra = {}) => checkRequirementsDocument({ requirements, stage: 'requirements', complete: true, ...extra });
  const noted = (result) => result.notes.filter(({ code }) => code === 'REQUIREMENTS_NOT_FIXED').map(({ id }) => id);
  for (const [text, ids] of [[doc('draft', 'fixed'), ['header']], [doc('fixed', 'draft'), ['BIZ-01']], [doc('fixed', 'fixed'), []]]) {
    const result = notFixed(text);
    assert.deepEqual(result.errors.filter(({ code }) => code === 'REQUIREMENTS_NOT_FIXED'), [], 'a missing marker is not a refusal');
    assert.deepEqual(noted(result), ids);
  }
  const { markDraftFixed, markFixed } = await import('../.harness/src/workflow/requirements-document-gate.mjs');
  const marked = await mkdtemp(join(tmpdir(), 'draft-marker-')), at = join(marked, '.io/runtime/executions/r1/document-drafts/workspace/docs/specs/p');
  markDraftFixed({ root: marked, executionId: 'r1', planSetId: 'p' }); // no draft, nothing to do
  await mkdir(at, { recursive: true }); await writeFile(join(at, 'requirements.md'), doc('draft', 'draft'));
  markDraftFixed({ root: marked, executionId: 'r1', planSetId: 'p' });
  assert.equal(await readFile(join(at, 'requirements.md'), 'utf8'), doc('fixed', 'fixed'), 'domain sync reads the draft before the gate marks the document');
  await rm(marked, { recursive: true, force: true });
  assert.equal(markFixed(doc('draft', 'draft')), doc('fixed', 'fixed'));
  assert.match(markFixed('# 요구사항 명세\n\n## 3. 업무\n'), /^# 요구사항 명세\n\n- 상태: fixed\n/);
  assert.deepEqual(noted(notFixed(doc('draft', 'draft'), { stage: 'requirements-fix' })), []);
  assert.deepEqual(noted(notFixed(doc('draft', 'draft'), { complete: false })), []);
  assert.deepEqual(noted(notFixed(doc('draft', 'draft'), { analysis: '- 판정: 생략\n' })), []);
});

test('a user revision of a completed requirements execution carries no old draft root or result ref; the guide says it is not a resume', async () => {
  const input = await read('.harness/src/workflow/stage-input.mjs');
  assert.match(input, /committedRequirements = stageId === 'requirements' && userRevision && previous\?\.status === 'completed'/);
  assert.match(input, /emptyFailure \|\| staleTicketBlock \|\| committedRequirements \? null/);
  assert.match(input, /stageId === 'requirements' && !committedRequirements && previousInput/);
  const guide = await read('.harness/internal-skills/requirements/GUIDE.md');
  assert.match(guide, /사용자 수정은 재개가 아니다/);
  assert.match(guide, /[Oo]nly on resume[^\n]*previous_document_draft_root/);
});
