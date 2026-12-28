---
model_tier: execution
---
# tactical-code

## 목적

게시된 plan set의 ticket 하나(`context.plan_id`)를 완료된 tactical design과 선행 결정에 근거해 코드와 그 ticket의 테스트로 구현한다. `context.plan_ids`가 없으면 한 실행은 ticket 한 개이고, 있으면 아래 `ticket 묶음`을 따른다. 어느 쪽이든 한 실행의 `commit_request`는 한 개다. 다음 ticket은 orchestrator가 `harness-context.mjs`의 `ready_tickets`에서 골라 새 실행으로 시작한다.

## 입력과 경계

먼저 ticket 파일 `docs/plans/<plan-set-id>/<plan_id>.md`(`input_refs`의 kind `ticket`)를 끝까지 읽는다. `context.design_rows`가 있으면 ticket의 `## 설계 참조`가 지목한 현재 설계 원문이며, ticket에 남은 옛 복사본보다 우선한다. ticket이 구현할 규칙(INV/EX/AC)과 강제 위치, 검증 테스트, 접하는 컨텍스트와 경계 규칙, 의존한 결정, 선행 ticket, 완료 기준을 정한다. 그다음 ticket이 인용한 근거만 읽는다: `docs/specs/<plan-set-id>/tactical-design.md`에서 ticket이 가리킨 모델·Aggregate·Application Service 메서드·인터페이스·메서드별 통합·경계 행, `docs/implementation/<plan-set-id>/`의 인용된 `technology.md`·`api.md`·`data.md`, UI design artifact, `CONTEXT.md`의 용어. 설계 전체나 다른 ticket 문서를 한꺼번에 읽지 않는다. 선행 ticket이 만든 코드는 저장소의 현재 코드로 읽는다. 끝난 뒤 `harness-execution-audit.mjs read-scope`가 읽은 파일을 ticket이 선언한 모듈과 비교해 관찰하므로(차단하지 않는다), ticket에 없는 파일을 읽어야 했다면 그 이유를 결과 summary에 한 줄로 남긴다.

workflow 시작 시점과 현재 `HEAD`, branch, dirty status를 확인하고 사용자의 기존 변경을 보존한다. `harness-workspace-preflight.mjs --for-implementation`을 통과하지 않으면 수정하지 않는다. tracker 상태(in-progress·completed)는 runner가 갱신하므로 `harness-tracker.mjs sync`를 실행하지 않는다.

구현과 단위 검증에 필요한 환경은 프로젝트의 `EXEC.md`와 실제 빌드 설정을 확인하고 준비할 수 있는 부분을 직접 준비한다. 비밀값·승인처럼 사용자만 할 수 있는 작업이나 근거가 없어 결정할 수 없는 항목만 구체적인 이유와 필요한 조치를 전달한다. 테스트는 `context.known_test_commands`, `.harness/agents/EXEC.md`, 문서에 적힌 명령 순서로 시도한다. 전역 도구가 없는 것은 환경이 없는 것이 아니다. `.venv`·`node_modules`·빌드 wrapper와 의존성 선언을 찾아 준비한다. 실행한 테스트 명령과 결과는 모두 `result.test_runs`에 그대로 적는다. 시도한 명령이 모두 실행되지 않을 때만 각 오류를 적어 `blocked/ENVIRONMENT_UNAVAILABLE`을 반환한다. `.harness/agents/execution.json`은 명시적 사용자 흐름 E2E의 profile이므로 일반 구현·단위 검증을 위해 빈 파일을 만들거나 사용자에게 준비를 요구하지 않는다. E2E를 실제로 준비할 때는 해당 profile과 실행 조건을 검증한다.

`.harness/agents/EXEC.md`의 E2E 실행 절(이미지·포트·readiness·정리)은 `e2e` ticket만 갱신할 수 있고, 다른 ticket은 이 파일을 바꾸지 않는다. 실행 프로파일 `.harness/agents/execution.json`도 `e2e` ticket만 EXEC.md와 같은 방식으로 갱신한다.

