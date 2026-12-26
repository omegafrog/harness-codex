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
  assert.ok(map.includes(PART_STAGES.map((stage) => `\`${stage}\``).join(' → ')), 'the workflow map names the flow in order');
  const positions = PART_STAGES.map((stage) => map.indexOf(`\`${stage}\``));
  assert.ok(positions.every((position) => position >= 0) && positions.every((position, index) => index === 0 || position > positions[index - 1]), 'the workflow map names the stages in order');

  // The template owns the final shape.
  const template = await read(TEMPLATE);
  const document = fenced(template, 'markdown').find((block) => block.startsWith('# 요구사항 명세'));
  assert.ok(document, 'the template carries the document shape');
  assert.deepEqual([...document.matchAll(/^## (.+)$/gm)].map((match) => match[1]), ['1. 서브도메인 후보', '2. 업무', '3. 용어', '4. 서브도메인 간 이벤트', '5. hotspot', '6. 공통']);
  assert.match(document, /^- 상태: draft \| fixed$/m);
  assert.match(document, /^\| SD \| 이름 \| 업무 범위 \| 포함 업무 \| 핵심 용어 후보 \| 분리 이유\(가설\) \| 분류 \| 근거 \| 상태 \|$/m);
  assert.match(document, /^### 1\.1 바운디드 컨텍스트$/m);
  assert.match(document, /^\| BC \| 포함 SD·BIZ \| 책임 \| 소유 규칙·데이터 \| 근거 \| 비교한 대안 \|$/m);
  assert.match(document, /\| core \|[^\n]*\| confirmed \|/, 'a confirmed subdomain carries its class');
  assert.match(document, /\| 회원 \(커뮤니티\) \|/, 'a term that differs by context has one row per context with the context in the term cell');
  assert.match(document, /^\| 용어 \| 뜻 \| 쓰지 않을 말 \|$/m, 'the term table has exactly three columns');
  const biz = document.slice(document.indexOf('### BIZ-01'), document.indexOf('## 3. 용어'));
  for (const field of ['상태', '업무 목적', '업무 주체', '참여한 stakeholder', '정상 시나리오', '업무 규칙', '예외 시나리오', '완료 조건', '이벤트 흐름', '출처·변경 이력']) assert.match(biz, new RegExp(`^- ${field}:`, 'm'), field);
  assert.match(biz, /INV-01/); assert.match(biz, /EX-01/); assert.match(biz, /AC-01/);
  assert.match(biz, /\| 순서 \| 행위자 \| 명령 \| 이벤트 ID \| 도메인 이벤트 \| 정책 ID \| 정책 \| 전이 ID \| 상태 전이 \| 공통 ID \| 외부 시스템 \| 근거 \|/);
  for (const source of ['요청 원문', 'CAND-01 채택', 'answers.json', '요청 해석(에이전트 제안)']) assert.ok(template.includes(source), `source: ${source}`);
  for (const heading of ['6.1 범위·비목표', '6.2 우선순위·트레이드오프', '6.3 업무 상태·전이', '6.4 E2E 시나리오']) assert.ok(document.includes(heading), heading);
  assert.match(document, /\(answers\.json\)/, 'a user-decided term row ends with (answers.json)');
  assert.match(document, /\]\(diagrams\/events\/<name>\.puml\)/, 'the template links the .puml source');
  assert.doesNotMatch(document, /\]\(diagrams\/events\/<name>\.svg\)/, 'the template no longer links a rendered .svg');

  // The persona record keeps only the persona record; the requirements it settles live in requirements.md.
  const analysis = await read('.harness/internal-skills/stakeholder-analysis/references/output-template.md');
  assert.doesNotMatch(analysis, /요구사항 초안\n|## 7\./);
  assert.match(analysis, /## 4\. 후보 요구사항/);
  assert.match(analysis, /## 5\. 충돌/);
  assert.match(analysis, /요청 범위 밖 관찰/);
  assert.match((await read('.harness/internal-skills/stakeholder-analysis/GUIDE.md')) + await read('.harness/internal-skills/stakeholder-analysis/references/ask-and-record.md'), /create `requirements\.md`/);

  // Each stage guide links the template, keeps its own boundary and returns through the common contract.
  for (const stage of PART_STAGES.slice(1)) {
    const guide = await read(`.harness/internal-skills/${stage}/GUIDE.md`);
    assert.match(guide, /^---\nmodel_tier: (implementation|high_performance|low_performance)\n---/, stage);
    assert.match(guide, /requirements-fix\/references\/template\.md|\(references\/template\.md\)/, `${stage} links the template`);
    assert.match(guide, /`판정: 생략`/, `${stage} records a skip`);
    assert.match(guide, /context\.workspace\.preflight/, `${stage} uses the runner's workspace check`);
    assert.match(guide, /context\.workspace\.documents/, `${stage} uses the paths the runner gives`);
    assert.doesNotMatch(guide, /harness-spec-path|harness-workspace-preflight/, `${stage} does not look them up again`);
    assert.match(guide, /The runner commits `docs\/specs\/<plan-set-id>\/`/, `${stage} says what the runner commits`);
  }
  assert.match(await read('.harness/internal-skills/ubiquitous-language/GUIDE.md'), /`docs\/specs\/<plan-set-id>\/` and `CONTEXT\.md`/);
  assert.match(await read('.harness/internal-skills/ubiquitous-language/GUIDE.md'), /provisional BIZ scope/);
  const classification = await read('.harness/internal-skills/subdomain-classification/GUIDE.md');
  assert.match(classification, /`core`[\s\S]*`generic`[\s\S]*`supporting`/);
  assert.match(classification, /\[서브도메인 경계\]/);
  assert.match(classification, /A render failure blocks completion/);
  const context = await read('.harness/internal-skills/bounded-context/GUIDE.md');
  assert.match(context, /\[ddd-design\]\(\.\.\/ddd-design\/GUIDE\.md\)/, 'the boundary rule is linked, not copied');
  assert.match(context, /\[model-continuity\]\(\.\.\/ddd-design\/references\/model-continuity\.md\)/);
  assert.match(context, /`accepted-target`/);
  assert.match(context, /`CONTEXT-MAP\.md` and `CONTEXT\.md` when this stage completes/);
  assert.match(context, /Assign provisional BIZ-scoped glossary entries/);
  assert.match(context, /material meaning conflict/);
  const dispatch = await read('.codex/skills/orchestrator/references/dispatch.md');
  assert.match(dispatch, /`prompt`를 바꾸지 않고 서브에이전트 하나를 띄운다/);
  const languageGuide = await read('.harness/internal-skills/ubiquitous-language/GUIDE.md');
  assert.match(languageGuide, /after `subdomain-candidates` and before `event-storming`/);
  assert.match(languageGuide, /Do not rewrite every sentence/);
  assert.match(languageGuide, /not bounded contexts/);
  assert.match(await read('.harness/internal-skills/event-storming/GUIDE.md'), /Use settled terms in events and diagrams/);
  assert.match(await read('.harness/internal-skills/event-storming/GUIDE.md'), /settled `## 3` term table/);
  assert.match(context, /upstream, downstream, each context's responsibility, the communication contract[^`]*and the `판단 소유자`/);
  assert.match(context, /write `미정` with the reason when the evidence does not say/);
  assert.match(context, /has no `판단 소유자` column gets the column added/);
  // The map template every new project gets carries the decision owner next to the contract, and the guide's wording matches it.
  assert.match(await read('.codex/skills/setup/assets/CONTEXT-MAP.md'), /^\| Upstream \| Downstream \| Upstream 책임 \| Downstream 책임 \| 통신 계약 \| 판단 소유자 \| 상태·근거 \|\n\|---\|---\|---\|---\|---\|---\|---\|$/m);
  assert.match(context, /mark unspecified details as undecided/);
  assert.match(context, /pattern only when supported by evidence/);
  // The user sees which stakeholder each candidate question came from, by role and participant ID.
  const analysisGuide = (await read('.harness/internal-skills/stakeholder-analysis/GUIDE.md')) + await read('.harness/internal-skills/stakeholder-analysis/references/ask-and-record.md');
  assert.match(analysisGuide, /Start each question title with the stakeholders it came from, each by the role and ID of the participant table/);
  assert.match(analysisGuide, /`\[제안: 도메인 전문가\(LENS-DOMAIN\), 결제 담당자\(SH-01\)\]`/);
  const events = await read('.harness/internal-skills/event-storming/GUIDE.md');
  assert.match(events, /`mode: events`/);
  assert.match(events, /`stakeholder_persona`/);
  assert.match(events, /A render failure blocks completion/);
  assert.match(await read('.harness/internal-skills/stakeholder-persona/GUIDE.md'), /^## Events mode$/m);
  // requirements-fix completes the requirements before the boundaries; bounded-context, the last stage, fixes the document.
  const fix = await read('.harness/internal-skills/requirements-fix/GUIDE.md');
  assert.match(fix, /after `subdomain-classification` and before `bounded-context`/);
  assert.match(fix, /The document stays `draft`/);
  assert.match(context, /^Last step of the requirements flow, after `requirements-fix`/m);
  assert.match(context, /set its `상태` to `fixed` automatically/);
  assert.match(context, /`result\.owner_stage: requirements-fix`/);
  const coverage = await read('.harness/internal-skills/requirements-fix/references/coverage.md');
  assert.match(coverage, /확정 조건/);
  assert.doesNotMatch(`${fix}\n${coverage}`, /product-spec\/GUIDE\.md|grill-with-docs|how-to-grill/);

  // The Product guide and the DDD guide treat requirements.md as a fixed input.
  assert.match(await read('.harness/internal-skills/product-spec/GUIDE.md'), /`상태: fixed`[\s\S]*requirements\.md BIZ-xx/);
  assert.match(await read('.harness/internal-skills/ddd-design/GUIDE.md'), /requirements\.md` when present/);
  assert.match(await read('.harness/internal-skills/ddd-design/GUIDE.md'), /do not compare the boundaries again/);
});

// Attempt 008: a feedback recovery of event-storming spawned a persona and interrupted it 2.6 seconds later. The tables from
// the first run already held the persona output, so the guides must say when a resumed run spawns none.
test('a feedback or recovery run reuses the recorded persona output and the guides name the markers the runner writes for it', async () => {
  const input = await read('.harness/src/workflow/stage-input.mjs');
  assert.ok(input.includes('previous_result_ref') && input.includes("kind: 'previous_execution_result'"), 'the runner writes both resume markers');
  const analysis = await read('.harness/internal-skills/stakeholder-analysis/GUIDE.md');
  const events = await read('.harness/internal-skills/event-storming/GUIDE.md');
  for (const guide of [analysis, events]) {
    assert.match(guide, /`context\.previous_result_ref`/);
    assert.match(guide, /`kind: previous_execution_result`/);
  }
  assert.match(analysis, /A `--feedback`, recovery or takeover run \(the input has[^)]*\) whose `stakeholder-analysis\.md` holds a candidate table normally spawns no persona: reuse those rows and prior result refs\./);
  assert.match(analysis, /Spawn only a selected persona with no recorded candidates, one whose candidate output is stale under the exception above, or round 2 for a `CONF` the new input opens\./);
  assert.match(events, /`--feedback`·복구·인계로 재개한 실행\(입력에[^)]*\)은 `requirements\.md`의 BIZ마다 `이벤트 흐름` 표나 `이벤트 없음 — 이유`가 있고 `## 5` hotspot 목록이 있으면 그 표가 persona 결과다\./);
  assert.match(events, /4·5단계를 건너뛰고 기록된 표와 이전 결과의 refs를 재사용하며 persona를 시작하지 않는다\./);
  assert.match(events, /표가 없는 BIZ가 남았을 때만 그 BIZ의 skeleton만 보내 4단계를 실행한다\./);
  assert.match(events, /Rerunning the persona after the user answered or on a feedback\/recovery run that finds the event tables recorded/);
  // Only these two guides start personas; the other requirements stages say that none runs.
  for (const stage of ['subdomain-candidates', 'ubiquitous-language', 'subdomain-classification', 'bounded-context']) assert.match(await read(`.harness/internal-skills/${stage}/GUIDE.md`), /No persona runs/, stage);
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

  // The guides carry the same rules: subdomain-candidates never asks about a requested feature and rewinds instead.
  const candidates = await read('.harness/internal-skills/subdomain-candidates/GUIDE.md');
  assert.match(candidates, /다른 활동의 규칙·예외·정책·상태 전이에 묻힌 동작도 확인한다/);
  assert.match(candidates, /`result\.owner_stage: stakeholder-analysis`/);
  const analysisGuide = (await read('.harness/internal-skills/stakeholder-analysis/GUIDE.md')) + await read('.harness/internal-skills/stakeholder-analysis/references/ask-and-record.md');
  assert.match(analysisGuide, /This is the only reason a candidate leaves the candidate table/);
  assert.match(analysisGuide, /`\[제안: 요청자\(REQUESTER\) · 요청 기능: <기능>\]`/);
  assert.match(analysisGuide, /split it into distinct, observable capabilities or user outcomes/);
  assert.match(analysisGuide, /do not use the umbrella goal as the only feature/);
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
  assert.match(await read(TEMPLATE), /같은 이름의 필드를 BIZ 끝에 새로 덧붙이지 않는다/);
});

test('installed consumers get the requirements stages and diagram tooling, Git ignores them and keeps the plan set documents visible', async (t) => {
  const root = await mkdtemp(resolve(tmpdir(), 'harness-requirements-consumer-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const git = gitIn(root);
  execFileSync('git', ['init', '-q', root]);
  await writeFile(join(root, 'app.txt'), 'original application\n');
  await writeFile(join(root, 'CONTEXT.md'), '# 프로젝트 컨텍스트\n');
  await writeFile(join(root, 'CONTEXT-MAP.md'), '# 소비자 소유 관계\n');
  git('add', 'app.txt', 'CONTEXT.md', 'CONTEXT-MAP.md');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-qm', 'fixture');
  await writeFile(join(root, 'app.txt'), 'ongoing application change\n');
  await protectLocalInstallArtifacts(root, sourceRoot);
  await updateProject({ sourceRoot, targetRoot: root, initialize: true });
  await writeFile(join(root, '.harness/harness.yaml'), SETUP);

  const managed = [
    ...REQUIREMENTS_STAGES.slice(1).map((name) => `.harness/internal-skills/${name}/GUIDE.md`),
    '.harness/src/workflow/output-schema.mjs',
    '.harness/src/workflow/questions.mjs',
    '.harness/src/workflow/stage-input.mjs',
    '.harness/scripts/harness-result.mjs',
    '.harness/src/workflow/requirements-restart.mjs',
    '.harness/src/workflow/worktree-stages.mjs',
    '.harness/src/workflow/stage-commit.mjs',
    '.harness/src/workflow/stakeholder-analysis-gate.mjs',
    '.harness/src/workflow/requirements-document-gate.mjs',
    '.harness/internal-skills/stakeholder-analysis/GUIDE.md',
    '.harness/internal-skills/stakeholder-analysis/references/output-template.md',
    '.harness/internal-skills/stakeholder-analysis/references/ask-and-record.md',
    '.harness/scripts/harness-fresh-agent.mjs',
    '.harness/scripts/harness-setup.mjs',
    TEMPLATE,
    '.harness/internal-skills/requirements-fix/references/coverage.md',
    '.harness/internal-skills/event-storming/references/diagrams.md',
    '.harness/internal-skills/stakeholder-persona/GUIDE.md',
    '.harness/internal-skills/requirements-gap-review/GUIDE.md',
    '.codex/agents/requirements_gap_reviewer.toml',
    '.harness/tools/plantuml-bootstrap.mjs',
    '.harness/tools/plantuml-render.mjs',
  ];
  const lock = JSON.parse(await readFile(join(root, '.harness/harness-lock.json'), 'utf8'));
  for (const path of managed) {
    assert.ok(existsSync(join(root, path)), `installed: ${path}`);
    assert.ok(lock.files[path], `lock inventory: ${path}`);
    assert.match(git('check-ignore', '-v', path), /info\/exclude/, `ignored: ${path}`);
    assert.equal(await readFile(join(root, path), 'utf8'), await read(path), `same content: ${path}`);
  }
  // The stage coordination references travel with the orchestrator skill (path rewritten for the provider copy).
  for (const name of ['coordination', 'dispatch', 'input', 'workflow-map']) {
    const path = `.codex/skills/orchestrator/references/${name}.md`;
    assert.ok(lock.files[path], `lock inventory: ${path}`);
    assert.equal(lock.files[path].source_path, `.codex/skills/orchestrator/references/${name}.md`);
    assert.match(git('check-ignore', '-v', path), /info\/exclude/, `ignored: ${path}`);
  }
  const setupMap = '.codex/skills/setup/assets/CONTEXT-MAP.md';
  assert.ok(lock.files[setupMap]);
  assert.equal(await readFile(join(root, setupMap), 'utf8'), await read('.codex/skills/setup/assets/CONTEXT-MAP.md'));
  assert.match(git('check-ignore', '-v', setupMap), /info\/exclude/);
  const hook = join(root, '.harness/scripts/harness-fresh-agent.mjs');
  const hookEvent = (fork_turns) => JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'collaborationspawn_agent', tool_input: { agent_type: 'workflow_stage', fork_turns } });
  const denied = spawnSync(process.execPath, [hook], { input: hookEvent('all'), encoding: 'utf8' });
  assert.equal(JSON.parse(denied.stdout).hookSpecificOutput.permissionDecision, 'deny');
  assert.equal(spawnSync(process.execPath, [hook], { input: hookEvent('none'), encoding: 'utf8' }).stdout, '');

  // The tiers resolve from the installed documents, and the installed commit wiring is the source wiring.
  const binding = (skill) => JSON.parse(execFileSync(process.execPath, [join(root, '.harness/scripts/harness-stage-runtime.mjs'), 'binding', '--root', root, '--skill', skill], { cwd: root, encoding: 'utf8' }));
  // `binding --skill` without --workflow resolves the skill default, which matches the workflow tier (ADR-016 D15).
  for (const [stage, tier] of Object.entries(STAGE_TIERS)) { assert.deepEqual(binding(stage), { skill: stage, provider: 'codex', model_tier: tier, model: MODELS[tier], reasoning_effort: tier === 'high_performance' ? 'high' : tier === 'low_performance' ? 'minimal' : tier === 'execution' ? 'low' : 'medium' }, stage); }
  const installedStages = await import(pathToFileURL(join(root, '.harness/src/workflow/worktree-stages.mjs')));
  assert.deepEqual([...installedStages.REQUIREMENTS_STAGES], REQUIREMENTS_STAGES);
  const { commitWorkflowDocuments } = await import(pathToFileURL(join(root, '.harness/src/workflow/stage-commit.mjs')));
  assert.equal(typeof commitWorkflowDocuments, 'function');

  // Plan set documents, the glossary and the project's own cards are project-owned and stay visible next to application changes.
  await mkdir(join(root, 'docs/specs/community/diagrams/events'), { recursive: true });
  await mkdir(join(root, 'docs/domain/stakeholders'), { recursive: true });
  await writeFile(join(root, 'docs/specs/community/requirements.md'), '# 요구사항 명세\n');
  await writeFile(join(root, 'docs/specs/community/diagrams/events/SD-01.events.puml'), '@startuml\n@enduml\n');
  await writeFile(join(root, 'docs/domain/stakeholders/SH-01.md'), '---\nid: SH-01\n---\n');
  await writeFile(join(root, 'CONTEXT.md'), '# 프로젝트 컨텍스트\n\n- 게시글\n');
  const status = git('status', '--short', '--untracked-files=all');
  assert.match(status, /\?\? docs\/specs\/community\/requirements\.md/);
  assert.match(status, /\?\? docs\/specs\/community\/diagrams\/events\/SD-01\.events\.puml/);
  assert.match(status, /\?\? docs\/domain\/stakeholders\/SH-01\.md/);
  assert.match(status, /^ M app\.txt$/m, 'application changes stay visible and untouched');
  assert.match(status, /^ M CONTEXT\.md$/m, 'the glossary is project-owned');
  assert.doesNotMatch(status, /\.codex\/|\.harness\/|\.claude\/|\.agents\/|\.io\//, 'Harness-managed files stay out of commits');
  for (const path of ['docs/specs/community/requirements.md', 'docs/specs/community/diagrams/events/SD-01.events.svg', 'CONTEXT.md']) assert.throws(() => git('check-ignore', '-q', path), `not ignored: ${path}`);

  // Doctor accepts the installation, reports a missing managed asset, and update restores it without touching project documents.
  let doctor = await runDoctor({ root, sourceRoot });
  assert.equal(doctor.diagnostics.some((item) => item.code === 'execution_asset_missing'), false);
  const template = join(root, TEMPLATE);
  const renderer = join(root, '.harness/tools/plantuml-render.mjs');
  const coverage = join(root, '.harness/internal-skills/requirements-fix/references/coverage.md');
  const schemaModule = join(root, '.harness/src/workflow/output-schema.mjs');
  const contextGuide = join(root, '.harness/internal-skills/bounded-context/GUIDE.md');
  const restartModule = join(root, '.harness/src/workflow/requirements-restart.mjs');
  const inputGuide = join(root, '.codex/skills/orchestrator/references/input.md');
  const dispatchGuide = join(root, '.codex/skills/orchestrator/references/dispatch.md');
  const freshHook = join(root, '.harness/scripts/harness-fresh-agent.mjs');
  await unlink(template);
  await unlink(renderer);
  await unlink(schemaModule);
  await writeFile(coverage, 'locally edited coverage\n');
  await writeFile(contextGuide, 'outdated guide\n');
  await unlink(restartModule);
  await unlink(dispatchGuide);
  await unlink(inputGuide);
  await unlink(freshHook);
  const gapGuide = join(root, '.harness/internal-skills/requirements-gap-review/GUIDE.md');
  const gapProfile = join(root, '.codex/agents/requirements_gap_reviewer.toml');
  await unlink(gapGuide);
  await unlink(gapProfile);
  doctor = await runDoctor({ root, sourceRoot });
  for (const path of [template, renderer, restartModule, dispatchGuide, inputGuide, freshHook, schemaModule, gapGuide, gapProfile]) assert.ok(doctor.diagnostics.some((item) => item.code === 'execution_asset_missing' && item.path === path), `missing: ${path}`);
  await updateProject({ sourceRoot, targetRoot: root });
  for (const path of [TEMPLATE, '.harness/tools/plantuml-render.mjs', '.harness/internal-skills/requirements-fix/references/coverage.md', '.harness/internal-skills/bounded-context/GUIDE.md', '.harness/scripts/harness-fresh-agent.mjs', '.harness/src/workflow/requirements-restart.mjs', '.harness/src/workflow/output-schema.mjs']) assert.equal(await readFile(join(root, path), 'utf8'), await read(path), `restored: ${path}`);
  assert.ok(existsSync(gapGuide) && existsSync(gapProfile), 'update restores the gap reviewer GUIDE and profile without a harness.yaml edit');
  assert.match(await readFile(dispatchGuide, 'utf8'), /harness\.mjs next/, 'update restores the orchestrator dispatch reference');
  assert.match(await readFile(inputGuide, 'utf8'), /harness\.mjs reply --text/, 'update restores the orchestrator answer protocol');
  assert.match(await readFile(inputGuide, 'utf8'), /일반 질문의 `reply`는 대화 기록 수집 여부를 확인하지 않는다/);
  assert.doesNotMatch(await readFile(inputGuide, 'utf8'), /사용자 메시지가 하나도 없으면 기록되지 않는다/);
  for (const path of managed) assert.match(git('check-ignore', '-v', path), /info\/exclude/, `still ignored after update: ${path}`);
  assert.equal((await runDoctor({ root, sourceRoot })).diagnostics.some((item) => item.code === 'execution_asset_missing'), false);
  assert.equal(await readFile(join(root, 'docs/specs/community/requirements.md'), 'utf8'), '# 요구사항 명세\n');
  assert.equal(await readFile(join(root, 'app.txt'), 'utf8'), 'ongoing application change\n');
  assert.equal(await readFile(join(root, 'CONTEXT-MAP.md'), 'utf8'), '# 소비자 소유 관계\n');
  const updatedStatus = git('status', '--short', '--untracked-files=all');
  assert.match(updatedStatus, /\?\? docs\/specs\/community\/requirements\.md/);
  assert.match(updatedStatus, /^ M app\.txt$/m);
  assert.doesNotMatch(updatedStatus, /\.codex\/|\.harness\/|\.claude\/|\.agents\/|\.io\//);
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

// The event diagrams are rendered by the installed local renderer. The examples in the reference are rendered here, so a
// broken example or renderer fails the suite; the render itself needs Java, Graphviz and the cached pinned PlantUML jar.
const JAR = join(process.env.XDG_CACHE_HOME || join(process.env.HOME || '', '.cache'), 'harness-codex/plantuml/plantuml-1.2024.7.jar');
const toolsAvailable = ['java', 'dot'].every((command) => spawnSync(command, command === 'java' ? ['-version'] : ['-V'], { stdio: 'ignore' }).status === 0) && existsSync(JAR);

test('the event diagram examples render to SVG and a broken diagram fails the renderer', { skip: toolsAvailable ? false : 'Java, Graphviz or the cached PlantUML jar is unavailable' }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'event-diagrams-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const reference = await read('.harness/internal-skills/event-storming/references/diagrams.md');
  const examples = fenced(reference, 'plantuml');
  assert.equal(examples.length, 2, 'one per-subdomain and one cross-subdomain example');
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
  const { markFixed } = await import('../.harness/src/workflow/requirements-document-gate.mjs');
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
  assert.match(guide, /Only on resume[^\n]*previous_document_draft_root/);
});
