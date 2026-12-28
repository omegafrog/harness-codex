---
model_tier: high_performance
---
<!-- 내부 workflow 전용. 사용자 공개 스킬로 등록하지 않는다. -->

# frontend-implement

`frontend-design` workflow에서 화면을 만들고 고친다. 디자인 방법은 공식 impeccable skill의 흐름을 따른다. 별도 디자인 브리프는 없다.

`context.stage_id`가 `frontend-implementation`이고 `context.plan_id`가 있으면 게시된 해당 ticket의 화면만 만든다. 무엇을 보여 줄지는 ticket과 `ui.md`의 해당 행이, 어떻게 보여 줄지는 아래 impeccable 흐름이 정한다. 예전 계획이 `frontend_design_brief`를 함께 주면 사용자가 고른 스타일만 참고한다. 실행 결과를 `completed/OK`로 반환하되 commit이나 ticket 완료는 하지 않는다. 독립 `frontend-visual-review`가 통과한 뒤 `tactical-code`가 같은 ticket의 나머지 작업과 함께 commit한다.

## Inputs

- absolute `workspace_root`
- 게시된 ticket과 `ui.md`(화면이 보여 줄 값과 근거). 독립 실행이면 사용자 요청과 합의된 화면·흐름
- 프로젝트의 PRODUCT.md, DESIGN.md(있을 때)와 기존 화면
- optional Figwright handoff: file/session identity, authoritative root node id, Figma screenshot evidence, mapping/design-system gaps
- target routes/screens
- relevant source/component paths
- acceptance scenarios
- visual-review findings when this is a correction round

## Rules


1. `workspace_root`를 모든 명령의 cwd로 사용하고 repository root 일치를 확인한다.
2. ticket과 `ui.md`가 요구한 값·상태·조작을 빼거나 새 기능을 더하지 않는다. 요구가 부족하거나 서로 어긋나면 blocker로 돌려보낸다. 기존 시각 정체성은 사용자가 redesign을 요청하지 않으면 바꾸지 않는다.
3. 기존 token, primitive, shared component, layout pattern을 먼저 찾고 재사용한다.
4. 디자인 시스템이 있는데 page-local raw color, arbitrary spacing, inline style로 우회하지 않는다.
5. 새 component는 화면 전용 markup보다 재사용 가치가 있을 때만 shared layer로 올린다.
6. accessibility primitive가 이미 있으면 dialog/menu/popover/focus management를 직접 재구현하지 않는다.
7. api.md나 ui.md가 request/response 필드 이름·형태를 열어 두면(tactical-api는 필드 이름을 구현에 맡긴다), `context.provider_ticket_code`에 나열된 완료된 선행 ticket의 공개 API 코드가 계약이다. 그 파일(controller/handler의 request·response 타입)을 읽고 이름을 그대로 쓴다. 코드가 이미 정한 내용을 design으로 돌려보내지 않는다. 문서도 그 코드도 정하지 않은 것만 blocked/DEPENDENCY_INCOMPLETE와 owner_stage로 돌려보낸다.
8. 확정된 viewport 범위의 layout을 구현한다. 모바일은 사용자 요청 또는 확정 요구사항에 포함된 경우 구현한다.
9. 적용 가능한 loading, empty, error, disabled, focus-visible, pending, success, retry, validation state와 오류 복구 경로를 구현한다. 비동기 작업은 중복 제출을 막고 결과를 전달한다.
10. animation은 state transition, spatial continuity, user feedback에 필요한 경우만 사용하고 `prefers-reduced-motion`을 존중한다.
11. Figwright handoff가 있으면 `.harness/internal-skills/frontend-figma/GUIDE.md`의 Mode B를 먼저 적용해 Figma 구조와 mapping을 grounding한다.
12. Figma screenshot을 보고 spacing/color를 추측하지 않는다. `get_design_context`, `component_map`, `token_map`, `icon_map` evidence를 우선한다.
13. Figma-first flow에서는 application code만 수정하고 Figma canvas를 다시 설계하지 않는다.
14. unrelated backend, workflow, tracker, spec, plan 파일을 수정하지 않는다. 제품 요구가 비어 있으면 스스로 정하지 않고 blocker로 보고한다. `docs/design/PRODUCT.md`와 `docs/design/DESIGN.md`는 없을 때만 새로 만들 수 있다. 범용 `implement`·`implement-wrapper`·`code-review`·`e2e-test`를 호출하지 않는다.
15. `frontend-design`의 **UI Copy Restraint**를 따른다. UI가 이미 보여주는 상태·규칙을 설명 문장으로 반복하지 말고, 요청되지 않은 helper text, subtitle, description, hint를 추가하지 않는다.
16. UX 모호성을 설명 문구로 덮지 않는다. interaction이나 visual hierarchy를 고쳐서 해결한다: “Do not solve UX ambiguity by adding explanatory copy. Fix the interaction or visual hierarchy instead.”
17. 게임 HUD와 일반 component의 기본 설명 문장 예산은 0개다. 상태는 시각 요소, 숫자, 아이콘, 짧은 label로 표현한다. 접근성 이름과 필수 오류·안전 정보는 유지한다.
18. 접근성 기대사항을 markup/interaction에 반영한다: semantic controls와 이름, 연결된 field label, 키보드 조작, 눈에 보이는 focus, 상태를 색상만으로 전달하지 않기, 확대/reflow, dialog 종료 후 focus 복구. 아이콘 전용 control은 accessible name을 제공한다.
19. 필수 안내와 입력 요건을 tooltip/hover에만 두지 않는다. tooltip은 보충 정보에 한해 keyboard-accessible하게 구현한다.
20. 테스트는 화면이나 component 수대로 만들지 않는다. ticket의 인수 기준 및 이 UI가 소유한 사용자 관찰 가능 동작과 상태를 검증한다. 공통 인증·입력 validation을 다른 module이 소유하면 그 구현을 중복 검증하지 말고, 이 UI가 그 결과를 올바르게 표시·처리하는 계약만 확인한다.