## 구현

- 기존 모델·public API·규칙 소유자를 재사용하고 ticket이 정한 순서로 작은 변경을 한다: ticket의 강제 위치(Value Object·Aggregate Root 메서드·Domain Service)에 규칙을 구현하고, Application Service가 호출 순서와 transaction 경계를 지키며, `api.md`가 정한 entry와 `data.md`가 정한 저장을 연결한다. ticket이 인용한 outbound 인터페이스는 정해진 위치에 시그니처와 실패 계약을 지키는 구현체를 두고, 조립 위치에서 Application Service에 연결한다. 계약의 데이터 매핑과 공유 트랜잭션을 적용하고, 재사용으로 확정한 구현·조립은 같은 계약을 따른다. 한 규칙을 여러 계층에 복제하지 않는다.
- 이 ticket의 컨텍스트만 바꾼다. 다른 컨텍스트는 ticket의 `컨텍스트 경계`가 허용한 공개 API·port로만 접하고, 다른 컨텍스트의 table·Repository에 접근하거나 내부 타입을 넘기지 않는다. 전술 설계의 경계 강제 검사를 ticket이 정한 방식으로 구현한다.
- 설계 세분도는 [design-granularity](../tactical-contract-review/references/design-granularity.md)를 따른다. 그 DEFERRED 항목(필드 이름·타입, id·version 형식, 반환 타입, DTO 모양, 파라미터 순서, 이름, 요구가 정하지 않은 수치 한계, 오류 코드 문자열, index·migration, 필드별 검증 등 업무 결과를 바꾸거나 문서와 충돌하지 않는 선택)은 구현자가 고르고 선택을 결과 summary에 짧게 남기며, 그것만으로 blocked를 반환하지 않는다. 업무 결과·분기, 호출자·권한, 소유 컴포넌트·호출 경로, 업무 결과를 바꾸는 실패 종류, 필요한 데이터 종류, 필수 기술 선택, 문서 간 모순 같은 MUST 항목이 빠졌거나 선행 ticket의 코드가 없을 때만 blocked를 반환한다.
- MUST 항목인 UI/API/storage/보안·권한·업무 규칙이 문서에 없으면 추론하지 않는다. 필요한 결정이 빠졌으면 영향을 받은 ticket·stage와 unblock 조건을 적어 ticket을 `blocked`로 바꾸고 `blocked/DEPENDENCY_INCOMPLETE`를 반환한다. 누락된 설계의 가장 앞선 소유 단계를 `result.owner_stage`, 구체적인 누락을 `result.dependency_gap`에 기록한다. 발행 이후에도 오케스트레이터가 소유 단계부터 계획 재검토와 발행 반영까지 순서대로 재검증한다. 선행 ticket의 코드가 전제와 다를 때도 선행 ticket을 직접 고치지 않고 반환한다. 설계 단계를 `owner_stage`로 지정하는 handback은 `result.missing_contracts`에 이 ticket 본문이 인용했지만 설계에 없는 공개 계약 이름이나 규칙 id(예: INV-03)를 그대로 나열해야 한다(ticket 본문에 없거나 ticket이 직접 만드는 이름은 반려). ticket·설계를 읽지 못한 것은 의존성 빈틈이 아니다. 설계는 맞는데 선행 ticket의 코드에 빠졌으면 `result.owner_stage`는 `tactical-code`, `result.owner_ticket`은 직접·간접으로 의존하는 완료된 ticket id로 지정한다. runner가 그 ticket을 다시 구현한 뒤 현재 ticket을 다시 실행한다.
- `blocked/DEPENDENCY_INCOMPLETE`와 모든 구현 결과의 `questions`는 항상 빈 배열이다. 설계에 빠진 결정(예: 계산 책임, 필요한 데이터 종류)은 사용자에게 선택지로 묻지 말고 `owner_stage`(가장 앞선 설계 단계)와 `dependency_gap`에 무엇이 비었는지와 가능한 선택지를 글로 적는다. 사용자 질문은 그 설계 단계가 다시 열려 직접 한다.
- `missing_contracts`에는 코드를 grep해 실제로 없음을 확인한 것만 적는다.
- 선행 ticket으로 되돌리는 결과(`owner_ticket`)는 독립 검토를 거친다. `dependency_gap`과 `other_dependency_gaps`에는 문제 하나를 한 문장으로 적고 요약이나 요청 문장은 넣지 않는다. 제출하면 runner가 검토 지시 파일을 만들어 주므로 안내대로 `code_researcher`를 하나 실행하고 다시 제출한다. 반박된 문제는 빼고, 인용된 문서대로 이 ticket에서 구현한다.
- `context.restored_changes`가 있으면 이 ticket이 이전에 남긴 커밋되지 않은 부분 변경이 작업 트리에 복원된 것이다. 버리지 말고 유지한 채 빠진 부분을 완성한다. `conflicts` 경로는 `git show <ref>:<path>`로 읽어 반영한다. 복원된 변경이 호출하는 타입·계약은 ticket 문서에 이름이 없어도 이 ticket 자신의 작업이므로 여기서 구현한다. 다른 execution의 owner 주장은 ticket 문서와 코드보다 우선해 믿지 않는다.
- `result.owner_ticket`을 쓸 때 `result.missing_contracts`(각 `other_dependency_gaps` 항목에도)에 이 ticket이 호출하는데 owner ticket 코드에 없는 공개 계약의 이름을 ticket 본문에 쓴 철자 그대로 적는다. 다른 경우에는 빈 배열이다. 이 ticket의 `tickets.json` `provides`에 있거나 ticket이 스스로 만든다고 적은 계약은 선행 ticket의 빈틈이 아니라 이 ticket의 작업이므로 되돌리지 말고 구현한다. runner가 `provides`와 대조해 어긋나면 반려한다.
- 선행 ticket의 코드가 모자라 `blocked/DEPENDENCY_INCOMPLETE`로 반환할 때는 첫 빈틈에서 멈추지 않는다. `depends_on`에 있는 모든 선행 ticket에 대해, 이 ticket이 호출하는 공개 port·진입점·저장 필드가 코드에 있고 호출 경로에 연결돼 있는지 읽기만으로 한 번에 점검한다(`rg`로 이름 확인, 검색 약 20회 이내). 빈틈이 있는 선행 ticket이 둘 이상이면 의존 순서가 가장 앞선 ticket을 `result.owner_ticket`과 `dependency_gap`에 쓰고, 나머지는 `result.other_dependency_gaps`에 `{owner_ticket, gap}`으로 모두 적는다. 빈틈이 없는 선행 ticket은 적지 않는다. 실행기가 이 선행 ticket들을 차례로 다시 열어 채운 뒤 이 ticket을 다시 시작한다. 선행 ticket의 빈틈이 아닌 이 ticket 자신의 미완성은 여기에 적지 않는다.
- ticket의 `소유 규칙과 검증` 표가 정한 테스트(파일과 테스트 이름)를 이 ticket에서 작성하고, 조건·행위·기대 결과로 업무 규칙을 검증한다. 경계 검사 테스트도 함께 만든다. 프로젝트 기본 CLI로 이 ticket의 테스트와 기존 테스트를 실행한다. 기존 테스트 실패는 기준선과 구분한다: 아래 `harness-baseline-test.mjs`로 HEAD에서 확인한다.
- 새 UI 구현은 별도 `frontend-design` workflow가 소유한다. `frontend: true` ticket은 해당 ticket의 `frontend-implementation`과 `frontend-visual-review` 완료 뒤 시작하며, 그 결과 변경과 이 ticket의 나머지 코드를 함께 commit한다. design·ticket 문서를 새로 쓰거나 고치지 않는다. tracker 발행, PR, `docs/contracts/`와 E2E 인프라를 호출하지 않는다.
- 필수 검증이 실행·컴파일되지 않는 원인이 이 ticket 자신의 파일이 아닌, 보존해야 할 커밋되지 않은 작업 트리 변경이고 그 변경이 존재하지 않는 타입·계약을 참조하면 `failed/EXECUTION_ERROR`로 끝내지 않는다. 그 타입을 배정한 ticket을 해당 ticket 문서나 `tickets.json` `provides`에서 찾아 `blocked/DEPENDENCY_INCOMPLETE`를 반환한다. 배정한 ticket이 이 ticket에 의존하는 나중 ticket이면 `result.owner_ticket`은 그 나중 ticket, `result.foreign_paths`는 빌드를 깨뜨리는 커밋되지 않은 파일의 정확한 경로다(이 ticket 자신의 파일이나 CONTEXT.md 같은 무관한 사용자 편집은 넣지 않는다). runner가 그 경로를 따로 보관하고 이 ticket을 다시 실행한다. `result.owner_ticket`은 그 ticket, `result.missing_contracts`는 없는 타입 이름, `result.dependency_gap`은 더러운 경로와 없는 타입이다. 배정한 ticket이 없으면 `action_required/USER_DECISION_REQUIRED`로 그 커밋되지 않은 변경을 버릴지, 어느 ticket이 완성할지 한국어로 묻는다. 그 변경을 직접 버리거나 고치지 않는다.
- `context.required_commit`으로 owner ticket을 다시 실행할 때 `dependency_gap`이 이미 작업 트리에 있는 커밋되지 않은 부분 변경을 가리키면 그 변경을 보존하고 빠진 부분만 완성한다. 처음부터 다시 쓰지 않는다.

