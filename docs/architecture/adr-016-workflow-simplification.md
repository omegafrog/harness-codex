# ADR-016: Workflow 간소화 — 단일 호출, writer 제거, stage·문서 통합, 구조화 요구사항, 경계 검사

다른 하네스 조사에서 가져온 구조를 D3~D15에 반영했다.
- 1차 조사(D3~D8): spec-kit, Kiro, BMAD, LangGraph, OpenHands, SWE-agent, MetaGPT, Anthropic 하네스 글 두 편
- 2차 조사(D9~D15): OpenAI Harness engineering, Martin Fowler, Cognition, 12-Factor Agents, Roo Code, Temporal, Task Master, Aider, Agentless

상태: 승인(사용자 2026-12-07), 단계별 구현

## 배경

2026-12-07 E2E 두 번(Codex run b, Claude Haiku)에서 확인한 규모와 결함:

- 설계~티켓 stage 18개. Codex run b는 16개 stage를 44회 실행했고 378분이 걸렸다. 그중 약 90분은 하네스 결함으로 멈춘 시간이다.
- handback은 모두 붙어 있는 stage 사이에서 났다(domain-model↔application-service, context-boundary↔tactical-data, tactical-api↔tactical-data·to-ticket).
- 문서 writer 흐름(draft-ready → bind-writer → compose → write-documents)에서 결함 8·14·15가 났다.
- 오케스트레이터 호출이 provider별로 갈라져 있다. Codex는 `launch`·`answer` 명령, Claude는 Agent 프롬프트 첫 줄을 hook이 해석한다. Claude 결함(fcd628a8)이 이 갈림에서 났다.
- gate 파일 4개(약 167KB)가 Markdown을 각자 파싱한다. run b 6번 결함(같은 BIZ 할당을 gate마다 다르게 판정)이 이 중복 파싱에서 났다.

ADR-015의 "새 stage·상태 값 추가 금지"는 유지한다. 이 ADR은 stage와 명령을 **줄이는** 변경이다.

## 결정

### D1. 오케스트레이터 호출은 `next`와 `reply` 두 개

- `node .harness/scripts/harness.mjs next`: 현재 workflow를 읽고 할 일 하나를 돌려준다. 돌아온 작업자 결과가 있으면 먼저 처리한다(기존 finish와 gate).
  - `spawn`: `{ execution_id, subagent_type, model, effort, prompt }`. 러너가 실행 준비·시작을 이미 마쳤고, 작업 지시서도 써 두었다. `prompt`는 `harness-execution: <execution_id>` 한 줄이다.
  - `ask`: 사용자에게 보여 줄 질문 또는 승인 요청(한국어 요약, 산출물 경로 포함).
  - `wait`: 작업자가 아직 실행 중이다.
  - `recover`: `{ code, why, next }`. 러너가 스스로 복구하지 못한 경우다.
  - `done`: 끝났다.
- `node .harness/scripts/harness.mjs reply --text '<원문>' (--intent approve|recommended | --choices JSON)`: 답을 기록하고 `next`와 같은 형식으로 돌려준다. 답의 의미는 오케스트레이터가 판단해 intent로 선언한다(러너는 문구를 해석하지 않는다).
- 작업자 바인딩은 `harness-execution: <id>` 토큰 하나로 한다. Claude는 SubagentStart hook이 토큰을 읽어 바인딩한다. hook은 stage를 launch하지 않는다. Codex는 rollout의 첫 사용자 메시지에 든 토큰으로 thread를 찾는다. 오케스트레이터는 `bind`를 실행하지 않는다.
- provider별 차이는 spawn을 실제로 하는 방법 하나만 남는다.
- 호환: `launch`, `answer`, 그리고 Claude의 `harness-stage:` 프롬프트는 한 릴리스 동안 그대로 동작한다. 오케스트레이터 문서는 `next`/`reply`만 가르친다.

### D2. stage_document_writer 제거

- 작업자가 자기 소유 문서를 대상 경로에 직접 쓴다. 쓰기 가드는 stage 소유 경로만 허용한다.
- `finish`가 실행 시작 이후 바뀐 파일을 소유권과 대조한다. 소유하지 않은 변경은 같은 작업자에게 gate 거부로 돌려준다(현재 `stage_document_ownership_check`와 같은 처리).
- draft 디렉터리, `draft-ready`·`bind-writer`·`write-documents`, writer 에이전트 프로필을 없앤다. 옛 명령은 `next`로 안내하는 오류를 낸다.
- 작성자와 검토자를 분리하는 역할은 기존 독립 리뷰어가 맡는다.

### D3. 설계 stage 18개 → 6개

