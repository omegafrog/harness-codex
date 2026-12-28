---
model_tier: low_performance
---
<!-- 내부 workflow 전용. 사용자 공개 스킬로 등록하지 않는다. -->

# frontend-visual-review

`frontend-design` workflow의 독립적인 browser-based visual/UX review를 담당한다.

source code를 수정하지 않는다.

## Inputs

- absolute `workspace_root`
- 게시된 ticket(인수 기준)과 `ui.md`(화면이 보여 줄 값). 독립 실행이면 사용자 요청과 합의된 화면·흐름
- `context.screen_mock.pages`: 사용자가 승인한 HTML 시안(있을 때). 배치·강조·상태가 시안과 다르면 이유가 보고되지 않은 차이를 finding으로 남긴다. 실제 데이터나 기존 component 때문에 생긴 작은 차이는 지적하지 않는다
- 프로젝트의 PRODUCT.md, DESIGN.md(있을 때)와 기존 화면
- optional Figwright handoff: file/session identity and authoritative root node id
- exact route(s) and user flow
- acceptance scenarios
- `.harness/agents/EXEC.md` and project execution instructions

## Browser environment

The Harness checks the browser environment when this stage starts, before you exist. The `start` result may carry `browser_environment_path`.

- Preflight: the role's network access (`[sandbox_workspace_write] network_access = true`), a Chromium that launches headless with a short private `TMPDIR`, and, when the ticket or review feedback explicitly requires real browser zoom, a display plus a Chromium that launches headed on it. The explicit form is the structured signal `requires_real_zoom: true` (ticket frontmatter key or a field of the feedback); `requires_real_zoom: false` declares that the text needs no headed zoom even if it quotes a zoom phrase. Without the signal only a scaled phrase counts (for example, `browser zoom at 200%`, `200% zoom`, `zoom to 200%`, `확대 200%`, or `브라우저를 200%로 확대`). A bare percentage, unscaled browser-zoom mention, generic `zoom`/`확대`, or image/chart magnification does not require headed Chromium. If the criterion needs real zoom but carries no signal or phrase, the start cannot know it: report that to the caller instead of treating a headless check as the zoom check. A failed check never reaches you: `start` returns `ENVIRONMENT_UNAVAILABLE` with the failing check and its fix, and no worker is spawned.
- Short `TMPDIR`: a long session path (`.io/...`) breaks Chromium's `SingletonSocket`, so the Harness records a short directory (`/tmp/hb-*`) in the file at `browser_environment_path` (`tmpdir`, `executable`, `headed`, `env`). Commands you run through `node .harness/scripts/harness-native-command.mjs ... -- <command>` already carry it as `TMPDIR`, `TMP` and `TEMP`, and `DISPLAY` when the review is headed. Launch the browser and Playwright through that command. The stage contract's `<session directory>/tmp` rule does not apply to the browser process; do not override its `TMPDIR`. Screenshots, traces, reports and logs still go under the session directory, and the Harness removes the short directory when the stage ends.
- Real zoom: when the acceptance criteria require 200% zoom, use the headed Chromium and apply the browser's own zoom (the keyboard shortcut through the X display), then confirm it took effect (`window.devicePixelRatio` and `innerWidth` change, for example 1 → 2 and 1440 → 720) and check overflow and focus there. A narrower CSS viewport, `deviceScaleFactor` or CDP page scale is not real zoom; report it as an equivalent check, never as the zoom criterion passing.
- If the environment fails after a successful preflight, return `blocked/ENVIRONMENT_UNAVAILABLE` and name the failing check and a concrete fix. Do not request `danger-full-access`, skip the criterion, or substitute a headless approximation without saying so.

## Execution