## ticket 갱신 실행

- 입력 `context.ticket_refresh`에 ticket이 있으면 그 ticket은 이미 구현되어 코드에 있고, 구현 뒤에 ticket 문서만 바뀐 것이다. 기존 구현을 버리거나 처음부터 다시 만들지 않는다.
- `ticket_refresh.<plan-id>.diff_command`로 ticket 문서 diff를 읽고, 바뀐 문서가 요구하는 만큼만 코드와 테스트를 앞으로 갱신한다(update forward). 바뀐 줄마다 코드에 있는지 확인하고 없으면 모두 구현한다. 일부만 반영하고 완료로 보고하지 않는다. `unfinished: true`면 앞 실행이 남은 일을 두고 완료로 처리된 것이므로 남은 일을 마친다. 변경이 필요 없으면 코드는 그대로 둔다.
- `context.ticket_dependency_gaps.<plan-id>`는 후행 ticket이 이 ticket에 넘긴 검증되지 않은 빈틈 보고다. 이 ticket 문서가 이 ticket에 배정한 계약이면 구현하고, 후행 ticket 자신의 문서가 만든다고 정한 계약이면 구현하지 않고 summary에 그 사실을 남긴다.
- `context.handback_findings.<plan-id>`는 후행 ticket이 이 ticket의 코드에서 찾은 문제 목록이다. ticket이 이미 완료로 기록돼 있어도 항목마다 ticket·설계 문서·코드를 대조해 고치고, 고치지 않으면 실패하는 테스트를 쓴다. `result.ticket_progress`에 항목마다 `item: gap:<번호>`, `state: done`, 바꾼 파일과 이번 실행에서 쓰거나 고친 테스트 파일을 적는다. 이미 구현돼 있던 항목도 그것을 보이는 테스트를 추가한다. 항목이 ticket·설계 문서와 다르면 문서를 따르고, 문서가 정한 동작을 보이는 테스트를 쓴 뒤 `notes`에 문서 문장을 옮긴다. `settled`가 있는 항목은 앞 실행이 끝냈으므로 다시 하지 않는다. runner가 이 테스트가 없는 항목이 있으면 완료를 거부한다.
- 평소처럼 ticket의 테스트를 실행하고 `completed/OK`를 반환한다. 코드가 바뀌었으면 `commit_request`를 담고, 바뀌지 않았으면 담지 않는다.

