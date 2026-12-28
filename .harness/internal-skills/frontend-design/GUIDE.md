---
model_tier: high_performance
---
# frontend-design

프런트엔드 화면을 새로 만들거나 기존 UI/UX를 크게 개선할 때 사용하는 독립 workflow다.

새 UI와 UI/UX 재설계의 단일 시작점이다. `frontend-implement`와 `frontend-visual-review`는 이 흐름의 내부 단계이며, 독립적으로 시작하지 않는다.

이 skill은 `implement`, `implement-wrapper`, `code-review`, `e2e-test`의 하위 단계가 아니다. 해당 workflow를 호출하거나 tracker 상태를 변경하지 않는다. 프런트엔드 작업은 이 skill의 자체 design → implementation → visual review → correction loop로 완료한다.

`context.stage_id`가 `frontend-design-brief`이면 이 독립 workflow의 design 단계만 수행한다. 시각 방향이 정해지지 않았으면 Phase 2.5의 스타일 선택 질문을 `action_required/USER_DECISION_REQUIRED`로 반환하고 멈춘다. 방향이 정해졌으면 Phase 1–3과 필요한 Phase 3.5를 마친 뒤 `result.artifact_contents`에 `{name: "frontend-design.md", kind: "frontend_design_brief", content: "<디자인 결정·근거와 Phase 3의 필수 목차>"}` 하나를 넣는다. 작성 에이전트가 한국어 brief를 완성하면 실행기가 session artifact를 저장하고 경로를 기록한다. 이 단계에서는 Phase 4 이후를 수행하지 않는다. 전체 workflow의 구현과 visual review는 ticket 발행 뒤 별도 stage로 이어진다.

## UI 적용 여부와 `ui.md` (`frontend-design-brief`)

이 stage는 UI 설계 전체(적용 여부, 화면·흐름, `ui.md`, 디자인 브리프)를 소유하며 `interface` 앞에서 실행된다. 배정된 BIZ/AC/AS 관련 요구·설계 절만 읽는다.