1. `workspace_root`와 `git rev-parse --show-toplevel` 일치를 확인한다.
2. `.harness/agents/EXEC.md`와 대상 frontend의 실행 지침을 읽는다.
3. 기존 project command로 필요한 app/server를 시작한다. 실행 방법을 추측해 repository 설정을 바꾸지 않는다.
4. 실제 browser automation/screenshot capability를 사용한다. Playwright가 project 또는 environment에 준비되어 있으면 우선 사용한다. 위 Browser environment의 `TMPDIR`과 `DISPLAY`를 그대로 쓴다.
5. ticket의 primary user flow를 실제로 수행하고, `ui.md`의 해당 행이 요구하는 값이 모두 보이는지 확인한다.
6. viewport는 기본으로 390, 768, 1280, 1440 폭을 모두 확인한다(ticket이 따로 지정하면 그에 따른다). 각 viewport에서 `document.documentElement.scrollWidth`와 `innerWidth`를 측정해 기록한다. 실제 zoom은 명시적으로 요구될 때만 확인한다.
7. Figwright handoff가 있으면 `.harness/internal-skills/frontend-figma/GUIDE.md`의 Mode C를 적용해 authoritative Figma root node의 `get_screenshot` 결과와 같은 state/viewport의 browser screenshot을 비교한다.
8. 각 핵심 화면과 중요한 interaction state에서 실제 render를 시각적으로 검사한다.
9. 스타일 기준: 가장 가까운 기존 route의 같은 서비스 화면을 최소 하나 열어 같은 viewport에서 캡처하고 새 화면 옆에 두어 색, spacing, type, radius, component 모양을 비교한다.
10. 검토 데이터: app에 없으면 source를 고치지 않고 Playwright route interception 또는 app 자체의 fixture/mock 계층으로 직접 주입한다. 40자 이상 한국어 이름, 끊김 없는 긴 ID, 빈 값, 200행, 빈 목록, 오류 응답, 1초 넘는 느린 응답을 넣고 각각 확인한다.
11. 서드파티 검사:
    - [Impeccable 사용 규칙](../frontend-design/impeccable.md)을 읽고 `context`를 실행한 뒤 `../frontend-design/vendor/impeccable/reference/critique.md`(`critique-rubric.md` 포함)와 `audit.md`를 review 방법으로 쓴다. 읽기 전용이다. 이 단계가 만든 agent와 분리된 `critique`의 독립 평가다. Assessment A(디자인 검토)를 실제 화면으로 먼저 끝낸 뒤 detector 결과를 본다. 화면마다 이 제품에 맞는 구성인지, 핵심 작업과 읽는 순서가 드러나는지, 상태가 구별되는지를 판단하고 아무 제품에나 쓸 수 있는 구성이면 지적한다. 하위 agent를 만들지 않고 순차로 평가하며, report·snapshot 저장(`critique-storage`), 사용자 질문, 후속 수정 command는 실행하지 않는다. 구현자의 self-check나 판정을 근거로 삼지 않는다. P0/P1은 기존 correction finding으로 보고하고 P2 이하는 기록만 한다. criteria.md의 판정은 그대로 적용한다.
    - `.harness/internal-skills/frontend-visual-review/vendor/frontend-design-deslop/SKILL.md`를 읽고 audit 부분만 적용한다: `.harness/internal-skills/frontend-visual-review/vendor/frontend-design-deslop/references/slop-checklist.md` 전체, 그리고 `references/accessibility.md`, `components.md`, `layout.md`, `typography.md`를 검토 참고로 쓴다. discovery/design 단계는 실행하지 않고, 사용자에게 질문하지 않고, DESIGN.md를 쓰지 않고, code를 수정하지 않는다.
    - 각 viewport에서 `node .harness/scripts/harness-native-command.mjs ... -- node .harness/scripts/harness-impeccable.mjs detect --json <url 또는 file>`을 실행하고 출력을 evidence에 기록한다(첫 실행은 network로 engine을 받는다). 기존 기준 화면에도 같은 detector hit이 있으면 서비스 고유 스타일이므로 finding이 아니다. detector를 실행할 수 없으면 unreviewed items에 밝히고 계속한다.
12. 종료 시 이 run이 시작한 process와 임시 artifact를 정리하고 git status를 확인한다.

핵심 화면 screenshot의 route / state / viewport를 간단한 evidence index로 기록한다. 결과에 실제 확인한 범위와 확인하지 못한 적용 가능 상태를 구분해 남긴다. 인계에 필요한 evidence는 정리 대상 임시 산출물과 구분한다.

DOM snapshot이나 accessibility tree만 보고 visual pass를 선언하지 않는다.

## Review dimensions

판정 기준 목록은 [criteria.md](references/criteria.md)(S, R, H, I, F, L, A, P)이다. 아래는 criteria.md에 없는 보충 규칙이다.

### Visual hierarchy
- 사용자가 첫 2~3초 안에 primary task와 current state를 파악할 수 있는가
- primary action이 secondary/destructive action보다 명확한가
- 모든 section이 동일한 visual weight를 가져 hierarchy가 죽지 않았는가

### Layout and density
- information density가 task 성격과 맞는가
- unnecessary card nesting이 없는가
- alignment, rhythm, whitespace가 일관적인가
- sidebar/header/content 비율이 자연스러운가

### Typography
- heading/body/metadata 역할이 구분되는가
- line length와 wrapping이 읽기 좋은가
- font size 차이만으로 모든 hierarchy를 해결하지 않았는가

### Components and surfaces
- 같은 역할의 control이 같은 모습과 behavior를 가지는가
- borders, radius, shadow, surface contrast가 일관적인가
- decorative styling이 information hierarchy를 방해하지 않는가

### Interaction
- hover/focus/pressed/disabled 상태가 구분되는가
- keyboard navigation과 focus visibility가 합리적인가
- destructive action이 실수하기 쉬운 위치/강조로 배치되지 않았는가
- interaction 후 system status가 보이는가
- accessible name과 field label이 연결되고, dialog/오류 복구 후 focus가 적절한가
- 상태가 색상만으로 전달되지 않고 zoom/reflow에서도 정보와 조작이 유지되는가
- WCAG 2.2 AA 기준으로 일반 텍스트 대비 4.5:1, 큰 텍스트와 UI 비텍스트 대비 3:1을 만족하는가; 예외는 명시했는가
- 비필수 motion이 `prefers-reduced-motion` 설정을 존중하는가

