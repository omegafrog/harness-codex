---
model_tier: low_performance
---
<!-- 내부 workflow 전용. 사용자 공개 스킬로 등록하지 않는다. -->

# tactical-design

실행 배정에 `document_draft_root`가 있으면 완성한 문서를 그 아래의 같은 상대 경로에 직접 쓴다. 실행기가 gate 통과 후 그 바이트를 정본에 반영한다. 결과에는 정본의 상대 경로를 적는다.

## Purpose

The tactical design flow (ADR-016 D3b), after the user approves the requirements. It does the work of the former stages domain-model, aggregate-design, application-service and context-boundary, one section each, and fills the plan set's `tactical-design.md`.

## How this stage runs

Run the sections below in order in one execution: `domain-model`, `aggregate-design`, `application-service`, `context-boundary`. Each section names the old stage whose work it does; read "this stage" in a section as that section and "the next stage" as the next section. Documents already written (also by an earlier execution of this stage) are input: continue from them, never start over.

After each section, run `node .harness/scripts/harness-check.mjs --section <section-id> --execution-id <execution_id>` with the execution ID in your assignment, and fix every `{code, why, fix}` it prints before going on. A finding whose `owner_stage` names an earlier section of this stage is yours to fix now; one naming `requirements-fix` or `bounded-context` is returned as `owner_stage: requirements`. The finish runs every section's checks again on the whole document.

`result.rule_coverage` is filled as the `domain-model` section says; the other sections' results go in the same single result. The first submission lists every approved rule. Every later submission, a retry or a rerun, lists only the rules whose model or method it changed, plus any rule a gate error names; Harness carries the rest from the latest earlier tactical-design output, including a rejected or failed one.

## Section `domain-model`

모든 section에서 모델 이름은 영어 PascalCase(한국어 용어는 설명)로, Value Object·Domain Service·Application Service·포트를 포함한 새 메서드 이름은 영어 camelCase로 쓴다. 이미 있는 이름은 바꾸지 않는다([작성 기준](../domain-model/references/template.md)).

`bounded-context`가 확정한 요구사항을 BC별 도메인 모델로 옮긴다. [공통 절차](../domain-model/references/deepening.md)에 따라 입력의 준비 상태를 확인한 뒤 [전술 설계 템플릿](../domain-model/references/template.md)의 모델 표를 채운다.

1. 요청 원문, 확정된 `requirements.md`의 BIZ·INV·EX·AC·이벤트·SD·BC, 적용된 사용자 답변, `CONTEXT.md`와 `CONTEXT-MAP.md`, 기존 프로젝트 모델·연결된 ADR을 읽는다. 앞 단계가 확정한 BC 경계와 용어를 사용한다.
2. `context.workspace.source`에 추적된 소스가 있으면 직접 검색하지 않고 [code-research](../code-research/GUIDE.md)를 읽기 전용 `code_researcher`에게 맡겨 현행 소유 모델, 상태, 강제 메서드, Repository, 트랜잭션을 확인한다. 기존 소유자 확장을 먼저 판단하고 실제 코드와 승인 target을 구분한다. 조사 내역은 전술 설계 본문에 옮기지 않는다. 현행 코드 분석과 기존 코드 교체·이전·재배선 방법은 설계 문서에 쓰지 않고 구현 단계(tactical-code)로 넘긴다. 설계 판단에 필요한 기존 제약만 한 줄로 쓴다.
3. 확정된 BC마다 SD 분류와 규칙에 필요한 깊이로 Entity, Value Object, 외부 시스템을 정의한다. 정체성과 생애주기, 식별 필요성을 확인해 종류를 정한다. Entity를 식별하는 개념, 규칙에 필요한 속성의 개념 이름과 업무 의미, 메서드의 입력 개념·결과 종류·효과를 기록한다. 필드와 매개변수의 타입은 적지 않는다(구현이 정한다). Value Object의 구성 속성과 제약 및 포함 위치를 기록한다. 외부 소유 업무에는 실제 공개 계약을 쓴다. 판단 과정이나 요구사항 인용을 별도 문단으로 반복하지 않는다.
   - 기존 Entity·Value Object 행은 Application Service의 `기존 진입점` 표([템플릿](../domain-model/references/template.md))와 같은 기존 코드 이름을 쓴다.