| 새 stage | 합치는 기존 stage | 사용자 접점 |
|---|---|---|
| `discover` | stakeholder-analysis (2026-12-30 변경: 토의와 사용자 결정에서 끝난다) | 질문 |
| `requirements` | subdomain-candidates, ubiquitous-language, requirements-fix, bounded-context (2026-12-30 변경: 이벤트 그림과 서브도메인 분류는 없앴다) | 질문, 요구사항 승인 |
| `tactical-design` | domain-model, aggregate-design, application-service, context-boundary | 없음 |
| `interface` | tactical-technology, tactical-api, tactical-data (UI는 앞선 `frontend-design-brief`가 소유; 2026-12-28 변경) | 설계 확정 승인 |
| `to-ticket` | to-ticket, tracker-publish | 발행 확인 |
| `tactical-code` | 그대로 | — |

- 통합 stage의 GUIDE는 기존 GUIDE들을 순서대로 절로 묶는다. 각 절 끝에서 작업자가 자기 검사 명령을 실행한다. 이 검사는 지금 stage별 gate가 하던 검사이며, 이제 작업자 안의 루프가 된다.
- 통합 stage는 어느 절에서든 질문(USER_DECISION_REQUIRED)을 낼 수 있다. 답을 받은 뒤 재실행은 같은 stage를 이어서 진행한다. 이미 쓴 문서가 입력이다.
- 통합 stage 사이의 handback은 남는다. 다만 같은 stage 안의 왕복은 사라지므로, ADR-015의 쌍별 수렴 규칙은 stage 쌍이 줄어든 만큼만 적용된다.
- 재개 규칙(LangGraph `interrupt`/`resume`과 같은 모델): 재개된 stage는 처음부터 실행한다. 이미 답한 질문과 답은 입력으로 받는다. 이미 답한 질문 id나 같은 대상을 다시 묻는 질문은 러너가 구조적으로 거부한다(질문 대상 id 비교, 문구 비교 아님).
- 문서도 줄인다. 설계 산출물은 `requirements.json`(D5)과 그 생성본 `requirements.md`, 그리고 `design.md`(전술 설계와 인터페이스: 모델, Aggregate, AS, API, data, UI 필드), 티켓이다. 기존 `CONTEXT.md`·`CONTEXT-MAP.md`·`tactical-design.md`·`api.md`·`ui.md`의 내용은 `design.md`의 절이 된다. 기존 파일은 읽기 호환으로만 남긴다.
- 이전(소비자 호환):
  - 저장된 state에 옛 stage id가 있으면 새 id로 읽는다.
  - 새 stage는 구성 stage가 모두 completed일 때만 completed다.
  - 하나라도 남았으면 새 stage를 처음부터 실행하고, 이미 있는 문서를 입력으로 준다.
  - 승인 기록(requirements, design)은 유지한다.

### D4. 경계 검사기 하나와 결과 세 종류

- 문서 표를 구조 모델로 읽는 파서는 하나만 둔다. 추적성 규칙(BIZ↔BC↔AS↔API↔UI 필드, 호출 주체, 전달 방식)은 데이터 표로 선언한다.
- 전체 검사는 `requirements`, `tactical-design`, `interface`의 finish에서만 돌린다. 절 단위 검사는 D3의 작업자 자기 검사가 맡는다.
- 오케스트레이터가 받는 실패는 c3990cde의 세 분류(`worker_return`, `runner_recover`, `user_decision`)뿐이다. 세부 코드는 작업자 반환과 로그에만 남는다.
- 검사기는 D5의 `requirements.json`과 `design.md`의 표를 입력으로 받는다. 구조 모델 파서는 하나다.
- state는 이벤트 로그의 투영이다(ADR-015 2단계 마무리, OpenHands V1의 이벤트 소싱과 같은 방식). `state.json`은 `events.jsonl` 재생 결과로만 쓴다. provider transcript는 "작업자가 끝났는가"를 확인하는 데만 쓴다.

### D5. 요구사항은 `requirements.json`, 완료는 `passes`