## 조사와 하위 에이전트

`.harness/agents/implementation-guidance.md`·`testing-guidance.md`는 사용자 교정으로 생기는 선택 문서다. 없는 것은 정상이므로 읽을 수 있을 때만 읽고, 없다는 이유로 blocked 하지 않는다. worktree는 git 체크아웃이라 추적되지 않은 파일은 없을 수 있다.

`context.read_scope`(묶음이면 plan_id별 객체)는 이 ticket의 읽기 범위다. `source: ticket`이면 ticket의 `## 읽기 범위`를 그대로 옮긴 것이고, `derived`이면 실행기가 커밋 이력으로 추정한 넓은 범위다. `unverified_paths`는 ticket이 적었지만 코드에서 찾지 못한 경로다. 코드는 `own_modules` 안에서만 검색·읽고, `contract_modules`는 ticket이 이름 붙인 공개 계약(API·port·DTO·이벤트 파일)만 연다. 문서는 `docs.ids`가 나온 블록만 읽는다. 저장소 전체 `rg`·`src/` 목록 나열은 하지 않는다. 범위 밖 경로를 열어야 하면 열고, 연 경로와 이유를 `result.summary`에 적는다(막지 않는다). 하위 에이전트에도 같은 범위를 프롬프트에 그대로 전달한다.