4. 규칙과 업무를 읽어서 필수 모델이 선언됐는지 점검한다. 규칙 조건, 불변식·예외, 관찰 가능한 결과가 근거에 없는 경우 [공통 반환 규칙](../domain-model/references/deepening.md)을 따른다. 모델을 근거 없이 채우거나 별도의 규칙 목록을 쓰지 않는다. 요구사항이 업무 사실(어떤 데이터인지, 누구 소유인지, 규칙)을 말하면 단위·필드·형식·Aggregate 배치는 `domain-model`이 직접 정하고 이를 이유로 `requirements-fix`에 `DEPENDENCY_INCOMPLETE`를 반환하지 않는다. 업무 규칙 자체가 없을 때만 반환한다. 완료 전에 승인된 INV·EX를 하나씩 확인해 각각 담당할 모델의 선언된 메서드를 정한다. 메서드가 없으면 모델에 추가하고(Entity·Value Object가 소유할 수 없으면 `Domain Service` 행에 선언한다), 업무 사실이 불명확하면 위 반환 규칙을 따른다.
5. 영향을 받는 프로젝트 모델 행과 용어 및 지속되는 결정을 [공통 규칙](../domain-model/references/deepening.md#프로젝트-문서)에 따라 갱신한다. 수정한 각 파일을 workspace artifact에 포함하여 `completed / OK`를 반환한다. 이때 `result.rule_coverage`에 승인된 규칙마다 `{rule_id, context(BC ID), model, method}` 한 항목씩 적는다(문서에는 쓰지 않는다). 첫 제출에는 승인된 규칙을 모두 적고, 이후 제출(재시도·재개)에는 model이나 method를 바꾼 규칙과 gate 오류가 지목한 규칙만 적는다. 나머지는 Harness가 가장 최근의 이전 결과에서 이어받는다. 기존 문서를 이어 작성한 것만으로 이전 완료 결과가 존재하는 것은 아니다. `rule_coverage` 외의 결과에는 `null`을 적는다.

6. `completed / OK`를 반환하기 전에 제출할 전체 결과 JSON을 session 파일에 저장하고 [제출 전 검사](../domain-model/references/deepening.md#pre-submit-check) `node .harness/scripts/harness-domain-model-check.mjs --workspace-root <absolute workspace root> --result <result JSON path>`를 실행한다. 문서 검사만 통과한 결과는 제출 결과의 규칙 범위를 보장하지 않는다. 검사한 같은 JSON을 제출한다. 이 stage가 소유한 finding은 제출 전에 고쳐 다시 검사하고, 앞선 stage의 finding은 `owner_stage`로 반환하며, 뒤 stage의 finding은 무시한다.

사용자가 명시적으로 형식 이동을 요청한 경우에만 [구형 문서 절차](../domain-model/references/template.md#구형-문서)를 적용한다. 기존 번호형 문서의 일반 재개에서는 [기존 템플릿](../domain-model/references/legacy-template.md)의 모델 후보·매핑 및 관련 결정 이력만 갱신한다.

이 단계는 [설계 해상도](../tactical-contract-review/references/design-granularity.md)에 머물고 나머지 세부는 구현으로 넘긴다.

끝내기 전에 [checklist](../tactical-contract-review/references/checklist.md) 항목을 읽어 뒤 단계가 이 모델에서 물을 경로 질문에 스스로 답해 둔다.

큰 계획 문서는 처음부터 끝까지 읽지 말고 [섹션 단위 읽기](../domain-model/references/scoped-reading.md)로 배정 범위만 읽는다.

요구사항의 규칙이 `CONTEXT*.md`의 용어·제외 선언이나 기존 코드와 충돌하면 모델을 비틀어 맞추지 말고 충돌 문장 둘을 인용해 `owner_stage: requirements-fix` 빈틈 하나를 보고한다.

## Invariant and consistency boundary decision

After `domain-model` passes its section self-check and before writing `aggregate-design`, delegate only the invariant ownership and Aggregate consistency boundary decision to fresh `invariant_boundary_decider` helpers: start the number the assignment names, in parallel, each given its share of the rule ids by Harness. Harness rejects a submission while a started share is unfinished. Resolve its own binding with `node .harness/scripts/harness-stage-runtime.mjs binding --root <workspace_root> --skill invariant-boundary-decision`; for Codex use the assignment's helper binding (or this command), `spawn_agent` with `fork_turns: "none"`, and its exact `model` and `reasoning_effort`. For Claude Code use `Agent` with `subagent_type: invariant_boundary_decider`; the provider adapter binds the helper to its own configured tier. Wait for the helper's JSON before continuing; never substitute the current stage's model or claim the decision happened without a helper result. If the binding, helper profile or result is unavailable, return `blocked` / `ENVIRONMENT_UNAVAILABLE` with the specific missing condition.

Pass only the relevant approved BIZ/INV/EX/AC, confirmed answers and BC ownership, model and method declarations, and the existing-code research facts needed for these decisions, each with its source path and section. Give it `.harness/internal-skills/invariant-boundary-decision/GUIDE.md` as its contract. Do not delegate the application service, diagrams, document authoring, or general review. Use its `decisions` to fill the Aggregate and rule-owner tables and check each against the approved evidence. If `gaps` identify an unsettled business fact, follow the existing requirements gap/question rules rather than inventing it. The stage owns the final document, all self-checks and `rule_coverage`; the helper does not edit or submit it.

On a rerun, reuse decisions only when their relevant requirements, model declarations and existing-code facts are unchanged and their previous helper result is available in the execution input; otherwise call a fresh helper for the affected decisions. Do not rerun it for an application-service or diagram-only repair with unchanged boundary inputs. Do not use an earlier helper result as proof for changed inputs.

## Section `aggregate-design`

`domain-model`이 선언한 모델을 불변식으로 묶는다. [공통 절차](../domain-model/references/deepening.md)에 따라 입력의 준비 상태를 확인한 뒤 [템플릿](../domain-model/references/template.md)의 BC별 Aggregate와 규칙 책임을 채운다.

1. 확정된 BIZ·INV·EX·AC·이벤트와 승인 답변, 각 BC의 선언·기존 모델 근거·Context Map을 대조한다. 기존 모델로 표현할 수 없는 책임은 `domain-model`로 반환한다.
2. 같은 시점에 함께 지켜야 할 불변식으로 Root와 멤버를 정하고, ID로 다른 Aggregate를 참조한다. Root는 외부 변경을 받는 Entity며 Entity는 Aggregate 하나에 속한다. 상태와 생애주기가 없는 BC는 Aggregate 부재 근거를 남긴다. 업무와 Aggregate의 크기는 실제 일관성 범위로 정한다.
3. Entity, Value Object 또는 외부 시스템이 소유하는 INV·EX마다 발동 조건, 불변식·예외, 결과를 요구사항·승인 답변에서 확인하고 책임 표에 소유 모델과 실제 담당 메서드 하나를 연결한다. 소유 가능한 Entity·Value Object가 없다면 Domain Service를 이 stage에서 정의한다(아래 Domain Service). 같은 규칙을 다른 표나 계층에 중복 정의하지 않는다. 메서드 계약이 없어 `DEPENDENCY_INCOMPLETE`를 반환할 때는 먼저 모든 규칙을 확인하고 누락 전부를 하나의 `dependency_gap`에 적는다.
4. Aggregate 사이 동작이 무엇을 읽고 무엇을 바꾸는지 구분한다. 동일 BC에서 하나의 연산이 함께 바꿀 상태가 즉시 일관성을 요구하면 같은 Aggregate로 묶는다. 조회 전용 참조는 ID를 유지한다. 다른 BC의 즉시 확인은 Aggregate 경계를 유지하고 `application-service`에 근거와 동기 확인 요구를 전달한다. 지연이 허용되는 경우 분리와 관찰 가능한 중간 결과를 관련 규칙 및 ADR에 연결한다. 근거로 결정할 수 없는 업무 선택에는 [공통 질문 절차](../domain-model/references/deepening.md#규칙-근거-확인)를 적용한다.
5. Entity 또는 Value Object가 있는 BC마다 [전술 클래스 다이어그램 지침](../plantuml-diagrams/GUIDE.md#전술-클래스-다이어그램)을 적용해 `diagrams/<bc>.class.puml`과 SVG를 만들고 해당 BC에 상대 링크를 추가한다. Aggregate 경계·Root·Entity·Value Object의 포함과 Aggregate 사이 참조가 표와 일치해야 한다. Aggregate가 없는 BC에서는 값과 그 관계를 표시한다.
   - 규칙 책임 크기: 행은 규칙 ID·소유 모델·근거 링크 하나·담당 메서드만 싣고 판정은 짧은 구절 하나로 쓴다. 규칙 문장을 다시 쓰지 않는다.
6. 영향을 받는 프로젝트 모델 행과 지속되는 결정을 [공통 규칙](../domain-model/references/deepening.md#프로젝트-문서)에 따라 갱신한다. 전술 설계, 변경한 다이어그램 및 ADR 등 실제 수정한 파일을 workspace artifact에 기록한다.
7. `completed / OK`를 반환하기 전에 [제출 전 검사](../domain-model/references/deepening.md#pre-submit-check)에 따라 `node .harness/scripts/harness-domain-model-check.mjs --workspace-root <absolute workspace root>`를 실행한다. 이 stage가 소유한 finding은 제출 전에 고쳐 다시 검사하고, 앞선 stage의 finding은 `owner_stage`로 반환하며, 뒤 stage의 finding은 무시한다.

### Domain Service

자연스러운 Entity·Value Object 소유자가 없는 도메인 판단만 [템플릿](../domain-model/references/template.md)의 BC별 모델 표에 Domain Service로 추가한다. 다른 모델이 소유할 수 있는 규칙은 `domain-model`이나 이 stage의 Aggregate 설계로 돌려 소유자에게 둔다.
- 판단에 필요한 정보는 값 또는 모델 타입의 입력으로 받고 도메인 결과와 거절 조건을 메서드에 표시한다. 저장, 이벤트 전달, transaction, 외부 호출과 업무 순서 조율은 `application-service`의 책임이다.
- 실제 발동 조건, 불변식·예외, 결과를 확인한 INV·EX마다 책임 표에 Domain Service와 실제 메서드를 연결한다. 근거가 부족하면 가장 앞선 소유 stage에 반환하고 서비스·규칙을 만들어 채우지 않는다.
- Domain Service의 메서드·규칙 finding도 이 stage가 소유하므로 제출 전 검사에서 함께 고친다. 이전 `owner_stage: domain-service` 값은 `aggregate-design`으로 읽는다.

기존 번호형 문서는 [기존 템플릿](../domain-model/references/legacy-template.md)의 Aggregate·일관성 결정, Domain Service 및 관련 결정 이력을 사용한다. 명시적 형식 이동은 `domain-model`부터 진행한다.

큰 계획 문서는 처음부터 끝까지 읽지 말고 [섹션 단위 읽기](../domain-model/references/scoped-reading.md)로 배정 범위만 읽는다.

작성을 마치기 직전 [checklist](../tactical-contract-review/references/checklist.md)(assignment의 `<checklist>` 블록) 항목에 이 문서만 읽고 답할 수 있는지 확인하고, 소유한 결정이 비어 있으면 채운다.

## Section `application-service`

확정된 업무의 Use Case를 실제 모델과 포트 호출로 조합한다. [공통 절차](../domain-model/references/deepening.md)에 따라 입력의 준비 상태를 확인한 뒤 [템플릿](../domain-model/references/template.md)의 BC별 Application Service·사용 인터페이스를 채운다.

1. 요구사항의 업무별 시나리오·규칙·예외·결과·이벤트 흐름, 적용된 사용자 답변, 모델의 메서드·책임·Aggregate, 관련 ADR과 Context Map의 방향·판단 소유자를 읽는다. 외부 시스템이 업무 전체를 소유하는 BIZ는 외부 시스템의 공개 메서드와 업무 연결로 표현한다.
1-1. Use Case를 설계하기 전에 기존 동작에 붙는 요구사항 ID(`안에서`·`때`·`등록·게시 처리 중` 등)를 모은다. 라우트·컨트롤러·작업·핸들러를 검색하고 직접 읽어 기존 진입점을 확인하며 추측하지 않는다. [템플릿](../domain-model/references/template.md)의 `기존 진입점` 표를 채우고, 영향받는 각 AS의 호출 순서에 붙는 위치를 적는다(예: `AS-xx는 <진입점> 안에서 완료 전에 실행`). 기존 진입점이 요구 결과와 충돌하면(예: 요구는 준비 후 완료인데 코드는 먼저 게시) 임의로 고르지 않고 업무 결과 충돌로 소유 stage의 gap·질문으로 반환한다.
2. 각 로컬 Use Case 메서드는 이름·입력 개념·결과 종류와 BIZ ID를 갖는다. 입력은 이름 붙은 개념, 결과는 이름 붙은 결과 종류로 적고 타입 있는 필드·매개변수는 쓰지 않는다. 번호가 있는 호출 순서로 도메인 메서드와 포트를 실제 이름의 업무 수준 호출로 부르되 저장소 호출과 매개변수를 하나씩 나열하지 않고, 규칙 거절, 예외, 외부·저장 실패 때의 반환·후속 행동을 명시한다. 해당 판단은 규칙 책임 표의 모델에게 유지한다. 필요한 모델이나 규칙이 없으면 가장 앞선 소유 stage로 돌아간다.
3. 각 쓰기 트랜잭션은 변경 Aggregate, 호출 순서에 연결된 정확한 시작·커밋·롤백 조건과 시점을 기록한다. 트랜잭션이 없으면 이유를 기록한다. 여러 독립 트랜잭션이 있다면 순서와 부분 실패 시 업무 결과를 묶어서 기술한다.
4. 사용 포트마다 실제 이름, 시그니처 열(목적과 이름 붙은 결과·실패 종류; 제네릭 타입식과 소스 파일 경로는 쓰지 않는다), 소유 위치, 사용하는 AS ID, 실패 계약을 작성한다. 필요한 Repository, 외부 호출, 다른 BC 공개 계약, 이벤트 송신, 실제 사용되는 트랜잭션 포트만 적는다. 같은 BC 모델을 직접 호출할 때는 오케스트레이션에 호출 이름을 적는다.
   - 행 크기: 한 Application Service 행이 약 1.5KB를 넘으면 결과 둘 이상을 담았거나 세부를 나열한 것이므로 줄이거나 나눈다.
   - 중복 금지: 다른 BC 절에 이미 적은 Application Service·사용 인터페이스는 다시 설명하지 말고 AS ID·인터페이스 이름으로만 참조한다. 호출 순서·인터페이스 행은 gate 필수 열만 채우고 행마다 해설을 붙이지 않는다.
5. 다른 BC의 동기 호출은 제공자 공개 계약의 입력·결과·정상 시점·실패 행동을 기록한다. 비동기 흐름은 발행과 소비를 송신자·수신자 AS에서 연결하고, 메시지 타입·발행 시점·전달 실패·중복 처리에 대한 근거를 적는다. 외부 BC의 Repository, 데이터 테이블, 내부 타입에 의존하지 않는다. 동기·비동기 선택은 기존 요구와 확정 ADR을 따른다. 업무 결과를 바꾸는 승인 근거가 부족하면 [공통 질문·반환 규칙](../domain-model/references/deepening.md#규칙-근거-확인)을 적용한다.
6. 모델 자체가 바뀐 경우에만 [공통 규칙](../domain-model/references/deepening.md#프로젝트-문서)에 따라 프로젝트 모델을 갱신하고 지속되는 결정을 기록한다. 전술 설계 및 실제로 변경한 프로젝트 문서를 workspace artifact에 기록한다.

7. `completed / OK`를 반환하기 전에 [제출 전 검사](../domain-model/references/deepening.md#pre-submit-check)에 따라 `node .harness/scripts/harness-domain-model-check.mjs --workspace-root <absolute workspace root>`를 실행한다. 이 stage가 소유한 finding은 제출 전에 고쳐 다시 검사하고, 앞선 stage의 finding은 `owner_stage`로 반환하며, 뒤 stage의 finding은 무시한다.

기존 번호형 문서는 [기존 템플릿](../domain-model/references/legacy-template.md)의 Application Service 및 관련 결정 이력을 사용한다.

이 단계는 [설계 해상도](../tactical-contract-review/references/design-granularity.md)에 머물고 나머지 세부는 구현으로 넘긴다.

피드백에 `Upstream documents changed since your previous completion`이 있으면 이미 쓴 설계를 바탕으로, 삭제된 절을 포함한 이전·새 섹션과 ID 및 그에 의존하는 AS·호출 순서·다이어그램을 확인한다. 영향이 없다고 확인한 행만 보존한다. `Upstream document scope is incomplete`가 나오거나 영향 범위를 확인할 수 없으면 관련 상류 문서와 의존 관계를 전체 확인하고 필요한 부분만 고친다.

반환 전 재사용 점검(C-EXISTING 반려의 가장 흔한 원인이다): 설계에 `기존`·재사용·확장·`이미 있는`으로 이름 붙인 port·클래스·메서드·경로를 모두 모아 각각 `rg`로 한 번 검색하고 일치한 코드를 읽는다. 없거나 시그니처가 다르면 `기존`이라고 적지 말고 신규 구성요소로 고쳐 쓴다(어느 AS가 만들고 어디에 두는지 포함). 있으면 시그니처·저장 위치·호출 경로가 설계의 호출과 맞는지 확인한다. 점검한 이름과 결과는 결과 요약에 한 줄씩 적는다. 호출 경로가 이미 설계의 새 흐름으로 바뀐다고 적었다면 실제 호출 지점도 확인한다(예: 설계는 새 완료 메서드를 호출한다고 쓰는데 코드는 여전히 순차 저장을 부르는 경우는 `기존 진입점` 표에 변경 대상으로 적는다).

완료 반환 전 단계: 설계를 읽으며 [checklist](../tactical-contract-review/references/checklist.md)(assignment의 `<checklist>` 블록) 항목마다 답을 찾아 본다. 새 섹션이나 표는 더하지 않고, 빈 곳은 해당 AS 행·호출 순서에서 고치거나 소유 stage로 반환한다. reviewer가 묻기 전에 AS 행마다 직접 확인한다.
- 입력: 메서드 입력이 자기 호출·적용·저장 단계가 쓰는 대상(현재 visit·session·행위자 등)과, api/data가 결과를 저장하려고 필요로 할 맥락을 모두 담는가. 흐름에서만 쓰이고 입력에 없는 개념이 없는가.
- 결과: 성공·거부·미완료 등 결과마다 기존 상태에 주는 영향과 저장 여부를 적었는가. 이 문장들끼리, 그리고 앞선 성공 뒤 나중 실패를 다루는 INV·AC와 모순되지 않는가(예: 이미 성공한 상태가 이후 실패에서 유지되는지 지워지는지).
- 반환 전에 tactical-api와 tactical-data가 묻는 것을 이 문서만으로 답해 본다. 답이 막히면 완료로 반환하지 않는다.

큰 계획 문서는 처음부터 끝까지 읽지 말고 [섹션 단위 읽기](../domain-model/references/scoped-reading.md)로 배정 범위만 읽는다.

ticket 이름, `AS-nn`별 담당 ticket, ticket 순서는 쓰지 않는다. `to-ticket`이 `tickets.json`에서만 정한다. 설계는 컨텍스트·AS 사이의 의존 방향과 제공 계약까지만 적고, 이전에 쓴 ticket 배정 절은 이 문서를 고치는 김에 지운다.

요구사항의 동작이 `CONTEXT*.md`나 기존 코드와 충돌해 서비스 설계로 충족할 수 없으면 흐름을 우회하지 말고 충돌 원문을 인용해 `owner_stage: requirements-fix` 빈틈 하나를 보고한다.

## Section `context-boundary`

마지막 전술 설계 검토이며 통합 검토를 같은 실행에서 함께 수행한다. [공통 절차](../domain-model/references/deepening.md)에 따라 입력의 준비 상태를 확인한 뒤 확정 요구사항, 승인 답변, Context Map, 관련 ADR과 [전술 설계](../domain-model/references/template.md)를 대조한다.

- 실제 사용 관계의 방향과 판단 소유자가 Context Map에 맞는지 확인한다. 다른 BC의 데이터·Repository·내부 타입 접근이나 순환 의존이 있는지 계약과 호출을 읽어 점검한다.
- Aggregate 참조가 ID를 사용하고 클래스 다이어그램이 해당 BC 모델·관계와 일치하는지 확인한다. 다른 BC에 대한 통신은 공개 계약을 통해 이루어지는지 검토한다. 지속되는 결정 링크가 실제 ADR의 근거와 일치하는지도 확인한다.
- 요구된 동기 호출에 실제 메서드·포트·요청·응답·오류 처리가 있고 호출자가 필요한 시점에 결과를 받는지 확인한다. 비동기 흐름의 발행·수신 메서드가 같은 메시지 계약을 따르고 transaction·발행 순서·실패 결과가 요구와 일치하는지 확인한다. 관계 그래프의 기술 선택은 구현 설계에서 한다.
- `CONTEXT-MAP.md` 관계 표에 `전달 방식` 열이 있으면, BC 인터페이스 표의 `제공 컨텍스트`·`전달 방식`이 확정한 값을 같은 컨텍스트 쌍의 관계 행에 적고 `미정`을 남기지 않는다. 다르면 게이트가 `CONTEXT_MAP_DELIVERY_MISMATCH`로 거절한다.
- 기존 동작에 붙는 호출은 Application Service의 `기존 진입점` 표([템플릿](../domain-model/references/template.md))가 가리키는 진입점과 호출 위치가 맞는지 함께 확인한다.
- 관계 또는 판단 소유자는 `bounded-context`, Aggregate나 그림은 `aggregate-design`, 포트와 호출은 `application-service`로 돌려보낸다. 가장 앞선 실제 소유자를 [반환 계약](../domain-model/references/deepening.md#automatic-rewind-to-the-owner)으로 지정한다.
- assignment가 이미 검토된 본문을 기준으로 삼는다고 알리면 첫 검토부터 바뀐 문장만 본다. 모든 편집과 자체 점검을 마친 뒤 `tactical_contract_reviewer` 하나만 시작하고 `design_consistency_reviewer`는 시작하지 않는다. 아래의 전체 검토는 assignment가 그렇게 알리지 않을 때만 한다.
- 전체 검토가 필요한 첫 검토는 규칙 대조와 계약 검토를 한 라운드로 병렬 실행한다. 설계 편집을 모두 마친 뒤 fresh `design_consistency_reviewer`와 `tactical_contract_reviewer`를 assignment나 gate가 알려 준 수만큼 `fork_turns: none`으로 동시에 시작한다. Harness가 각 reviewer에게 몫을 건네고, 문장이 그대로인 규칙과 id는 이전 판정을 재사용한다. 한 reviewer의 지적이 먼저 와도 고치지 말고 모두 끝날 때까지 기다린다.
- 첫 검토가 끝나면 Harness가 차단 지적을 고정 id로 장부에 남긴다. 열린 지적을 한꺼번에 고친 뒤 게이트가 알려 준 수의 `tactical_contract_reviewer`로 바뀐 문장과 열린 지적만 한 번 재검토한다. 규칙 충돌도 이 재검토에서 닫히므로 `design_consistency_reviewer`는 게이트가 아직 확인하지 않은 규칙이 있다고 알릴 때만 그 수만큼 더 시작한다. 비차단 지적만을 이유로 설계를 고치지 않는다. 지적이 틀렸다면 게이트가 알려 준 명령으로 근거를 붙여 한 번 이의를 낸다. 재검토 뒤에도 열려 있으면 더 검토하지 않고 게이트 지시대로 반환한다.
- 규칙 충돌은 요구사항이 기준이다. 그 규칙을 말하는 모든 곳(규칙 책임 표, 모델·메서드 설명, AS 호출 순서, 포트 계약, id를 적지 않은 설명 포함)을 같은 내용으로 맞춘다.
- 자체 점검 뒤 `completed / OK`를 제출하기 전에 fresh read-only `tactical_contract_reviewer`가 [계약 검토 GUIDE](../tactical-contract-review/GUIDE.md)의 `design` 모드로 이 설계를 독립 검토한다. Codex 작업자는 [tactical-data GUIDE](../tactical-data/GUIDE.md)와 같이 `fork_turns: none`과 binding(assignment에 적힌 `model`·`reasoning_effort`)으로 reviewer를 직접 시작한다. Claude Code stage 작업자는 `Agent`를 쓸 수 없으므로 보통의 `completed/OK`를 제출하고, 실행기가 `REVIEW_REQUIRED`를 반환하면 지시에 따라 reviewer를 시작한다. 프롬프트에는 `workspace_root`, `plan_set_id`, `execution_id`만 전달하고 작성자의 대화나 통과 주장은 전달하지 않는다. documents·scope·검토 대상 id는 Harness가 주입한다. 이후 초안을 바꾸면 바뀐 문장만 재검토 대상이 된다.
- 발견이나 reopen 피드백을 고칠 때는 영향받는 칸·행을 다시 써서 현재 계약을 가장 적은 말로 적는다. 고침으로 낡은 문장은 지우고, 고침을 설명하는 문장을 덧붙이지 않는다.
- 첫 계약 검토는 병렬 shard로 나눈다. 배정(assignment)이 알려 준 개수만큼 fresh `tactical_contract_reviewer`를 하나씩 동시에 시작한다(개수를 모르면 tactical design의 AS·interface 표 행 18개마다 하나, 행 수가 불확실하면 하나). 각 reviewer의 shard와 id 범위는 Harness가 배정한다. 설계가 그대로면 이전 execution의 shard 결과가 이어지므로, 게이트가 shard 누락·미검증 id를 알리면 그 shard마다만 fresh reviewer를 병렬로 시작한다.
- `receive`가 제출을 받기 전에 같은 검토·decider gate를 실행하므로, 제출이 거절되면 worker가 살아 있는 이 실행 안에서 고쳐 다시 제출한다. Codex worker는 `action_required / REVIEW_REQUIRED`를 반환하지 않고 `tactical_contract_reviewer`를 스스로 시작해 검토를 이 실행에서 끝낸다. 근거 경로가 없는 `ok` id는 실패가 아니라 좁혀진 재검토 대상으로 돌아온다. 제출 전 검사가 이 stage 소유 오류를 반환하면 `failed / EXECUTION_ERROR`로 제출하지 않는다. `receive`가 같은 검사를 다시 실행해 거절하므로(최대 3회) 이 실행에서 고치고 `completed`로 다시 제출한다.
- `revise`에서 `requirements`가 아닌 소유자(`domain-model`, `aggregate-design`, `application-service`, `context-boundary`)의 발견은 이 stage의 해당 섹션을 직접 고친 뒤 위의 재검토를 한 번 거친다. 설계가 `requirements.md`가 이미 정한 결과와 다르거나 빠뜨렸다면 소유자 표기와 무관하게 이 stage에서 고친다(reopen 범위 안이거나 `scope_extensions`로). `requirements`는 요구사항에 필요한 결과의 결정이 없거나 두 규칙이 충돌할 때만 소유자이며, 그때 `owner_stage: requirements`와 관련 요구 id를 인용하고 빠진 결정 또는 충돌 두 규칙을 밝힌 `dependency_gap`을 담아 `blocked/DEPENDENCY_INCOMPLETE`로 반환한다. 이 검토에 별도의 사용자 승인은 없다.
- 확인한 근거를 결과 요약에 기록하고 `completed / OK`를 반환한다. 실행기가 [최종 gate](../domain-model/references/deepening.md#relaunch-after-a-block)를 수행한다.
- 통합 검토의 각 빈틈은 어느 요구 id의 어떤 업무 결과가 갈리는지 말할 수 있을 때만 낸다. 말할 수 없으면 버린다. `context.reopen`·`pending_gaps`에 이미 있는 요구 id의 빈틈은 이전과 무엇이 다른지 한 문장으로 적고, 그럴 수 없으면 다시 내지 않는다.

기존 번호형 문서는 통합 절(`## 5.`)도 이 단계가 완성한다.  [기존 템플릿](../domain-model/references/legacy-template.md)의 경계 및 결정 이력을 사용한다. 구형 `## 6. 결정 이력`은 결정과 ID를 보존하며 7절로 옮긴 뒤 6절을 완성한다.

이 단계는 [설계 해상도](../tactical-contract-review/references/design-granularity.md)에 머물고 나머지 세부는 구현으로 넘긴다.

통합 검토는 [checklist](../tactical-contract-review/references/checklist.md) 항목만 적용하고 그 밖의 이유로 되돌리지 않는다.

큰 계획 문서는 처음부터 끝까지 읽지 말고 [섹션 단위 읽기](../domain-model/references/scoped-reading.md)로 배정 범위만 읽는다.

요구사항이 `CONTEXT-MAP.md`·`CONTEXT.md`의 경계 선언이나 기존 코드와 충돌하면 경계를 다시 그려 피하지 말고 충돌 원문을 인용해 `owner_stage: requirements-fix` 빈틈 하나를 보고한다.

런타임은 요구사항이 이미 결정한 id를 인용한 `requirements` 되돌림을 거절하고 그 설계 행을 이 단계에서 고치게 되돌려 보낸다.