- BIZ 항목을 `docs/specs/<plan-set-id>/requirements.json`에 구조로 둔다. 필드: `id`, `actor`, `trigger`, `response`, `exceptions[]`, `done_when[]`, `context`, `passes`. 이 구조는 Kiro EARS의 WHEN/THEN/SHALL을 필드로 나눈 것이다.
- `requirements.md`는 이 파일에서 생성한 읽기용 문서이고, 직접 수정하지 않는다.
- 업무별 읽기 문서 `docs/specs/<plan-set-id>/biz/`(`BIZ-nn.md`, `README.md`)도 Harness 생성본이다. `requirements`·`tactical-design`·`interface` 완료 커밋이 함께 갱신하고, `node .harness/scripts/harness-biz-view.mjs --plan-set-id <id>`로 다시 만든다. 직접 수정하지 않는다.
- 근거: Anthropic 장기 실행 하네스는 모델이 Markdown보다 JSON을 덜 함부로 고친다는 이유로 기능 목록을 JSON으로 둔다.
- `passes`는 처음에 모두 `false`다. 쓰기 가드는 `tactical-code`와 `e2e-test` 작업자에게만 이 필드의 변경을 허용하고, 다른 필드는 바꾸지 못하게 한다. 항목을 지우는 것도 막는다.
- 티켓은 `tactical-code` 실행이 completed/OK이고 그 커밋이 HEAD에 있거나(요구사항이 개정됐으면 최신 개정 기준), 연결된 BIZ id가 모두 `passes: true`이면 완료다.
- 기존 `requirements.md`만 있는 소비자는 첫 `requirements` 실행 때 JSON으로 옮긴다. 옮기기 전까지는 기존 검사 경로를 쓴다.

### D6. 쓰는 순간 검사

- SWE-agent ACI처럼, 쓰기 가드가 소유 문서(`requirements.json`, `design.md`)의 쓰기를 받을 때 구조를 바로 검사한다. 대상은 JSON 스키마, 표 열, id 참조 형식이다. 틀리면 그 쓰기를 거부하고 한 줄 오류를 돌려준다.
- 문서 사이 추적성 같은 전체 검사는 D4대로 stage 경계에서만 돌린다.

### D7. 오케스트레이터는 매 턴 새 세션

- D1 뒤로 오케스트레이터가 알아야 할 것은 `next` 출력뿐이다. 따라서 사용자 답 하나를 처리할 때마다 오케스트레이터를 새 세션으로 시작할 수 있다. 이전 세션을 resume하지 않는다.
- 근거: Anthropic 장기 실행 하네스는 압축만으로는 부족하다고 보고, 새 세션과 지속 산출물로 이어간다.
- `next`는 직전 사용자 대화 요약(마지막 질문, 받은 답, 처리 의도)을 함께 준다. 오케스트레이터는 이 요약 외에 다른 맥락을 기억할 필요가 없다.
- 하네스 진입점(`harness-claude-orchestrator.mjs`, Codex 진입 안내)은 기본으로 새 세션을 쓴다.

### D8. 구성요소 필요성 측정

- D1~D7의 각 단계를 마칠 때마다 고정 eval과 소비자 E2E로 전후를 비교한다. 비교 항목은 stage 실행 횟수, 경과 시간, 토큰, 하네스 결함 수다.
- 리뷰어, reopen 상한, 승인 지점은 하나씩 끄고 측정해 본다. 효과가 없으면 제거한다.
- 새 모델이 기본 바인딩이 되면 이 측정을 다시 한다. 근거: Anthropic 3-에이전트 하네스는 한 번에 크게 줄인 시도가 원래 성능을 못 냈고, 구성요소를 하나씩 빼서 꼭 필요한 것을 찾았다.

### D9. 오케스트레이터 도구 잠금

- 근거: Roo Code Orchestrator는 파일을 읽고 쓰거나 명령을 실행하지 못한다. 12-Factor Agents의 "제어 흐름은 애플리케이션이 소유한다"도 같은 방향이다.
- 오케스트레이터 세션에서 PreToolUse 가드는 세 가지만 허용한다: `harness.mjs next`, `harness.mjs reply`, 직전 `next`가 지정한 spawn(같은 subagent_type과 prompt).
- 그 밖의 도구 호출은 "run `node .harness/scripts/harness.mjs next`" 한 줄과 함께 거부한다.
- 사용자에게 질문하는 도구는 막지 않는다.
- Harness 원본 checkout에서는 사용자가 활성 workflow와 별도로 Harness를 직접 수정할 수 있으므로 이 도구 잠금을 적용하지 않는다. 설치된 소비자 workflow에는 계속 적용한다.

### D10. 작업자 재시도는 러너 소유

- 근거: Temporal에서는 activity 재시도를 플랫폼이 처리하고, workflow는 최종 결과만 본다.
- API 오류, 작업자 무응답, 결과 없는 종료가 나면 `next`는 같은 stage의 재spawn만 돌려준다.
- 재시도 상한(`MAX_WORKER_REPAIRS`)을 넘었을 때만 `recover`를 낸다.
- `WORKER_API_ERROR`, `DISPATCH_AGAIN` 같은 세부 코드는 오케스트레이터에게 보이지 않는다.

### D11. 모든 검사 오류는 고치는 방법을 담는다