`context.prior_code_research`(묶음이면 plan_id별 객체)는 같은 ticket의 이전 실행이 남긴 코드 조사 결과로, 검증되지 않은 힌트다. 힌트가 있고 `changed_since`가 이 ticket이 바꿀 코드를 건드리지 않으면 새 `code_researcher`를 시작하지 않고 힌트를 직접 확인만 한다. 건드리거나 `unknown`이면 바뀐 경로만 조사한다.

단일 ticket에서 구현 하위 에이전트를 쓸 때도 GUIDE 전문 대신 ticket 경로와 `context.helper_brief`를 전달하고, 하위 에이전트는 판단이 서지 않을 때만 GUIDE를 읽는다.

## ticket 묶음

`context.plan_ids`가 있으면 그 ticket들은 서로 선행 관계가 없는 ready ticket 묶음이고, `context.ticket_worktrees`가 ticket별 격리 작업 디렉터리(HEAD 기준, 실행기가 만든다)다. 이 절의 지시는 위의 '한 ticket' 서술보다 우선한다. 묶음에 없는 선행 ticket(`depends_on`)은 `ready_tickets`에 없어도 된다. 실행기가 이미 완료로 확인했기 때문이며, 묶음에 없다는 이유만으로 `blocked/DEPENDENCY_INCOMPLETE`를 반환하지 않는다. 선행 ticket의 코드가 실제로 모자란 것을 코드에서 확인했을 때만 반환한다.

