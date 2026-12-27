---
model_tier: implementation
---
<!-- 내부 workflow 전용. 사용자 공개 스킬로 등록하지 않는다. -->

# frontend-implement

`frontend-design` workflow의 코드 작성과 correction만 담당한다.

`context.stage_id`가 `frontend-implementation`이고 `context.plan_id`가 있으면 게시된 해당 ticket과 전달된 `frontend_design_brief`만 구현한다. 실행 결과를 `completed/OK`로 반환하되 commit이나 ticket 완료는 하지 않는다. 독립 `frontend-visual-review`가 통과한 뒤 `tactical-code`가 같은 ticket의 나머지 작업과 함께 commit한다.

## Inputs

- absolute `workspace_root`
- settled frontend design brief
- optional Figwright handoff: file/session identity, authoritative root node id, Figma screenshot evidence, mapping/design-system gaps
- target routes/screens
- relevant source/component paths
- acceptance scenarios
- visual-review findings when this is a correction round

## Rules


1. `workspace_root`를 모든 명령의 cwd로 사용하고 repository root 일치를 확인한다.
2. design brief를 임의로 다시 설계하지 않는다. 방향 변경이 필요하면 blocker로 돌려보낸다.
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
14. unrelated backend, workflow, tracker, spec, plan 파일을 수정하지 않는다. brief가 부족하면 새 제품·디자인 방향을 정하지 않고 design blocker로 보고한다. 범용 `implement`·`implement-wrapper`·`code-review`·`e2e-test`를 호출하지 않는다.
15. `frontend-design`의 **UI Copy Restraint**를 따른다. UI가 이미 보여주는 상태·규칙을 설명 문장으로 반복하지 말고, 요청되지 않은 helper text, subtitle, description, hint를 추가하지 않는다.
16. UX 모호성을 설명 문구로 덮지 않는다. interaction이나 visual hierarchy를 고쳐서 해결한다: “Do not solve UX ambiguity by adding explanatory copy. Fix the interaction or visual hierarchy instead.”
17. 게임 HUD와 일반 component의 기본 설명 문장 예산은 0개다. 상태는 시각 요소, 숫자, 아이콘, 짧은 label로 표현한다. 접근성 이름과 필수 오류·안전 정보는 유지한다.
18. 접근성 기대사항을 markup/interaction에 반영한다: semantic controls와 이름, 연결된 field label, 키보드 조작, 눈에 보이는 focus, 상태를 색상만으로 전달하지 않기, 확대/reflow, dialog 종료 후 focus 복구. 아이콘 전용 control은 accessible name을 제공한다.
19. 필수 안내와 입력 요건을 tooltip/hover에만 두지 않는다. tooltip은 보충 정보에 한해 keyboard-accessible하게 구현한다.
20. 테스트는 화면이나 component 수대로 만들지 않는다. design brief의 acceptance scenario 및 이 UI가 소유한 사용자 관찰 가능 동작과 상태를 검증한다. 공통 인증·입력 validation을 다른 module이 소유하면 그 구현을 중복 검증하지 말고, 이 UI가 그 결과를 올바르게 표시·처리하는 계약만 확인한다.

## Implementation sequence

UI를 처음 고치기 전에 [Impeccable 사용 규칙](../frontend-design/impeccable.md)을 읽고 `context`를 한 번 실행한 뒤 `../frontend-design/vendor/impeccable/reference/craft-floor.md`와 brief가 지정한 playbook만 읽는다. 구현을 마치면 같은 폴더의 `polish.md`(오류·빈 값·긴 텍스트가 범위면 `harden.md`도)를 이 작업 범위에만 적용한다. brief의 방향은 바꾸지 않는다.

1. 현재 route/component tree와 shared UI를 확인한다.
2. Figwright handoff가 있으면 target file/root node를 확인하고 design context + component/token/icon mapping을 수집한다.
3. design brief의 hierarchy를 semantic layout으로 옮긴다.
4. 가장 큰 structural layout부터 구현한다.
5. 기존 components와 variants를 연결한다.
6. interaction과 상태를 구현한다.
7. 확정된 viewport 범위의 layout을 구현한다.
8. typography, spacing, borders, surfaces를 tokens에 맞춰 조정한다.
9. project에 설정된 lint/typecheck/test를 실행한다.
10. project에 design-system lint가 설정돼 있으면 실행한다.
11. 반환 전에 `../frontend-visual-review/references/criteria.md`와 `../frontend-visual-review/vendor/frontend-design-deslop/references/slop-checklist.md`로 390/768/1280/1440 폭에서 같은 검토 데이터(긴 한국어 이름, 긴 ID, 빈 값, 200행, 빈/오류/느린 응답)로 자가 점검하고, `node .harness/scripts/harness-impeccable.mjs detect --json <url 또는 file>`을 한 번 실행한다. 실패한 항목은 고치고 점검한 내용을 보고한다. 점검 결과는 `result.self_check`(`widths`, `data_states`[`long_korean_name`·`long_id`·`empty_value`·`rows_200`·`empty_list`·`error_response`·`slow_response`], `impeccable_detect_ran`, `fixed`, `not_run`, `screenshots`, `video`)에 담는다. 자가 점검 중 주요 상태의 스크린샷을 `<state>-<width>.png`(예: `main-1440.png`, `main-390.png`)로 1440과 390 폭에서 `context.evidence_directory`(없으면 `mkdir -p`)에 저장하고(주 화면은 두 폭 모두 필수, 파일명에 `-1440`/`-390`이 있어야 한다), 주요 사용자 흐름을 Playwright `recordVideo`로 30초 이내 영상 하나로 같은 디렉터리에 녹화해 경로를 `result.self_check.screenshots`/`video`에 적는다. 이 파일은 사용자에게 보여 줄 증거이므로 이미지와 영상을 다시 읽지 않는다(토큰 낭비). 스크린샷이 없거나 1440/390이 빠지거나 영상이 없거나 비어 있으면 Harness가 결과를 되돌려 보낸다. 390/768/1280/1440 폭, 일곱 데이터 상태, impeccable 실행이 하나라도 빠지거나 `not_run`이 비어 있지 않으면 Harness가 결과를 되돌려 보낸다. 브라우저를 띄울 수 없으면 실패한 점검을 밝혀 blocked/ENVIRONMENT_UNAVAILABLE로 반환한다.
12. 수정 파일과 검증 결과를 보고한다.

## Layout robustness

- 모든 text slot에 truncate 또는 wrap 규칙이 있고, 잘린 텍스트는 hover/focus에서 전체가 보인다.
- text를 담은 flex/grid child에는 `min-width: 0`을 둔다.
- 긴 목록은 높이를 제한하거나 pagination한다.
- placeholder는 최종 크기와 같다.
- 모바일 hit target은 44px 이상이다.

## Correction round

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
- unresolved design blockers

이 skill은 commit, tracker update, PR 생성, visual acceptance 판정을 하지 않는다.

## 테스트·서비스 실행 전제

일반 검증과 E2E 실행 방식은 [공통 검증 정책](../../../.harness/internal-skills/e2e-test/references/verification-policy.md)을 따른다.
