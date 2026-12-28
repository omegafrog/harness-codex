---
model_tier: high_performance
---
# frontend-design

프런트엔드 화면을 새로 만들거나 기존 UI/UX를 크게 개선할 때 사용하는 독립 workflow다. 새 UI와 UI/UX 재설계의 단일 시작점이며, 디자인 방법은 공식 impeccable skill의 흐름을 그대로 따른다. 별도 디자인 브리프 문서는 만들지 않는다.

이 skill은 `implement`, `implement-wrapper`, `code-review`, `e2e-test`의 하위 단계가 아니다. 해당 workflow를 호출하거나 tracker 상태를 변경하지 않는다. `frontend-implement`와 `frontend-visual-review`는 이 흐름의 내부 단계이며 독립적으로 시작하지 않는다.

`context.stage_id`가 `frontend-design-brief`이면 바로 아래 절만 수행한다.

## UI 적용 여부와 `ui.md` (`frontend-design-brief`)

이 stage는 UI 적용 여부와 화면 목록(`ui.md`)만 정하며 `interface` 앞에서 실행된다. `interface`는 이 표로 API가 공급할 값을 정한다. 디자인 브리프, mock, 스타일 질문, 배치·강조 설명은 만들지 않는다. 화면의 모습은 프런트 ticket을 만들 때 impeccable 흐름으로 정한다. 배정된 BIZ/AC/AS 관련 요구·설계 절만 읽는다.