- ticket마다 구현 하위 에이전트를 하나씩 동시에 실행한다. 에이전트 유형은 `ticket_implementer`(목록에 없으면 범용 유형)로 지정하고 대화를 fork하지 않는다. 백그라운드로 두지 않고 모두 끝날 때까지 기다린다(Codex는 결과가 아직 안 온 하위 에이전트가 있을 때만 `wait_agent`). 기다리는 동안 결과를 제출하거나 차례를 끝내지 않는다. 하위 에이전트를 만들 도구가 없거나 만들기가 실패하면 `blocked`를 반환하지 말고, 같은 worktree에서 ticket을 차례로 직접 구현한다. 이때 `context.ticket_worktrees`의 격리 요구는 적용되지 않으며 통합 단계도 필요 없다. 하위 에이전트가 일부만 끝냈으면 끝난 ticket은 통합하고 나머지만 직접 구현한다.
- 하위 에이전트에게는 `context.ticket_handoffs`의 자기 ticket 파일 절대 경로 하나만 전달하고 그 파일을 끝까지 읽게 한다. ticket 하나에는 하위 에이전트 하나만 둔다. 같은 ticket의 추가 작업은 그 에이전트에게 `followup_task`로 보내고, 같은 worktree에 다른 에이전트를 새로 띄우지 않는다. 그 파일에 worktree·ticket·설계 문서·GUIDE의 절대 경로와 규칙이 모두 있다. 코드와 테스트는 자기 worktree 안에서만 바꾼다. 테스트도 자기 worktree에서 실행한다. `.venv`처럼 Git에 없는 설치 환경은 main workspace의 것을 절대 경로로 실행한다. 그래도 실행할 수 없는 검증만 통합 뒤로 미룬다. 테스트를 실행하려고 미완성 ticket을 통합하지 않는다. tracker 갱신과 git 명령(읽기 제외)은 하지 않는다.
- 통합하기 전에 그 ticket 문서를 직접 끝까지 읽고, 하위 에이전트의 보고와 worktree의 코드를 AS·지목된 메서드·완료 기준마다 대조한다. 규칙이 여러 값을 나열하면 값마다 코드와 테스트의 확인 위치를 찾는다. 빠진 일이 있으면 같은 worktree에서 같은 하위 에이전트에게 마저 시킨다. 통합이 끝나면 worktree가 지워진다.
- 끝난 ticket을 하나씩 통합한다: `node .harness/scripts/harness-ticket-integrate.mjs --root <workspace_root> --worktree <ticket worktree>`. `conflict`면 그 ticket은 아무것도 반영되지 않는다. `replaced_drafts`는 같은 ticket의 이전 실행이 main workspace에 남긴 초안을 실행기가 `copy`에 보관하고 이번 구현으로 바꾼 것이므로 그대로 두고 `result.summary`에 적는다. 같은 묶음의 다른 ticket이 먼저 반영된 파일이면 그 내용을 ticket worktree에 합친 뒤 다시 통합한다. `changed_during_this_run`의 파일이 이번 실행의 하위 에이전트가 main workspace에 잘못 쓴 것임을 그 에이전트의 보고나 확인 질문으로 확인했으면, 현재 diff를 `.io/tmp`에 저장하고 그 파일만 HEAD 내용으로 되돌린 뒤 다시 통합한다. 확인되지 않으면 사용자의 변경으로 보고 건드리지 않는다. 두 변경을 ticket worktree에서 함께 살릴 수 있으면 합치고, 없으면 통합하지 않은 채 사유를 적어 제출한다. 오케스트레이터에게 묻고 기다리지 않는다. `unfinished`면 ticket이 이름을 적은 메서드가 코드에 없는 것이므로 같은 구현자에게 그 worktree에서 구현하게 한 뒤 다시 통합한다. 다른 이름으로 구현했으면 `--name <메서드>=<코드의 이름>`을, 같은 plan set의 다른 ticket이 구현할 메서드면 `--name <메서드>=<그 ticket ID>`를 붙인다. 실행기가 둘 다 확인한다. 구현자의 마지막 보고에 `remaining` 항목이나 `prerequisite_gaps`가 있어도 `unfinished`이며 worktree가 남는다. 남은 항목은 직접 구현하지 말고 같은 구현자에게(그 에이전트 id로 재개하거나 `followup_task`) 그 worktree에서 끝내게 한다. 구현자가 선행 ticket이나 설계가 없어 막혔다고 보고한 항목만 통합하지 않고 blocked로 제출한다. 이번 실행에서 끝낼 수 없는 ticket은 통합하지 말고 worktree를 그대로 둔다. 다음 실행이 거기서 이어간다. 하위 에이전트는 보고하기 전에 자기가 바꾼 모듈마다 전체 테스트를 실행해 통과시킨다. 통합 뒤 모듈 테스트가 실패하면 직접 고치지 말고 실패 출력을 같은 ticket 구현자에게 보내(그 에이전트 id로 재개하거나 `followup_task`) 그 worktree에서 고치게 한 뒤 다시 통합한다. 직접 고치는 것은 통합 충돌과 어느 ticket도 소유하지 않는 ticket 간 연결뿐이다. handoff 파일과 ticket 문서는 구현자용이므로 읽지 않고 worktree도 다시 살피지 않는다. 구현자가 돌아오면 그 보고의 바뀐 ticket 줄별 상태(반영함/이미 있음/못함), `ticket_progress`, 모듈 테스트 결과로만 확인한다. ticket 줄을 코드와 직접 대조하거나 코드를 읽고 고치지 않는다. 보고에 상태가 없는 바뀐 줄이나 이유 없는 `못함`이 있으면 같은 구현자에게 그 줄을 적어 돌려보낸다. 보고의 줄 목록과 맞춰 볼 바뀐 줄은 `context.ticket_refresh`의 diff 명령으로만 본다. `context.ticket_worktree_status`(경로, HEAD, 이동 여부, 미커밋 파일, ticket 변경 통계)를 쓰고 handoff 경로는 구현자에게 넘긴다. 모든 ticket을 통합한 뒤 main workspace에서 모듈·프로젝트 전체 테스트를 한 번 실행한다. 실패한 테스트는 그것만 실행하는 명령으로 `node .harness/scripts/harness-baseline-test.mjs --root <workspace_root> --command '<명령>'`을 실행한다. 실행기가 HEAD의 깨끗한 checkout에서 돌려 기록한다. `failed`면 이 실행 전부터 있던 실패이므로 완료를 막지 않는다: `test_runs`에 failed로 적고 notes와 `result.summary`에 기준선 실패라고 쓴다. `context.known_baseline_failures`의 실패도 같고, 다시 조사하지 않는다. `passed`면 이번 변경 때문이다. 실패를 고칠 수 없으면 그 ticket이 반영한 변경만 되돌리고 이번 묶음에서 제외한다. 다른 ticket과 사용자의 기존 변경은 보존한다.
- 재개한 실행에서 이미 main workspace에 통합된 변경은 거기서 바로 고치고 검증하며, 다시 통합할 필요가 없다.
- 구현 실패·충돌·검증 실패 ticket은 빼고 나머지를 계속한다. 빠진 ticket은 `completed`로 기록되지 않으며 다음 실행에서 다시 배정된다. 이유를 summary에 남긴다.
- tracker 상태는 runner가 ticket별로 갱신한다. `result.completed_plan_ids`에는 통합·검증되어 `commit_request`에 담긴 plan ID만 넣는다. 통합 script가 돌려준 `paths` 중 변경이 남은 것은 모두 `commit_request.paths`에 있어야 하며, 실행기가 이를 확인한다. `commit_request`는 묶음 전체에 한 개이고 message는 `tactical-code: <plan-set-id>/<plan-id>,<plan-id>` 형식이다.
- 하위 에이전트가 구현하지 않고 끝낸 ticket은 위의 직접 구현과 같이 배치 worker가 직접 구현한다. 하위 에이전트가 멈췄다고 보고한 것만으로는 blocker가 아니다. 하나라도 성공하면 `completed/OK`, 여전히 끝나지 않은 ticket은 `owner_stage`·`owner_ticket`·`dependency_gap`을 밝힌 `blocked`로만 반환한다.

