---
model_tier: implementation
---
<!-- 내부 workflow 전용. 사용자 공개 스킬로 등록하지 않는다. -->

# application-service

실행 배정에 `document_draft_root`가 있으면 완성한 문서를 그 아래의 같은 상대 경로에 직접 쓴다. 실행기가 gate 통과 후 그 바이트를 정본에 반영한다. 결과에는 정본의 상대 경로를 적는다.

확정된 업무의 Use Case를 실제 모델과 포트 호출로 조합한다. [공통 절차](../domain-model/references/deepening.md)에 따라 입력의 준비 상태를 확인한 뒤 [템플릿](../domain-model/references/template.md)의 BC별 Application Service·사용 인터페이스를 채운다.

새 메서드 이름은 영어 camelCase로 쓴다. 이미 있는 이름은 바꾸지 않는다([작성 기준](../domain-model/references/template.md)).

1. 요구사항의 업무별 시나리오·규칙·예외·결과, `diagrams/events/*.puml`의 이벤트 흐름, 적용된 사용자 답변, 모델의 메서드·책임·Aggregate, 관련 ADR과 Context Map의 방향·판단 소유자를 읽는다. 외부 시스템이 업무 전체를 소유하는 BIZ는 외부 시스템의 공개 메서드와 업무 연결로 표현한다.
1-1. Use Case를 설계하기 전에 기존 동작에 붙는 요구사항 ID(`안에서`·`때`·`등록·게시 처리 중` 등)를 모은다. 라우트·컨트롤러·작업·핸들러를 검색하고 직접 읽어 기존 진입점을 확인하며 추측하지 않는다. [템플릿](../domain-model/references/template.md)의 `기존 진입점` 표를 채우고, 영향받는 각 AS의 호출 순서에 붙는 위치를 적는다(예: `AS-xx는 <진입점> 안에서 완료 전에 실행`). 기존 진입점이 요구 결과와 충돌하면(예: 요구는 준비 후 완료인데 코드는 먼저 게시) 임의로 고르지 않고 업무 결과 충돌로 소유 stage의 gap·질문으로 반환한다.
2. 각 로컬 Use Case 메서드는 이름·입력 개념·결과 종류와 BIZ ID를 갖는다. 입력은 이름 붙은 개념, 결과는 이름 붙은 결과 종류로 적고 타입 있는 필드·매개변수는 쓰지 않는다. 번호가 있는 호출 순서로 도메인 메서드와 포트를 실제 이름의 업무 수준 호출로 부르되 저장소 호출과 매개변수를 하나씩 나열하지 않고, 규칙 거절, 예외, 외부·저장 실패 때의 반환·후속 행동을 명시한다. 해당 판단은 규칙 책임 표의 모델에게 유지한다. 필요한 모델이나 규칙이 없으면 가장 앞선 소유 stage로 돌아간다.
3. 각 쓰기 트랜잭션은 변경 Aggregate, 호출 순서에 연결된 정확한 시작·커밋·롤백 조건과 시점을 기록한다. 트랜잭션이 없으면 이유를 기록한다. 여러 독립 트랜잭션이 있다면 순서와 부분 실패 시 업무 결과를 묶어서 기술한다.
4. 사용 포트마다 실제 이름, 시그니처 열(목적과 이름 붙은 결과·실패 종류; 제네릭 타입식과 소스 파일 경로는 쓰지 않는다), 소유 위치, 사용하는 AS ID, 실패 계약을 작성한다. 필요한 Repository, 외부 호출, 다른 BC 공개 계약, 이벤트 송신, 실제 사용되는 트랜잭션 포트만 적는다. 같은 BC 모델을 직접 호출할 때는 오케스트레이션에 호출 이름을 적는다.
   - 행 크기: 한 Application Service 행이 약 1.5KB를 넘으면 결과 둘 이상을 담았거나 세부를 나열한 것이므로 줄이거나 나눈다.
   - 중복 금지: 다른 BC 절에 이미 적은 Application Service·사용 인터페이스는 다시 설명하지 말고 AS ID·인터페이스 이름으로만 참조한다. 호출 순서·인터페이스 행은 gate 필수 열만 채우고 행마다 해설을 붙이지 않는다.