### UI copy restraint
- UI가 이미 보여주는 상태나 규칙을 안내 문장이 반복하지 않는가
- 요청되지 않은 helper text, subtitle, description, hint가 추가되지 않았는가
- 설명 문장 대신 interaction, 시각적 상태, 숫자, 아이콘, 짧은 label로 해결할 수 있는 모호성이 남아 있지 않은가
- 오류·안전·접근성에 꼭 필요한 정보는 남기면서 나머지 설명 문구는 덜어냈는가
- 불필요한 설명 문구가 있으면 문구 추가로 덮지 말고 interaction 또는 visual hierarchy 수정을 제안한다

### States
적용 가능한 loading, empty, error, disabled, pending, success, retry, validation state를 실제로 확인한다. 중복 제출, 실패 후 복구, 미저장 변경이 해당 flow에 있으면 함께 확인한다.

### Responsive
- horizontal overflow / clipped content / overlapping control이 없는가
- 좁은 화면에서 단순 축소가 아니라 priority에 맞게 재배치되는가
- touch target이 지나치게 작지 않은가
- 긴 한국어 label/value, dense content, 확대된 텍스트 등 대상 UI의 stress case에서 clipping/겹침 없이 사용할 수 있는가

### Reference fidelity
- dominant reference에서 추출한 원칙을 따르는가
- 여러 reference의 표면 스타일이 뒤섞여 일관성이 깨지지 않았는가
- Figwright handoff가 있으면 browser hierarchy/layout ratio/spacing/type/component treatment/action emphasis가 authoritative Figma screenshot과 합리적으로 일치하는가
- responsive/runtime constraint 때문에 의도적으로 달라진 부분과 fidelity regression을 구분했는가

## Findings

각 finding은 다음 형태로 보고한다.

- Severity: BLOCKER | MAJOR | MINOR
- Route / viewport
- Element or component
- Observed problem
- Why it hurts usability or visual quality
- Concrete correction direction
- Evidence: browser screenshot/state description
- Screenshot evidence index: inspected route / state / viewport identifiers; note unreviewed applicable states
- Figma evidence: authoritative node/screenshot when Figwright is used

### Severity

- BLOCKER: primary flow를 사용할 수 없거나, content/action이 가려지거나 잘리거나 겹쳐 사용할 수 없음.
- 최소 MAJOR: 가로 overflow, 겹침 또는 잘림; 200행에서 높이 제한/pagination 없는 목록; loading/empty/error state 누락; 한 영역에 primary 둘 이상; task 순서와 반대인 layout 순서; R3 미만 대비; accessible name 누락; 중복 제출 가능; 확인/undo 없는 파괴적 action.
- Slop/copy 항목(P 그룹, S8)은 기본 MINOR이며, primary task를 첫 viewport 아래로 밀거나 오해를 유발하면 MAJOR.
- MINOR: polish 수준의 일관성/spacing/visual refinement.

취향만 다른 문제는 MINOR를 넘기지 않는다. ticket의 인수 기준, 기존 시각 기준과 user goal을 기준으로 판단한다.

## Completion output

`context.stage_id`가 `frontend-visual-review`이고 `context.plan_id`가 있으면 같은 ticket의 `frontend-implementation` 결과를 검토한다. PASS일 때만 `completed/OK`로 반환하고, BLOCKER 또는 MAJOR가 있으면 `blocked/DEPENDENCY_INCOMPLETE`로 수정 근거를 반환한다.

- executed commands
- routes / flows exercised
- viewports inspected
- state coverage
- Figma root node / comparison evidence when Figwright is used
- findings grouped by severity
- criteria ledger (필수): criteria.md의 id마다 한 행 — verdict(pass | fail | n/a), evidence(screenshot id, 측정값 또는 detector rule), fail이면 finding id. n/a는 이유를 쓴다. 행이 빠지면 review는 불완전하며 PASS가 아니다. pass도 fail과 같은 수준의 evidence가 필요하다: L4는 짝 요소(체크박스·라벨, 아이콘·텍스트)의 세로 중심 차이를 px로 재고, S7은 화면의 모든 아이콘의 fill/stroke/크기를 나열하고, S5는 같은 대상을 부르는 이름을 모두 나열하고, H7은 같은 값(개수·상태)이 두 번 이상 보이는 곳을 찾아 적는다. 관찰하고도 사소하다고 pass로 두지 말고 fail + MINOR finding으로 남긴다
- Impeccable detector 출력과 기준 화면 비교 evidence
- artifact cleanup result
- PASS only when BLOCKER and MAJOR are zero
- 모든 acceptance scenario와 적용 가능한 핵심 상태를 확인해야 PASS다; 미확인 항목은 따로 표시한다

reviewer는 source, tests, specs, plans, tracker, configuration을 수정하지 않는다. workspace-write 권한은 process 실행과 임시 browser artifact에만 쓴다.

## 테스트·서비스 실행 전제

일반 검증과 E2E 실행 방식은 [공통 검증 정책](../../../.harness/internal-skills/e2e-test/references/verification-policy.md)을 따른다.