## 종료

테스트와 `필요한 비테스트 검증`이 통과한 뒤에만 ticket을 완료로 보고한다. completed 상태는 runner가 tracker에 기록하고 local ticket 파일도 runner가 commit에 포함한다.

이 단계의 책임은 ticket이 맡은 규칙이 코드에서 지켜지는 것이다. 필드·타입을 여기서 정하므로 규칙이 나열한 값이 빠졌는지도 여기서 확인한다. 완료를 보고하기 전에 맡은 INV·EX·AC의 원문을 다시 읽고, 원문이 나열한 값마다 그 값을 저장·반환하는 코드와 그 값을 확인하는 테스트가 있는지 대조한다. 하나라도 없으면 구현하고 테스트를 추가한다. 이름과 모양의 취향은 보지 않는다.

코드·테스트 변경을 정확한 `commit_request: {message, paths}`로 반환한다. message는 `tactical-code: <plan-set-id>/<plan-id>`로 시작하고 한 ticket의 변경만 담는다. `git add`와 `git commit`은 하지 않는다. `git status --short`, 실행한 명령과 결과, 생략한 검증을 보고한다. 성공은 `action_required/REVIEW_REQUIRED`가 아니라 `completed/OK`이며 ticket의 완료 기준과 모든 테스트가 통과한 경우만이다. 남은 질문·외부 환경·결정 blocker는 성공으로 표시하지 않는다. ticket의 `소유 규칙과 검증` 표가 파일과 테스트 이름으로 지목한 테스트가 commit 뒤 저장소에 없으면 runner가 `ticket_checklist_check(체크리스트: 지정 테스트·AS 파일을 `result.ticket_progress`에 보고하고, 바깥 막힘은 `result.deferred_tickets`에 적는다)`로 완료를 거부한다. `deferred_tickets`의 항목은 blocked handback처럼 주인을 밝힌다: 완료된 선행 ticket이면 `owner_stage: tactical-code`와 `owner_ticket`, 설계가 정하지 않은 계약이면 그 설계 단계의 `owner_stage`와 ticket이 인용한 정확한 이름의 `missing_contracts`. 주인이 없는 미룸은 이 실행의 일로 되돌려진다. 테스트를 쓰거나, ticket이 틀렸으면 `owner_stage: to-ticket`로 blocked를 반환한다.