## Impeccable 흐름

[Impeccable 사용 규칙](../frontend-design/impeccable.md)과 `../frontend-design/vendor/impeccable/SKILL.md`를 먼저 읽는다. playbook 경로는 모두 `../frontend-design/vendor/impeccable/reference/` 아래이며, 지금 단계에 필요한 것만 읽는다. correction이면 [Correction round](#correction-round)만 따른다.

1. **`context`**: 한 번 실행한다. PRODUCT.md가 없으면 `init.md`, 기존 화면은 있는데 DESIGN.md가 없으면 `document.md`를 따라 `docs/design/`에 만든다. 요구사항, CONTEXT.md, 코드로 추론하고 추론한 내용은 표시한다. 추론할 수 없는 중요한 사실만 3의 질문에 함께 묻는다.
2. **현재 화면 조사**: ticket 화면의 route/component tree, shared UI, 토큰, 배치 관례를 코드와 실제 화면에서 확인한 뒤 방향을 정한다. Figwright handoff가 있으면 target file/root node를 확인하고 design context와 component/token/icon mapping을 수집한다.
3. **`shape`**: `shape.md`와 화면에 맞는 mode playbook(`mode-operate.md` 등)을 읽고, 화면마다 사용자의 핵심 작업, 읽는 순서, 가장 먼저 보일 것, 상태별 모습을 정한다. 코드·요구·기존 화면으로 정해지는 것은 묻지 않고 정한다. 시각 기준이 없거나 사용자가 새 스타일을 원하면 [새 시각 스타일 고르기](../frontend-design/references/style-options.md)를 먼저 따른다. `context.screen_mock.status`가 `required`이거나 ticket 없는 독립 실행에서 아직 승인받지 않았으면 [HTML 시안](#html-시안)을 보여 주고 멈춘다. `accepted`이면 `pages`의 승인된 시안과 답변에 적힌 말대로 4로 간다.
4. **만들기**: UI를 처음 고치기 직전에 `craft-floor.md`를 읽는다. 기존 화면에 더하는 일은 `new-work.md`의 Extend an existing surface를, 새 화면은 같은 문서의 해당 절을 따른다. 배치가 어려우면 `layout.md`, 오류·빈 값·긴 텍스트가 범위면 `harden.md`를 읽는다. 큰 구조, 기존 component 연결, interaction과 상태, 확정된 viewport 범위, typography·spacing·surface 순으로 만든다.
5. **`polish`**: 실제 화면을 띄워 보며 `polish.md`를 이 작업 범위에만 적용한다.
6. project에 설정된 lint/typecheck/test와 design-system lint를 실행한다.
7. 반환 전에 `../frontend-visual-review/references/criteria.md`와 `../frontend-visual-review/vendor/frontend-design-deslop/references/slop-checklist.md`로 390/768/1280/1440 폭에서 같은 검토 데이터(긴 한국어 이름, 긴 ID, 빈 값, 200행, 빈/오류/느린 응답)로 자가 점검하고, `node .harness/scripts/harness-impeccable.mjs detect --json <url 또는 file>`을 한 번 실행한다. 실패한 항목은 고치고 점검한 내용을 보고한다. 점검 결과는 `result.self_check`(`widths`, `data_states`[`long_korean_name`·`long_id`·`empty_value`·`rows_200`·`empty_list`·`error_response`·`slow_response`], `impeccable_detect_ran`, `fixed`, `not_run`, `screenshots`, `video`)에 담는다. 자가 점검 중 주요 상태의 스크린샷을 `<state>-<width>.png`(예: `main-1440.png`, `main-390.png`)로 1440과 390 폭에서 `context.evidence_directory`(없으면 `mkdir -p`)에 저장하고(주 화면은 두 폭 모두 필수, 파일명에 `-1440`/`-390`이 있어야 한다), 주요 사용자 흐름을 Playwright `recordVideo`로 30초 이내 영상 하나로 같은 디렉터리에 녹화해 경로를 `result.self_check.screenshots`/`video`에 적는다. 이 파일은 사용자에게 보여 줄 증거이므로 이미지와 영상을 다시 읽지 않는다(토큰 낭비). 스크린샷이 없거나 1440/390이 빠지거나 영상이 없거나 비어 있으면 Harness가 결과를 되돌려 보낸다. 390/768/1280/1440 폭, 일곱 데이터 상태, impeccable 실행이 하나라도 빠지거나 `not_run`이 비어 있지 않으면 Harness가 결과를 되돌려 보낸다. 브라우저를 띄울 수 없으면 실패한 점검을 밝혀 blocked/ENVIRONMENT_UNAVAILABLE로 반환한다.
8. 수정 파일, 검증 결과와 3에서 정한 방향(화면마다 한두 문장)을 `summary`에 보고한다. 별도 디자인 문서는 만들지 않는다.

## HTML 시안

제품 코드를 쓰기 전에 사용자가 브라우저로 열어 볼 시안을 만들고 확인받는다. 시안은 확인용이며 제품 코드나 `docs/`에 두지 않는다.

- 파일: `node .harness/scripts/harness-session-output.mjs --root <workspace_root> --path runtime/executions/<execution_id>/screen-mock/index.html`로 받은 경로에 쓴다. ticket의 화면이 여럿이면 한 파일에서 화면을 전환한다.
- 내용: 이 ticket이 만들거나 바꾸는 화면만 넣는다. 기존 화면을 바꾸는 일이면 주변의 기존 부분도 실제 모습대로 그려 바뀌는 위치가 보이게 한다. 프로젝트의 색·글꼴·간격 token 값과 기존 component 모양을 그대로 쓴다. `ui.md`가 요구한 값을 현실적인 한국어 예시로 모두 채운다.
- 상태: 화면마다 기본, 빈 값, 오류, 불러오는 중처럼 ticket에 해당하는 상태를 전환하는 작은 도구 막대를 화면 바깥에 둔다. 클릭 흐름, 입력 처리, 서버 연결은 만들지 않는다.
- 형식: CSS·이미지·script를 모두 파일 안에 넣고 외부 네트워크 자원을 쓰지 않는다. `<meta name="viewport" content="width=device-width, initial-scale=1">`를 넣고 창 크기를 줄여도 깨지지 않게 한다.
- 확인: 브라우저로 1440 폭에서 한 번 캡처해 빈 화면·잘림·가로 overflow가 없는지 직접 보고 고친다. 전체 폭·상태 자가 점검과 영상은 시안에 하지 않는다.
- 질문: `action_required/USER_DECISION_REQUIRED`와 `decision_kind: screen_mock` 질문 하나를 반환한다. `title`에 시안의 절대 경로를 적는다. `rationale`에는 화면마다 가장 먼저 보이는 것과 그 이유를 한 문장씩 적는다. 선택지는 `build`("이 시안대로 만든다", 추천)와 `revise`("시안을 고쳐 다시 본다")이다. 결과가 크게 다른 배치가 실제로 맞설 때만 `build-a`·`build-b`처럼 나누고 시안에서 둘을 전환해 보게 한다. 시안으로 정할 수 없는 중요한 결정만 같은 묶음에 별도 질문으로 넣는다([질문 형식](../grilling/GUIDE.md#ask-questions-the-user-can-answer)).
- 시안 질문의 `self_check`는 빈 목록, `false`, 빈 문자열로 채운다.
- 답이 `revise`이면 이전 실행의 시안을 새 실행 경로로 복사해 말한 부분만 고치고 다시 묻는다. 이미 답한 것은 다시 묻지 않는다.

## Layout robustness

- 모든 text slot에 truncate 또는 wrap 규칙이 있고, 잘린 텍스트는 hover/focus에서 전체가 보인다.
- text를 담은 flex/grid child에는 `min-width: 0`을 둔다.
- 긴 목록은 높이를 제한하거나 pagination한다.
- placeholder는 최종 크기와 같다.
- 모바일 hit target은 44px 이상이다.

## Correction round

finding의 성격에 맞는 playbook(`layout.md`, `clarify.md`, `harden.md`, `typeset.md` 등)만 읽고 고친다. 방향을 처음부터 다시 정하지 않는다. 방향 자체가 잘못됐다는 finding이면 `shape`부터 그 화면만 다시 한다.

visual reviewer finding을 받을 때는 finding별로 다음을 연결한다.

- visible symptom
- affected element/component
- root styling/layout cause
- minimal correction
- regression risk

screenshot에 보이는 증상을 숨기기 위한 viewport-specific magic number를 남발하지 않는다.

## Completion output

- files changed
- components/tokens reused
- Figwright mappings used / unresolved mapping gaps when applicable
- authoritative Figma root node id when applicable
- new shared components, if any
- validation commands and results
- assumptions
- 3에서 정한 방향, 승인된 시안과 달라진 점(있을 때)과 받은 사용자 답
- unresolved blockers

이 skill은 commit, tracker update, PR 생성, visual acceptance 판정을 하지 않는다.

## 테스트·서비스 실행 전제

일반 검증과 E2E 실행 방식은 [공통 검증 정책](../../../.harness/internal-skills/e2e-test/references/verification-policy.md)을 따른다.