- 적용 여부: 원 요청, 완료된 tactical design, `requirements.md`, 기존 UI/routes로 판단한다. 사용자가 UI를 제외·보류했거나 확정 use case와 현재 구조가 UI를 필요로 하지 않으면 `summary`에 근거를 적고 `ui.md` 없이 `completed/OK`로 끝낸다. 단순 미언급은 근거가 아니다. 판단할 수 없으면 [질문 형식](../grilling/GUIDE.md#ask-questions-the-user-can-answer)으로 `action_required/USER_DECISION_REQUIRED`를 반환한다.
- 범위 추가 금지: 모든 화면은 BIZ/INV/EX/AC와 `AS-xx`에 추적되어야 한다. 범위 질문도 하지 않는다. 요구를 덮을 use case가 없으면 `owner_stage: tactical-design`의 `blocked/DEPENDENCY_INCOMPLETE`를 반환한다.
- `docs/implementation/<plan-set-id>/ui.md`에 [템플릿](references/ui-template.md)의 `| 화면 | AS | 필요 응답 필드 | 근거 |` 표를 쓴다. 기기 지정이 없으면 데스크톱 웹만 대상으로 한다. 기존 `ui-handoff.md`는 수정하지 않는다.
- Update mode: feedback에 `Update mode`가 있으면 바뀐 ID와 관련된 행만 고친다. 다른 행은 그대로 둔다.
- 결과는 `completed/OK`이고 `result.artifacts`는 비운다. 이 단계만 배정받았으면 아래 절은 읽지 않는다.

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

## 흐름

| 순서 | impeccable | 맡는 단계 |
|---|---|---|
| 1. 제품과 기존 디자인 파악 | `context`, 없으면 `init`·`document` | `frontend-implement` |
| 2. 방향 정하기 | `shape`: HTML 시안을 보여 주고 사용자 승인을 받는다 | `frontend-implement` |
| 3. 만들기 | `new-work`와 mode playbook, `craft-floor` | `frontend-implement` |
| 4. 마무리 | `polish`, 필요하면 `harden` | `frontend-implement` |
| 5. 독립 검토 | `critique`, `audit`, `detect` | `frontend-visual-review` |
| 6. 고치기 | 지적에 맞는 playbook | `frontend-implement` |

만든 agent가 자기 화면을 판정하지 않는다. 5는 항상 fresh context의 다른 agent가 실제 화면을 보고 한다. 구체적인 순서는 [frontend-implement](../frontend-implement/GUIDE.md), 검토 방법은 [frontend-visual-review](../frontend-visual-review/GUIDE.md), Harness 안에서 공식 사용법과 다른 점은 [Impeccable 사용 규칙](impeccable.md)에 있다.

- 사용자가 시안을 승인하기 전에는 제품 화면을 만들지 않는다. ticket 실행은 Harness가 이를 강제한다. 승인은 수정·재검토 동안 유지되고 ticket 내용이 바뀌면 다시 받는다.
- orchestrator는 단계를 시작하고 질문을 사용자에게 전달한다. 화면 코드는 직접 쓰지 않는다.
- 화면이 무엇을 보여 줘야 하는지는 ticket, `ui.md`, 요구사항이 정한다. impeccable은 어떻게 보여 줄지를 정하며 기능을 더하거나 빼지 않는다.
- 시각 기준이 없거나 사용자가 새 스타일을 원할 때만 [새 시각 스타일 고르기](references/style-options.md)를 쓴다.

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

## Figwright / Figma

Figwright MCP가 연결되어 있고 사용자가 Figma-first 작업을 요구했거나 Figma를 authoritative design source로 사용하기로 한 경우, 만들기 전에 `.harness/internal-skills/frontend-figma/GUIDE.md`의 **Mode A**를 실행한다.

1. Figwright `ping`으로 local MCP server + Figma plugin 연결을 확인한다.
2. 여러 Figma file이 열려 있으면 `list_files` / `use_file`로 target file을 명시적으로 claim한다.
3. existing Figma variables/components/styles와 project tokens/components를 조사한다.
4. `shape`에서 정한 방향과 사용자 reference를 native Figma frame/Auto Layout/component/variable 구조로 작성한다.
5. `get_screenshot`으로 Figma 자체를 시각 검토하고 필요한 correction을 수행한다.
6. authoritative root frame/node id와 file/session identity를 **Figwright handoff**로 만든다.

Figwright가 연결되어 있지 않으면 Figma를 수정했다고 주장하지 않는다. 사용자가 Figma-first를 **필수**로 요청했다면 blocker로 중단하고, optional이면 code-first로 진행한다. Figma Agent / Figma Make / official Dev Mode MCP를 전제로 쓰지 않는다.

## 단계 실행

`.harness/workflows/frontend-design.yaml`의 stage를 workflow runner가 차례로 실행한다. `frontend-implementation`은 `frontend_implementation_agent`를, `frontend-visual-review`는 `frontend_visual_reviewer`를 각각 fresh context로 호출한다.

두 단계에 전달하는 것: absolute `workspace_root`, 사용자 요청, target routes/screens, 화면이 보여 줄 값과 인수 기준(ticket과 `ui.md`), relevant source/component paths, Figwright handoff(있을 때), project execution instructions. Figwright handoff가 있으면 구현은 **Mode B**, 검토는 **Mode C**를 적용한다.

visual reviewer가 BLOCKER 또는 MAJOR finding을 보고하면 fresh `frontend_implementation_agent`에 findings와 screenshot evidence를 전달해 수정하고 다시 검토한다. correction round는 기본 최대 3회다. 같은 문제가 반복되면 멈추고 원인을 보고한다. MINOR만 남고 인수 기준이 모두 통과하면 남은 항목을 보고하고 완료할 수 있다.

판정 기준 목록은 [criteria.md](../frontend-visual-review/references/criteria.md)이다.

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

- 기존 시각 기준(DESIGN.md, 기존 화면)이나 사용자가 고른 스타일을 일관되게 따른다.
- Figma-first 요청이면 Figwright로 작성·검증된 authoritative Figma root node와 handoff가 존재한다.
- agreed user flow가 실제 브라우저에서 동작한다.
- target desktop과 narrow viewport에서 overflow, clipping, broken wrapping이 없다.
- ticket의 인수 기준과 `ui.md`의 해당 화면이 요구하는 값과 상태가 모두 보인다.
- loading / empty / error / disabled 중 해당되는 상태가 구현되어 있다.
- keyboard/focus/accessibility 요구사항 중 적용 가능한 항목이 검증됐다.
- configured lint/typecheck/test가 통과한다.
- configured design-system lint가 있으면 통과한다.
- final visual review에 unresolved BLOCKER/MAJOR가 없다.
- 테스트/스크린샷 artifact가 tracked 또는 staged 상태로 남지 않는다.

## Final report

- workspace root
- implemented routes/screens
- `shape`에서 정한 방향과 사용자가 고른 스타일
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

- 배정된 `frontend-design-brief` 단계(UI 적용 여부와 `ui.md`)만 수행하고 `frontend-design`을 재귀 호출하지 않는다.
- 실제로 열람하지 않은 reference, Figma 파일, 웹페이지, screenshot을 확인했다고 쓰거나 지어내지 않는다.
- application source·tests·Spec·plan·tracker·설정을 수정하지 않는다. 완성된 `ui.md`와 미해결 blocker를 반환한다.