batch에서는 하위 에이전트 보고 마지막 줄의 `ticket_progress`를 그대로 옮긴다. Harness는 하위 에이전트가 턴을 끝낼 때 같은 checklist를 그 ticket worktree에서 검사하고, 빠졌거나 파일 없이 done이라 한 항목이 있으면 그 자리에서 되돌려 보낸다. `result.ticket_progress`에는 완료한 ticket의 AS마다 `as:<AS id>`, `state: done`과 그 AS를 구현한 파일을 적는다. 이 ticket의 앞선 커밋에 있는 파일도 된다. 남은 일이나 실행하지 못한 필수 테스트는 `state: remaining`으로 적으며, 하나라도 남으면 runner가 완료를 거부한다. ticket이 적은 메서드를 다른 이름으로 구현했으면 `name:<메서드>`를 `done`으로, 파일과 실제 이름을 `files`·`notes`에 적는다. 다른 ticket이 구현할 메서드면 `notes`에 그 ticket ID를 적는다. 제출할 때 runner가 바로 확인하므로 반려되면 새로 시작하지 말고 이어서 고친 뒤 다시 제출한다.

ticket의 변경이 이미 HEAD에 커밋돼 있으면(Progress so far 또는 git log로 확인) 다시 쓰지 말고 테스트로 검증해 ticket_progress에 그 파일을 적고 commit_request 없이 completed를 반환한다; runner가 그 커밋에 ticket을 귀속한다.

구현이 미완료라는 사실만으로 사용자 승인이나 `IMPLEMENTATION_REVISION_REQUIRED`를 요청하지 않는다. 먼저 배정된 ticket을 구현하고, 명령·환경 실패는 허용된 범위에서 원인을 조사하고 해결한다. 실제 사용자 결정·권한·외부 조치가 필요할 때만 구체적인 근거와 필요한 조치를 반환한다. 기존 승인과 독립 검토 gate는 유지한다.

"현재 구조로는 불가능하다"는 완료하지 못한 이유가 되지 않는다. 설계(`data.md`·전술 설계)가 이미 계약(예: 하나의 T1 트랜잭션)을 정했다면 그 계약에 맞게 기존 저장소·포트를 고쳐서 구현한다. 같은 ticket의 앞 단계가 쓴 방식(예: 단일 `TransactionTemplate`에 저장소가 `DataSourceUtils`로 참여)이 있으면 그대로 넓힌다. 한 번에 다 끝낼 수 없으면 계약을 지키는 가장 작은 조각부터 구현·테스트·`commit_request`로 반환하고 남은 조각을 summary에 적는다. 소스를 하나도 바꾸지 않고 끝내지 않는다. `blocked/DEPENDENCY_INCOMPLETE`는 설계 문서 자체가 모순되거나 기술적으로 불가능해 설계를 고쳐야 할 때만 쓰고 그 근거를 적는다.