5. 다른 BC의 동기 호출은 제공자 공개 계약의 입력·결과·정상 시점·실패 행동을 기록한다. 비동기 흐름은 발행과 소비를 송신자·수신자 AS에서 연결하고, 메시지 타입·발행 시점·전달 실패·중복 처리에 대한 근거를 적는다. 외부 BC의 Repository, 데이터 테이블, 내부 타입에 의존하지 않는다. 동기·비동기 선택은 기존 요구와 확정 ADR을 따른다. 업무 결과를 바꾸는 승인 근거가 부족하면 [공통 질문·반환 규칙](../domain-model/references/deepening.md#규칙-근거-확인)을 적용한다.
6. 모델 자체가 바뀐 경우에만 [공통 규칙](../domain-model/references/deepening.md#프로젝트-문서)에 따라 프로젝트 모델을 갱신하고 지속되는 결정을 기록한다. 전술 설계 및 실제로 변경한 프로젝트 문서를 workspace artifact에 기록한다.

6a. 발견·피드백을 고칠 때는 영향받는 칸을 다시 써서 현재 계약을 가장 적은 말로 적고, 낡은 문장은 지우며, 고침을 설명하는 문장을 덧붙이지 않는다. "호출 순서"에는 호출 단계만 쓰고 현행 코드 분석·교체 방법은 쓰지 않는다([기준](../tactical-contract-review/references/design-granularity.md)).
7. `completed / OK`를 반환하기 전에 [제출 전 검사](../domain-model/references/deepening.md#pre-submit-check)에 따라 `node .harness/scripts/harness-domain-model-check.mjs --workspace-root <absolute workspace root>`를 실행한다. 이 stage가 소유한 finding은 제출 전에 고쳐 다시 검사하고, 앞선 stage의 finding은 `owner_stage`로 반환하며, 뒤 stage의 finding은 무시한다.

기존 번호형 문서는 [기존 템플릿](../domain-model/references/legacy-template.md)의 Application Service 및 관련 결정 이력을 사용한다.

이 단계는 [설계 해상도](../tactical-contract-review/references/design-granularity.md)에 머물고 나머지 세부는 구현으로 넘긴다.

완료 반환 전 단계: 설계를 읽으며 [checklist](../tactical-contract-review/references/checklist.md)(assignment의 `<checklist>` 블록) 항목마다 답을 찾아 본다. 새 섹션이나 표는 더하지 않고, 빈 곳은 해당 AS 행·호출 순서에서 고치거나 소유 stage로 반환한다. reviewer가 묻기 전에 AS 행마다 직접 확인한다.
- 입력: 메서드 입력이 자기 호출·적용·저장 단계가 쓰는 대상(현재 visit·session·행위자 등)과, api/data가 결과를 저장하려고 필요로 할 맥락을 모두 담는가. 흐름에서만 쓰이고 입력에 없는 개념이 없는가.
- 결과: 성공·거부·미완료 등 결과마다 기존 상태에 주는 영향과 저장 여부를 적었는가. 이 문장들끼리, 그리고 앞선 성공 뒤 나중 실패를 다루는 INV·AC와 모순되지 않는가(예: 이미 성공한 상태가 이후 실패에서 유지되는지 지워지는지).
- 반환 전에 tactical-api와 tactical-data가 묻는 것을 이 문서만으로 답해 본다. 답이 막히면 완료로 반환하지 않는다.

큰 계획 문서는 처음부터 끝까지 읽지 말고 [섹션 단위 읽기](../domain-model/references/scoped-reading.md)로 배정 범위만 읽는다.

요구사항의 동작이 `CONTEXT*.md`나 기존 코드와 충돌해 서비스 설계로 충족할 수 없으면 흐름을 우회하지 말고 충돌 원문을 인용해 `owner_stage: requirements-fix` 빈틈 하나를 보고한다.
