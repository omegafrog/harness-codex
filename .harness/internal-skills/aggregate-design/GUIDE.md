---
model_tier: low_performance
---
<!-- 내부 workflow 전용. 사용자 공개 스킬로 등록하지 않는다. -->

# aggregate-design

실행 배정에 `document_draft_root`가 있으면 완성한 문서를 그 아래의 같은 상대 경로에 직접 쓴다. 실행기가 gate 통과 후 그 바이트를 정본에 반영한다. 결과에는 정본의 상대 경로를 적는다.

`domain-model`이 선언한 모델을 불변식으로 묶는다. [공통 절차](../domain-model/references/deepening.md)에 따라 입력의 준비 상태를 확인한 뒤 [템플릿](../domain-model/references/template.md)의 BC별 Aggregate와 규칙 책임을 채운다.

모델 이름은 영어 PascalCase로(한국어 용어는 설명에), 새 메서드 이름은 영어 camelCase로 쓴다. 이미 있는 이름은 바꾸지 않는다([작성 기준](../domain-model/references/template.md)).

1. 확정된 BIZ·INV·EX·AC·이벤트와 승인 답변, 각 BC의 선언·기존 모델 근거·Context Map을 대조한다. 기존 모델로 표현할 수 없는 책임은 `domain-model`로 반환한다.
2. 같은 시점에 함께 지켜야 할 불변식으로 Root와 멤버를 정하고, ID로 다른 Aggregate를 참조한다. Root는 외부 변경을 받는 Entity며 Entity는 Aggregate 하나에 속한다. 상태와 생애주기가 없는 BC는 Aggregate 부재 근거를 남긴다. 업무와 Aggregate의 크기는 실제 일관성 범위로 정한다.
3. Entity, Value Object 또는 외부 시스템이 소유하는 INV·EX마다 발동 조건, 불변식·예외, 결과를 요구사항·승인 답변에서 확인하고 책임 표에 소유 모델과 실제 담당 메서드 하나를 연결한다. 소유 가능한 Entity·Value Object가 없다면 Domain Service를 이 stage에서 정의한다(아래 Domain Service). 같은 규칙을 다른 표나 계층에 중복 정의하지 않는다. 메서드 계약이 없어 `DEPENDENCY_INCOMPLETE`를 반환할 때는 먼저 모든 규칙을 확인하고 누락 전부를 하나의 `dependency_gap`에 적는다.
4. Aggregate 사이 동작이 무엇을 읽고 무엇을 바꾸는지 구분한다. 동일 BC에서 하나의 연산이 함께 바꿀 상태가 즉시 일관성을 요구하면 같은 Aggregate로 묶는다. 조회 전용 참조는 ID를 유지한다. 다른 BC의 즉시 확인은 Aggregate 경계를 유지하고 `application-service`에 근거와 동기 확인 요구를 전달한다. 지연이 허용되는 경우 분리와 관찰 가능한 중간 결과를 관련 규칙 및 ADR에 연결한다. 근거로 결정할 수 없는 업무 선택에는 [공통 질문 절차](../domain-model/references/deepening.md#규칙-근거-확인)를 적용한다.
5. Entity 또는 Value Object가 있는 BC마다 [전술 클래스 다이어그램 지침](../plantuml-diagrams/GUIDE.md#전술-클래스-다이어그램)을 적용해 `diagrams/<bc>.class.puml`과 SVG를 만들고 해당 BC에 상대 링크를 추가한다. Aggregate 경계·Root·Entity·Value Object의 포함과 Aggregate 사이 참조가 표와 일치해야 한다. Aggregate가 없는 BC에서는 값과 그 관계를 표시한다.
   - 규칙 책임 크기: 행은 규칙 ID·소유 모델·근거 링크 하나·담당 메서드만 싣고 판정은 짧은 구절 하나로 쓴다. 규칙 문장을 다시 쓰지 않는다.
6. 영향을 받는 프로젝트 모델 행과 지속되는 결정을 [공통 규칙](../domain-model/references/deepening.md#프로젝트-문서)에 따라 갱신한다. 전술 설계, 변경한 다이어그램 및 ADR 등 실제 수정한 파일을 workspace artifact에 기록한다.
7. `completed / OK`를 반환하기 전에 [제출 전 검사](../domain-model/references/deepening.md#pre-submit-check)에 따라 `node .harness/scripts/harness-domain-model-check.mjs --workspace-root <absolute workspace root>`를 실행한다. 이 stage가 소유한 finding은 제출 전에 고쳐 다시 검사하고, 앞선 stage의 finding은 `owner_stage`로 반환하며, 뒤 stage의 finding은 무시한다.

## Domain Service

자연스러운 Entity·Value Object 소유자가 없는 도메인 판단만 [템플릿](../domain-model/references/template.md)의 BC별 모델 표에 Domain Service로 추가한다. 다른 모델이 소유할 수 있는 규칙은 `domain-model`이나 이 stage의 Aggregate 설계로 돌려 소유자에게 둔다.
- 판단에 필요한 정보는 값 또는 모델 타입의 입력으로 받고 도메인 결과와 거절 조건을 메서드에 표시한다. 저장, 이벤트 전달, transaction, 외부 호출과 업무 순서 조율은 `application-service`의 책임이다.
- 실제 발동 조건, 불변식·예외, 결과를 확인한 INV·EX마다 책임 표에 Domain Service와 실제 메서드를 연결한다. 근거가 부족하면 가장 앞선 소유 stage에 반환하고 서비스·규칙을 만들어 채우지 않는다.
- Domain Service의 메서드·규칙 finding도 이 stage가 소유하므로 제출 전 검사에서 함께 고친다. 이전 `owner_stage: domain-service` 값은 `aggregate-design`으로 읽는다.

기존 번호형 문서는 [기존 템플릿](../domain-model/references/legacy-template.md)의 Aggregate·일관성 결정, Domain Service 및 관련 결정 이력을 사용한다. 명시적 형식 이동은 `domain-model`부터 진행한다.

큰 계획 문서는 처음부터 끝까지 읽지 말고 [섹션 단위 읽기](../domain-model/references/scoped-reading.md)로 배정 범위만 읽는다.

작성을 마치기 직전 [checklist](../tactical-contract-review/references/checklist.md)(assignment의 `<checklist>` 블록) 항목에 이 문서만 읽고 답할 수 있는지 확인하고, 소유한 결정이 비어 있으면 채운다.