- 적용 여부: 원 요청, 완료된 tactical design, `requirements.md`, 기존 UI/routes로 판단한다. 사용자가 UI를 제외·보류했거나 확정 use case와 현재 구조가 UI를 필요로 하지 않으면 `summary`에 근거를 적고 artifact와 `ui.md` 없이 `completed/OK`로 끝낸다. 단순 미언급은 근거가 아니다. 판단할 수 없으면 [질문 형식](../grilling/GUIDE.md#ask-questions-the-user-can-answer)으로 `action_required/USER_DECISION_REQUIRED`를 반환한다.
- 범위 추가 금지: 모든 화면은 BIZ/INV/EX/AC와 `AS-xx`에 추적되어야 한다. 범위 질문도 하지 않는다. 요구를 덮을 use case가 없으면 `owner_stage: tactical-design`의 `blocked/DEPENDENCY_INCOMPLETE`를 반환한다.
- `docs/implementation/<plan-set-id>/ui.md`에 [템플릿](references/ui-template.md)의 `| 화면 | AS | 필요 응답 필드 | 근거 |` 표를 쓴다. 기기 지정이 없으면 데스크톱 웹만 대상으로 한다. 기존 `ui-handoff.md`는 수정하지 않는다.
- 정해진 스타일과 기존 `DESIGN.md`는 유지한다. 정해진 스타일이 없을 때만 스타일을 묻는다.
- Update mode: feedback에 `Update mode`가 있으면 바뀐 ID의 화면만 고친다. 바뀐 내용은 그 화면의 절 안에서 고치고 더는 맞지 않는 문장은 지운다. 갱신을 설명하는 절을 새로 만들지 않는다. 스타일과 영향 없는 절은 그대로 두고 스타일 질문을 하지 않는다. 고친 브리프 전체를 다시 제출한다.
- 바뀐 항목 목록: feedback이 `design-changes.json`을 주면 먼저 읽는다. 항목마다 그 문장 때문에 사용자가 화면에서 보거나 하는 것을 브리프에 쓰고, 그 브리프 문장을 `brief_quote`에 그대로 옮긴다. 화면에 영향이 없으면 `reason`에 이유를 쓴다. 이전 브리프에 이미 있던 문장으로 답할 때는 그 문장이 바뀐 내용을 어떻게 담는지도 `reason`에 쓴다. `ui.md`의 응답 필드 이름만 옮기지 말고 화면에 보이는 모습으로 쓴다. `AS-xx` 항목은 적힌 줄을 `tactical-design.md`에서 읽고, 화면에 영향이 있으면 `ui.md` 행도 함께 고친다. 문장이 말하는 값·조건·상태를 빠뜨리지 않는다. 목록과 답은 브리프에 옮기지 않는다. 제출할 때 실행기가 모든 항목을 확인한다.
- 처음부터 다시 쓰기: feedback이 새 브리프를 처음부터 쓰라고 하면 Update mode가 아니다. 이전 브리프에서는 사용자가 고른 스타일과 그 근거만 가져오고 다른 문장은 옮기지 않는다. 요구사항, 전술 설계, `ui.md`, 기존 화면 코드만 근거로 삼아 화면별 절을 새로 쓴다.

## Scope

다음 작업에 사용한다.

- 새 page, view, app shell, dashboard, editor, form flow 구현
- 기존 화면의 layout, visual hierarchy, interaction, responsive UX 재설계
- 디자인 시스템을 따르는 component/page 구현
- Figma 또는 외부 reference를 코드로 옮기는 작업
- "기능은 동작하지만 UI/UX가 좋지 않다"는 문제 개선

단순 copy 변경, 눈에 보이지 않는 frontend infrastructure, backend-only 변경에는 사용하지 않는다.

## Workspace contract

1. caller가 전달한 절대 `workspace_root`를 사용한다.
2. 모든 repository 명령은 해당 경로를 cwd로 사용한다.
3. 시작 전에 `node .harness/scripts/harness-workspace-preflight.mjs --workspace-root <workspace_root> --json`을 실행하고, 실패하면 작업하지 않고 결과를 보고한다.
4. 현재 branch, HEAD, porcelain status를 기록한다.
5. user-owned dirty changes를 덮어쓰지 않는다. 관련 파일에 충돌 가능성이 있으면 해당 파일은 blocker로 보고한다.
6. 이 workflow는 새 worktree, tracker ticket, PR을 자동 생성하지 않는다.

## Inputs

우선순위대로 사용한다.

1. 사용자의 현재 요청과 명시된 화면/flow
2. 사용자 제공 Figma frame, screenshot, design reference
3. 사용자가 Figwright/Figma-first를 요구했는지와 target Figma file 정보
4. ticket-scoped Product Spec이 명시되어 있으면 해당 요구사항
5. 프로젝트의 DESIGN.md(기본 `docs/design/DESIGN.md`)와 PRODUCT.md
6. 기존 frontend source, design tokens, shared components, Storybook
7. 외부 reference discovery를 할 수 있는 web/browser/design 도구

현재 구현은 target behavior의 근거가 아니라 current-state evidence다.

## Phase 0 — Impeccable context

[Impeccable 사용 규칙](impeccable.md)을 읽고 `context`를 실행한다. 읽는 playbook 경로는 모두 `vendor/impeccable/reference/` 아래다.

1. 제품 사실(PRODUCT.md)이 없으면 `init.md`를 따라 만든다. 승인된 requirements.md, CONTEXT.md, stakeholder card, code에서 추론하고 추론할 수 없는 것만 `action_required`로 묻는다.
2. 시각 시스템은 있는데 DESIGN.md가 없으면 `document.md`의 scan 절차로 기록한다.
3. 기존 시각 세계 안의 작업은 `shape.md`, 새롭거나 교체하는 시각 세계(사용자 요청 시에만)는 `new-work.md`를 따른다. 화면에서 mode를 고르고 해당 `mode-persuade.md`/`mode-operate.md`/`mode-read.md`를 읽는다(experience는 `new-work.md`의 안내를 따른다).

4. `frontend-design-brief`에서는 신규·갱신 모두, 브리프를 쓰기 전에 `vendor/impeccable/SKILL.md`, 위에서 고른 작업 playbook(`shape.md` 또는 `new-work.md`)과 mode playbook을 읽는다. 화면 결정에 실제로 적용한 규칙을 실행 폴더의 `impeccable-use.json`(`.io/runtime/executions/<execution_id>/impeccable-use.json`)에 적는다. 작업 playbook과 mode playbook에서 각각 하나 이상 적는다. 배치는 `layout.md`, 상태는 `harden.md`도 읽고 정한다.

   ```json
   {"decisions":[{"screen":"ui.md의 화면 이름","aspect":"layout","playbook":"mode-operate.md","rule_quote":"playbook 원문 그대로","brief_quote":"그 규칙으로 정한 브리프 문장 그대로","reason":"이 화면의 작업·자료 때문에 그렇게 정한 이유"}]}
   ```

   새로 쓰는 화면 절마다 아래 세 가지를 먼저 정하고, 그 결정으로 절을 쓴다. 다 쓴 브리프에 규칙을 나중에 끼워 맞추지 않는다.

   - `layout`: 사용자가 읽고 일하는 순서, 함께 묶을 것과 떼어 놓을 것, 목록이면 열의 순서와 기본 정렬, 좁은 창에서 바뀌는 구조
   - `emphasis`: 이 화면에서 가장 먼저 보일 값이나 조작 하나, 뒤로 물리거나 접어 둘 것
   - `states`: 이 화면에서 실제로 생기는 상태마다 무엇이 어느 자리에서 어떻게 바뀌고 무엇이 남는지

   `brief_quote`는 그 화면의 절 안에 있는 문장이어야 한다. `ui.md`가 요구하는 값을 옮긴 문장은 결정이 아니므로 `design-changes.json`의 답으로 쓴 문장과 따로 쓴다. 여러 화면에 똑같은 문장이나 이유를 쓰지 않는다. 똑같이 적용할 규칙은 공통 절에 둔다. 요구에 없는 기능을 만들지 않는다. 갱신에서는 고친 화면 절마다 하나 이상 적는다. 화면별 절이 없는 이전 형식의 브리프에는 `screen`과 `aspect`를 쓰지 않는다.

   반려된 `rule_quote`를 고칠 때는 인용문만 바꾸지 말고 그 규칙이 정말 그 결정으로 이어지는지 다시 보고, 아니면 브리프 문장을 고친다. 이전 브리프에 이미 있던 문장이면 규칙을 적용해도 그대로 두는 이유를 `reason`에 쓴다. 제출할 때 실행기가 `context` 실행 기록과 두 인용문이 실제로 있는지 확인한다. 이 기록은 브리프에 옮기지 않는다.

결정은 별도 shape 문서가 아니라 아래 Phase 3 brief에 담는다. 이 단계에서 PRODUCT.md나 DESIGN.md를 만들었으면 `completed` 결과의 `commit_request`에 그 파일만 담는다.

## Phase 1 — Current UI inventory

디자인 결정을 내리기 전에 현재 frontend를 조사한다. 기기 범위를 명시하지 않았다면 데스크톱 웹 화면을 기본으로 한다. 모바일·태블릿과 네이티브 앱은 요청 또는 확정 요구사항에 있을 때만 포함한다.

- framework와 styling approach
- token/theme source
- shared primitives와 reusable components
- existing layout/navigation conventions
- Storybook/component docs 존재 여부
- current responsive strategy
- configured lint/typecheck/test commands
- design-system linter 존재 여부
- Figwright MCP/plugin 연결 여부와 target Figma file
- 기타 Figma/design source 연결 여부

기존 component와 token을 재사용할 수 있는데 새 primitive를 만들지 않는다.

## Phase 2 — Reference-first design

시각 방향을 모델의 일반적인 취향에서 바로 생성하지 않는다.

가능하면 관련 interaction/problem을 해결한 실제 제품 reference 3~5개를 조사한다. 단순히 "예쁜 사이트"가 아니라 이번 화면과 동일하거나 가까운 작업을 해결하는 사례를 고른다.

각 reference에서 다음만 추출한다.

- information architecture / layout
- hierarchy와 density
- navigation pattern
- component treatment
- typography rhythm
- interaction / state behavior
- responsive behavior
- source URL와 이번 화면에 적용할 구체 원칙, 기존 design system에 맞춘 변형

사용자와 합의한 화면·사용자 흐름 및 이미 합의된 시각 방향을 따른다. 핵심 화면·흐름이 미정이면 브리프를 작성하기 전에 사용자 결정을 요청한다. reference는 Phase 2.5의 스타일 후보 근거로 쓴다. 디자이너가 시각 방향을 혼자 고르지 않는다. 서로 다른 제품의 표면 스타일을 무작위로 섞지 않는다.

외부 reference 검색 도구가 없으면 reference를 꾸며내지 않는다. 사용자 제공 reference와 기존 제품 UI를 사용하고, external reference evidence가 없다는 점을 design brief에 명시한다.

## Phase 2.5 — 시각 스타일 선택 질문

이번 요청에서 특정 스타일을 이미 지정했으면 그 결정을 사용한다. 그렇지 않으면 DESIGN.md, 기존 UI, 토큰과 공유 컴포넌트에서 제품에 실제로 존재하는 시각 스타일을 조사해 이름, 적용 화면(예: 관리자), 팔레트와 주요 특징을 사용자에게 보여 주고 선택하게 한다. 기존 스타일 선택은 일반 선택 질문으로 하며, 선택한 스타일을 같은 제품 영역의 이후 기능에도 재사용한다. 기능마다 새 스타일을 만들거나 임의로 기존 스타일을 고르지 않는다. 기존 스타일이 없거나 사용자가 새 스타일을 원할 때만 아래 새 스타일 후보 절차를 실행한다.

1. Phase 2 reference에 근거해 서로 뚜렷이 다른 스타일 후보 2~4개를 정한다. 후보마다 id(`^[a-z0-9][a-z0-9-]*$`), 짧은 이름, 대표 reference, 밀도·타이포그래피·surface·강조색의 차이를 정한다.
2. 이번 기능의 같은 핵심 화면 하나를 후보별 정적 mock으로 만든다. 콘텐츠와 구조는 같게 두고 스타일만 바꾼다. mock은 CSS와 이미지(data URI)를 inline으로 포함하고 외부 네트워크 자원을 쓰지 않으며 `<meta name="viewport" content="width=device-width, initial-scale=1">`를 넣는다. 파일은 product source가 아니라 session에만 쓴다. `harness-session-output.mjs --path`로 `runtime/executions/<execution_id>/style-options/options.json`(`{"screen": "<핵심 화면>", "options": [{"id", "label", "summary"}]}`)과 `runtime/executions/<execution_id>/style-options/<option_id>/mock.html`의 경로를 받는다.
3. `node .harness/internal-skills/frontend-design/scripts/capture-style-options.mjs --root <workspace_root> --execution-id <execution_id>`로 후보별 desktop(1440×900) screenshot(모바일이 범위에 포함된 경우 `options.json`에 `"viewports": ["desktop", "mobile"]`을 추가하여 mobile 390×844도 생성)과 후보를 나란히 보여 주는 `style-options/index.html` 비교 페이지를 만든다. 스크립트는 프로젝트 또는 전역 Playwright를 사용하고, Chromium SingletonSocket 경로 제한을 피하도록 Chromium의 임시 디렉터리만 짧은 경로로 옮긴 뒤 삭제한다. 실행 전 `frontend-visual-review` GUIDE의 브라우저 환경 점검이 있으면 같은 방식으로 확인한다. Playwright가 없거나(exit 2) 브라우저를 띄우지 못하면 의존성을 설치하거나 스타일을 혼자 고르지 말고 실패 출력과 함께 `blocked/ENVIRONMENT_UNAVAILABLE`을 반환한다.
4. 생성한 이미지를 직접 열어 빈 화면·깨진 글꼴·잘림·가로 overflow가 없는지 확인한다. 문제가 있으면 mock을 고쳐 다시 캡처한다.
5. `action_required/USER_DECISION_REQUIRED`로 질문 하나를 반환한다. `decision_kind: "visual_direction"`, 선택지마다 스크립트가 출력한 `previews`를 그대로 넣고(desktop 필수, mobile은 요청된 경우 포함) `evidence: []`, 추천 선택지와 근거를 준다. `context`에는 확정된 화면 요구와 지금 정해야 하는 이유를, 선택지마다 `effect`(화면에서 달라지는 점)와 `example`(같은 화면 상황을 그 스타일로 보여 준 문장; 이미지를 볼 수 없는 질문 UI를 위한 설명)을 적는다([질문 형식](../grilling/GUIDE.md#ask-questions-the-user-can-answer)). `title`에는 한국어 질문 문장과 비교 페이지의 절대 경로, 후보별 이미지 절대 경로를 함께 적는다. 예: `어떤 시각 스타일로 진행할까요? 비교 페이지: <절대 경로>/style-options/index.html — calm: <desktop.png 절대 경로> …`. 이 결과에는 brief artifact를 넣지 않는다. 실행기는 preview가 없거나, 파일이 없거나, session 밖이거나, 이미지가 아니거나, `title`이 존재하는 비교 페이지를 가리키지 않는 질문을 거부한다.
6. 답변 뒤 다시 실행되면 답변의 선택지로 Phase 3을 진행한다. 사용자가 후보 수정이나 설명을 요청하면 후보·mock을 고쳐 다시 캡처하고 같은 형식으로 다시 묻는다.

## Phase 3 — Frontend design brief

구현 전에 아래 항목을 확정한다. 이 brief는 agent handoff에 그대로 전달한다. 사용자가 별도 문서화를 요청하지 않는 한 tracked 문서를 새로 만들지 않아도 된다.

- User goal and primary task
- Screen/flow scope
- Dominant reference and supporting influences
- Existing design-system assets to reuse
- Visual character: 선택한 기존 스타일의 이름·적용 영역·근거 위치와 사용자 답변, 또는 새 스타일 option id·이름·질문 ID·답변·preview 경로
- Information hierarchy
- Layout model과 확정된 기기·viewport 범위
- Typography roles
- Surface/border/shadow rules
- Spacing/density rules
- Primary / secondary / destructive action hierarchy
- 적용 가능한 loading / empty / error / disabled / pending / success / retry states
- Field validation, duplicate submission 방지, unsaved change, 오류 복구 시 focus 동작
- WCAG 2.2 AA를 목표로 한 semantic control/name, keyboard/focus, contrast, non-color status, zoom/reflow, reduced-motion 기대사항과 예외. 실제 브라우저 확대 검증이 필요하면 brief에 `requires_real_zoom: true`를 단독 한 줄로 쓴다. 이 줄이 headed display를 요구하는 명시적 신호이며 visual review 시작 점검이 읽는다. 신호 없이 문구로 쓸 때는 `브라우저를 200%로 확대`처럼 대상과 배율을 함께 명시하고, 일반 화면 확대나 이미지 확대와 구분한다. `200%`나 `확대`라는 단어만으로는 신호가 아니다. 확대 문구를 인용하지만 headed 확인이 필요 없으면 `requires_real_zoom: false`를 쓴다.
- 대표 콘텐츠와 좁은 화면에서 확인할 stress case (긴 한국어 label/value, dense content 등 대상 화면에 해당하는 항목)
- Explicit anti-patterns
- Impeccable mode(persuade/operate/read/experience)와 구현·review가 읽을 playbook 파일명(필요한 것만)
- Acceptance scenarios
- 화면마다 적용되는 `frontend-visual-review/references/criteria.md`의 criteria id(해당 없으면 n/a와 이유)와, acceptance criteria로서의 검토 데이터(긴 텍스트, 행 수, 빈 값/오류/느린 응답)
- UI copy inventory and microcopy budget

`frontend-design-brief`의 브리프는 공통 절과 화면별 절로 나눈다.

- 목표, 스타일, 공통 배치·구성 규칙, 접근성처럼 여러 화면에 똑같이 적용되는 내용은 공통 절에 한 번만 쓴다.
- `ui.md` 표의 화면마다 `### 화면: <ui.md의 화면 이름 그대로>` 절을 정확히 하나 둔다. 그 화면의 배치, 보여 주는 값, 조작, 상태와 오류, 인수 시나리오는 모두 이 절에 쓴다. 다른 절에서 되풀이하지 않는다.
- 제출할 때 실행기가 화면마다 절이 하나인지, 갱신이면 새 공통 절이 생기거나 변경과 관련 없는 화면의 절이 바뀌지 않았는지 확인한다. 화면별 절이 없는 이전 형식의 브리프를 갱신할 때는 그 형식을 유지한다.

### Default anti-patterns

[우선순위](impeccable.md#우선순위)의 가장 낮은 단계다. Product context, 프로젝트 design system, impeccable playbook이 다르게 정하지 않는 한 다음을 피한다.

- app UI를 marketing landing page처럼 만드는 oversized hero
- 의미 없는 gradient / glow / blob
- card 안의 card를 반복하는 nested surface
- 모든 element에 큰 radius를 적용하는 방식
- 정보 구조 없이 icon + title + subtitle card를 반복하는 방식
- raw color와 임의 spacing을 화면별로 추가해 design system을 우회하는 방식
- desktop screenshot만 맞추고 narrow viewport를 방치하는 방식
- loading / error / empty / disabled / focus 상태 누락
- hover만으로 의미를 전달하는 interaction

### UI Copy Restraint

UI는 설명서가 아니다. **시각적으로 전달할 수 있는 상태를 설명 문장으로 되풀이하지 않는다.**

- 사용자가 이미 UI 상태를 보고 알 수 있는 내용을 텍스트로 설명하지 않는다.
- 시스템 규칙, 행동 가능 여부, 상태 변화를 장문의 안내문으로 풀어 쓰지 않는다.
- 명시적으로 요구되지 않은 helper text, subtitle, description, hint를 만들지 않는다.
- “친절하게 설명하기 위해” 문구를 추가하거나 기존 UI에 없는 카피를 발명하지 않는다.
- 버튼이나 아이콘의 의미를 바로 옆 문장으로 다시 설명하지 않는다. 게임 HUD를 튜토리얼 문구로 채우지 않는다.
- 설명을 더해 UX 모호성을 해결하지 않는다. interaction이나 visual hierarchy를 고친다.

> Do not solve UX ambiguity by adding explanatory copy. Fix the interaction or visual hierarchy instead.

표현은 다음 우선순위를 따르고, 낮은 단계의 텍스트를 쓰기 전에 시각 상태나 더 짧은 표현으로 해결할 수 있는지 확인한다.

1. 시각적 상태
2. 숫자, 아이콘, 게이지
3. 짧은 label
4. 필요한 경우에만 tooltip
5. 꼭 필요한 경우에만 helper text

일반적인 게임 HUD와 component에서는 label을 1~4단어, 버튼을 1~3단어로 유지하고, 상태는 가능하면 단어나 숫자로 표현한다. 설명 문장은 기본 예산 0개다. 설명이 유용해 보이더라도 사용자가 명시적으로 요구하지 않았다면 추가하지 않는다. 단, 접근성 이름과 오류·안전 등 사용자의 올바른 행동에 필수인 정보는 생략하지 않는다.

카피 절제는 필수 정보를 감추는 이유가 아니다. 아이콘 전용 control에는 접근 가능한 이름을 제공하고, 핵심 입력 요건과 지속적으로 필요한 안내는 tooltip/hover에만 숨기지 않는다. Tooltip은 보충 정보에만 쓰고 키보드로도 열고 읽을 수 있어야 한다.

예를 들어 행동 규칙을 두 문장으로 설명하지 말고 `행동 ●`, `이동 4/6`, `보조 행동 ●`처럼 상태를 보여준다. 세부 설명이 정말 필요하면 기본 화면을 문장으로 채우지 말고 tooltip을 검토한다.

## Phase 3.5 — Figwright / Figma authoring

Figwright MCP가 연결되어 있고 사용자가 Figma-first 작업을 요구했거나 Figma를 authoritative design source로 사용하기로 한 경우, 구현 전에 `.harness/internal-skills/frontend-figma/GUIDE.md`의 **Mode A**를 실행한다.

흐름:

1. Figwright `ping`으로 local MCP server + Figma plugin 연결을 확인한다.
2. 여러 Figma file이 열려 있으면 `list_files` / `use_file`로 target file을 명시적으로 claim한다.
3. existing Figma variables/components/styles와 project tokens/components를 조사한다.
4. design brief와 사용자 reference를 native Figma frame/Auto Layout/component/variable 구조로 작성한다.
5. `get_screenshot`으로 Figma 자체를 시각 검토하고 필요한 correction을 수행한다.
6. authoritative root frame/node id와 file/session identity를 **Figwright handoff**로 만든다.

Figwright가 연결되어 있지 않으면 Figma를 수정했다고 주장하지 않는다.

- 사용자가 Figma-first를 **필수**로 요청했다면 blocker로 중단한다.
- Figma가 optional인 일반 frontend 작업이면 기존 code-first path로 진행할 수 있다.

Figma Agent / Figma Make / official Dev Mode MCP를 이 단계의 전제로 사용하지 않는다. 이 workflow의 Figma bridge는 Figwright다.

## Phase 4 — Implementation

`.harness/workflows/frontend-design.yaml`의 `frontend-implementation` stage를 실행해 `frontend_implementation_agent`를 fresh context로 호출한다. workflow runner가 stage dispatch를 담당한다.

전달해야 하는 것:

- absolute `workspace_root`
- user request
- settled frontend design brief
- Figwright handoff when present: file/session identity, authoritative root node id, Figma screenshot evidence, mapping/design-system gaps
- relevant source/component paths
- target routes/screens
- acceptance scenarios
- resolved implementation model ID / reasoning effort

구현 agent는 `frontend-implement` skill을 사용한다. Figwright handoff가 있으면 `.harness/internal-skills/frontend-figma/GUIDE.md`의 **Mode B**로 Figma design context / component_map / token_map / icon_map을 먼저 grounding한 뒤 코드를 작성한다.

## Phase 5 — Browser visual review

구현 후 `.harness/workflows/frontend-design.yaml`의 `frontend-visual-review` stage를 실행해 `frontend_visual_reviewer`를 fresh context로 호출한다.

전달해야 하는 것:

- absolute `workspace_root`
- frontend design brief
- Figwright handoff when present: file/session identity and authoritative root node id
- exact routes / user flow
- acceptance scenarios and applicable states from the design brief
- project execution instructions
- resolved high-performance model ID / reasoning effort

reviewer는 `frontend-visual-review` skill을 사용하고 source를 수정하지 않는다. Figwright handoff가 있으면 `.harness/internal-skills/frontend-figma/GUIDE.md`의 **Mode C**에 따라 authoritative Figma screenshot과 실제 browser screenshot을 비교한다.

DOM 또는 accessibility tree만으로 visual quality를 통과시키지 않는다. 실제 browser render와 screenshot inspection이 필요하다.

## Phase 6 — Correction loop

visual reviewer가 BLOCKER 또는 MAJOR finding을 보고하면 fresh `frontend_implementation_agent`에 findings와 screenshot evidence를 전달해 수정한다. 이후 visual review를 다시 실행한다.

기본적으로 correction round는 최대 3회다.

- 같은 문제가 반복되면 blind retry를 멈추고 원인을 보고한다.
- design brief 자체가 잘못된 경우 implementation agent가 임의로 방향을 바꾸지 않는다. frontend designer 단계로 돌아가 brief를 수정한다.
- MINOR finding만 남았고 acceptance scenario가 모두 통과하면 완료 가능하되 남은 항목을 보고한다.

## Design-system enforcement

프로젝트가 가진 시스템을 우선 사용한다.

- existing components / tokens / variants를 우선 재사용
- token이 존재하는데 raw color, arbitrary spacing, inline style로 우회하지 않음
- shadcn 기반 프로젝트면 registry와 existing components를 먼저 확인
- Base UI / Radix / React Aria 등 primitive library가 있으면 interaction semantics를 재구현하지 않음
- project에 design-system lint command가 설정돼 있으면 반드시 실행
- `@shadcn/lint`가 이미 설정돼 있으면 해당 repository가 정의한 command를 실행하고 violation을 해결
- 새로운 dependency를 단지 "더 예쁘게 보이기 위해" 자동 추가하지 않음

## Optional integrations

도구가 실제로 연결되어 있을 때만 사용한다.

- Figwright: Figma-first 요청에서는 local MCP/plugin bridge로 native Figma design을 작성하고, `get_design_context`, component/token/icon mapping, screenshot evidence를 구현·검증에 사용
- Other Figma tooling: 사용자가 별도로 명시한 경우에만 보조 evidence로 사용; Figwright 기능과 혼동하지 않음
- Storybook: component API, variants, states, stories를 확인하고 기존 component를 재사용
- Playwright: user flow, responsive viewport, screenshot inspection에 사용
- Agentation / equivalent annotation tooling: 사용자가 특정 DOM element에 남긴 feedback을 correction evidence로 사용
- visual regression service: 기존 baseline이 있는 프로젝트에서 regression 확인

연결되지 않은 도구를 있다고 가정하지 않는다.

## Completion criteria

다음을 모두 만족해야 완료다.

- reference 또는 기존 design evidence에 근거하고, 사용자가 이미지 시안으로 선택했거나 사용자 자료가 정한 일관된 visual direction이 존재한다.
- Figma-first 요청이면 Figwright로 작성·검증된 authoritative Figma root node와 handoff가 존재한다.
- agreed user flow가 실제 브라우저에서 동작한다.
- target desktop과 narrow viewport에서 overflow, clipping, broken wrapping이 없다.
- hierarchy, spacing, typography, action emphasis가 design brief와 일치한다.
- loading / empty / error / disabled 중 해당되는 상태가 구현되어 있다.
- keyboard/focus/accessibility 요구사항 중 적용 가능한 항목이 검증됐다.
- configured lint/typecheck/test가 통과한다.
- configured design-system lint가 있으면 통과한다.
- final visual review에 unresolved BLOCKER/MAJOR가 없다.
- 테스트/스크린샷 artifact가 tracked 또는 staged 상태로 남지 않는다.

## Final report

- workspace root
- implemented routes/screens
- dominant reference direction과 사용자가 선택한 스타일 option
- Figwright/Figma status, claimed file, authoritative root node id when used
- reused design-system assets
- validation commands
- browser viewports / flows reviewed
- visual review rounds
- remaining MINOR findings
- blockers, if any

tracker, 기존 implementation plan status, PR은 변경하지 않는다.

## 통합 계약 연속성

시작 시 대상 프로젝트의 `docs/contracts/` 현행 계약과 연결 다이어그램을 읽는다. `sync-contracts`에 따라 영향 섹션·용어·다이어그램·버전을 갱신하고, 정상 종료는 공통 완료 명령의 pass receipt로 확인한다. ticket Spec은 변경 근거다.

## 소유 worktree

상위 workflow가 전달한 worktree를 그대로 쓰고 소유권·종료를 다루지 않는다. 직접 소유한 실행이면 [session-worktree](../../../.harness/internal-skills/session-worktree/GUIDE.md)를 따른다.

## 테스트·서비스 실행 전제

일반 검증과 E2E 실행 방식은 [공통 검증 정책](../../../.harness/internal-skills/e2e-test/references/verification-policy.md)을 따른다.

## `frontend_designer` 역할

- 이 GUIDE의 Current UI inventory, Reference-first design, 시각 스타일 선택 질문, Frontend design brief와 해당할 때 Figwright/Figma authoring 단계만 수행하고 `frontend-design`을 재귀 호출하지 않는다.
- 실제로 열람하지 않은 reference, Figma 파일, 웹페이지, screenshot을 확인했다고 쓰거나 지어내지 않는다.
- application source·tests·Spec·plan·tracker·설정을 수정하지 않는다. workspace-write 권한은 session의 스타일 mock·screenshot·비교 페이지·brief와 브라우저 실행에만 쓴다. Figma canvas 쓰기는 workflow가 Figma 경로를 선택했을 때만 허용한다. 완성된 design brief와 미해결 blocker를 반환한다.