- 근거: OpenAI는 lint 오류 메시지에 고치는 방법을 넣는다. Martin Fowler는 이를 "positive kind of prompt injection"이라고 부른다.
- 모든 gate와 D6 쓰기 검사의 오류는 `{ code, why, fix }`를 갖는다. `fix`는 실행할 명령이나 고칠 위치(파일·표·id)다.
- 테스트가 오류 생성 지점을 모두 훑어 `fix`가 비어 있지 않은지 강제한다.

### D12. 규칙 문서는 지도

- 근거: OpenAI는 거대한 AGENTS.md가 실패했다고 보고한다. 컨텍스트를 밀어내고, 낡고, 검증하기 어려웠다. 대안은 "map, not a manual"이다.
- `enforcement.md`(현재 100KB)를 100줄 이하 색인으로 줄인다.
- 규칙 → 검사 코드 → 테스트 이름 표는 테스트 메타데이터에서 생성한다. CI 검사가 색인과 실제 테스트가 맞는지 확인한다.

### D13. 통제 장치 분류와 결정적 검사 우선

- 근거: Martin Fowler는 guide와 sensor를 나누고, 각각을 computational과 inferential로 다시 나눈다. 결정적 검사는 싸고 일정하다.
- 모든 리뷰어와 gate를 이 2×2 표로 분류한다.
- D5·D6의 구조 검사로 대체할 수 있는 LLM 리뷰 항목은 결정적 검사로 옮긴다.
- LLM 리뷰에는 구조 검사가 잡지 못하는 의도 오해, 과잉 설계, 누락 기능만 남긴다. 효과는 D8로 측정한다.

### D14. 티켓은 `tickets.json` 의존성 그래프

- 근거: Claude Task Master는 `tasks.json`의 의존성으로 다음 작업을 고른다. Anthropic 장기 실행 하네스는 세션당 기능 하나만 처리한다.
- to-ticket은 `tickets.json`을 쓴다. 필드는 `id`, `biz_ids[]`, `depends_on[]`, `done_when[]`이다.
- tracker 이슈는 `tickets.json`에서 생성한다.
- tactical-code는 `next`가 고른 티켓 하나씩 실행한다. 티켓 완료는 D5의 기준(구현 커밋 또는 `passes`)으로 판정한다.

### D15. stage별 모델 등급

- 근거: Aider의 architect/editor 결과(강한 계획 모델 + 싼 편집 모델이 더 싸고 강했다)와 Anthropic 3-에이전트 하네스의 planner 의존 결과다.
- D3의 새 stage에 `model_tier`를 정한다.
  - `discover`, `requirements`, `tactical-design`은 강한 등급이다.
  - `interface`, `to-ticket`은 중간 등급이다.
  - `tactical-code` 편집은 싼 등급이다.
- 전부 같은 작은 모델로 돌리는 E2E는 하한선 측정용으로만 쓴다.

### 원칙: 쓰기는 한 흐름

- 근거: Cognition의 "Don't build multi-agents"와 그 후속 글은 여러 에이전트가 기여하더라도 쓰기는 한 흐름에서 해야 한다고 본다.
- 문서 묶음 하나를 쓰는 작업자는 하나다. 리뷰어는 읽기만 한다.
- D2(별도 writer 제거)와 D3(stage 통합)은 이 원칙을 따른다. 12-Factor의 "작은 에이전트"는 쓰기 범위 하나를 단위로 해석한다.

## 가져오지 않는 것

- 역할 페르소나 늘리기(BMAD, MetaGPT): 역할이 늘면 handoff도 는다. 지금까지의 결함은 handoff 경계에서 났다.
- sprint 단위 반복 evaluator 루프: 리뷰는 경계마다 한 번만 둔다.

## 구현 순서

D1 → D9+D10+D11 → D7 → D2+D6 → D5 → D14 → D3+D15 → D4+D12+D13. 이 중 D8은 매 단계 끝에서 한다. 각 단계마다 다음을 지킨다.

- 실패하는 테스트를 먼저 쓴다.
- 영향받는 테스트 파일만 실행한다.
- 커밋하고 푸시한 뒤 harness-test에 설치하고 Doctor를 돌린다.

D5는 D3의 문서 구조를 정하므로 D3보다 먼저 한다. D3과 D4는 gate 파일을 함께 바꾸므로 D3이 끝난 뒤 D4를 시작한다.

## 결과

- 오케스트레이터 지침은 `next`/`reply` 루프 하나로 줄어든다. 작은 모델(Haiku)도 따라갈 수 있다.
- 결함이 몰렸던 writer 흐름과 provider별 dispatch 갈림이 사라진다.
- stage 하나의 작업 범위는 커진다. 작업자 컨텍스트가 커지는 비용은 절 단위 자기 검사와 문서 입력으로 줄인다.
