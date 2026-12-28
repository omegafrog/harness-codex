# tactical-design.md 템플릿

확정된 `requirements.md`를 바운디드 컨텍스트별 설계로 옮긴다. `requirements.md`와 `CONTEXT-MAP.md`의 동일한 Context ID와 소유권을 따른다. BC 셀이 `community (커뮤니티)`이면 제목은 `## BC community`다. BC 셀에 표시 이름만 있는 기존 요구사항은 Context Map의 확정 ID에 연결한다. 본문은 한국어로 작성하고 ID, 타입, 메서드와 경로의 식별자는 원형을 유지한다. 아래 marker와 표의 열 이름은 실행기의 검증 계약이다.

| stage | 각 BC에서 채우는 내용 |
|---|---|
| `domain-model` | Entity·Value Object·외부 시스템 선언 및 메서드 계약 |
| `aggregate-design` | Aggregate 구조, Entity·Value Object·외부 시스템의 규칙 책임, 자연스러운 소유자가 없는 도메인 판단의 Domain Service 모델·규칙 책임, 클래스 다이어그램 |
| `application-service` | 각 업무의 Application Service 메서드와 호출 순서, 트랜잭션, 사용 인터페이스 |
| `context-boundary` | 호출과 포트의 정합성을 검토하고 수정이 필요한 경우 소유 stage로 돌려보낸다 |

## 문서 모양

```markdown
# 전술 설계

<!-- tactical-design: context-components-v1 -->

- 요구사항 [requirements.md](requirements.md)
- plan set `<plan-set-id>`

## BC community

### 도메인 모델

| 모델 | 종류 | 업무 | 식별자 | 필드·구성 값 | 메서드 |
|---|---|---|---|---|---|
| Post | Entity | BIZ-01 | postId | <ul><li><code>postId: 게시글 식별</code> — 게시글 하나를 구별한다</li><li><code>body: PostBody</code> — 글 본문</li></ul> | <ul><li><code>create(postId, body) → Post</code> — 게시글을 만든다</li></ul> |
| PostBody | Value Object | BIZ-01 | 해당 없음 — 값으로 비교 | <ul><li><code>text: 본문 내용</code> — 비어 있을 수 없음(INV-01)</li></ul> | <ul><li><code>from(text) → PostBody</code> — 빈 본문을 거절한다(INV-01)</li></ul> |

### Aggregate

| Aggregate | Root | 구성원 | 다른 Aggregate 참조 |
|---|---|---|---|
| Post | Post | Post, PostBody | 없음 — BIZ-01에 연관 Aggregate 없음 |

클래스 다이어그램 [PlantUML](diagrams/community.class.puml) · [SVG](diagrams/community.class.svg)

### 규칙 책임

| 소유 모델 | 규칙 | 근거 | 담당 메서드 |
|---|---|---|---|
| PostBody | INV-01 본문이 비어 있으면 게시글을 작성할 수 없다 | [요구사항](requirements.md#biz-01) | PostBody.from |

### Application Service

| 요구사항 | 기존 진입점 | 이번 요구가 바꾸는 점 | 담당 AS |
|---|---|---|---|
| BIZ-01 | 게시글 목록 API (API, posts 모듈) | 목록 응답 전에 AS-01을 호출한다 | AS-01 |

| AS | 메서드 | 업무 | 호출 순서 | 트랜잭션 경계 | 사용 인터페이스 |
|---|---|---|---|---|---|
| AS-01 | PostApplicationService.create(CreatePost) → 게시글 식별 · 거절 · 저장 실패 | BIZ-01 | 1. PostBody.from. INV-01이면 거절 결과 반환<br>2. Post.create<br>3. PostRepository.save. 저장 실패는 저장 실패 결과로 반환<br>4. 게시글 식별 반환 | T1: Post — 시작 3단계 저장 직전 / 커밋 저장 성공 직후·4단계 전 / 롤백 저장 오류 시 | PostRepository |

### 사용 인터페이스

| 인터페이스 | 시그니처 | 소유 위치 | 사용 메서드 | 실패 계약 | 제공 컨텍스트 | 전달 방식 |
|---|---|---|---|---|---|---|
| PostRepository | 게시글을 저장한다. 결과 저장 완료 · 저장 실패 | community 도메인 Repository 포트 | AS-01 PostApplicationService.create | 저장 오류가 발생하면 T1 롤백 후 저장 실패를 반환한다 | - | - |
```

## 작성 기준

- Application Service 절은 `기존 진입점` 표(열: 요구사항, 기존 진입점, 이번 요구가 바꾸는 점, 담당 AS)로 시작한다. BIZ·INV·EX·AC 문장이 `안에서`·`때`·`등록·게시 처리 중`처럼 이미 있는 동작에 붙으면 문장마다 한 행을 둔다. 기존 진입점은 이름·종류(API/작업/배치/핸들러)·위치(파일 경로 또는 모듈)만, 변경점은 호출 시점·순서·완료 조건·권한·실패 시 상태 중 바뀌는 것을 한 문장으로 적는다. 기존 진입점이 없으면 `신규`를 쓴다. 요구사항 문장은 ID로만 참조한다. 붙는 요구사항이 없으면 표 대신 `해당 없음 — <근거>` 한 줄을 둔다.

- 이 문서는 구현자가 설계를 수행하는 데 필요한 최종 계약을 담는다. 각 사실은 한 곳에만 완전하게 적고 다른 절에서는 ID나 모델 이름으로 참조한다. 표의 내용을 되풀이하는 설명 문단, 작성 과정·조사 과정, 서론·요약은 만들지 않는다. 필요한 표 외에는 설계상 중요한 선택의 이유만 짧게 둔다.
- 근거는 독자가 결정을 확인해야 하거나 실행기 gate가 요구하는 위치에만 쓴다. 규칙 책임 표에는 각 행마다 `requirements.md` 또는 실제 승인 답변 `answers.json` 링크 하나를 둔다. 규칙 ID는 책임 표에서만 정의하고 모델·Aggregate·AS 설명에서 다시 출처와 함께 풀어 쓰지 않는다. 상세 조건은 링크된 요구사항을 참조하고, 표에는 이 단계에서 필요한 핵심 판정만 요약한다. 같은 근거를 여러 행이나 문단에 복제하지 않는다.
- 기존 코드 조사는 설계 결정에 필요한 사실을 확인하는 입력이다. 본문에는 확인한 파일·줄·commit, 검색 과정이나 도구 상태를 보고하지 않는다. 구현과 목표 설계의 차이가 계약을 이해하는 데 영향을 줄 때만 차이를 한 문장으로 적고, 상세 추적은 별도 증거 문서가 이미 있는 경우 그 문서로 연결한다.
- 확정된 각 BC를 `## BC <context-id>`로 한 번만 쓴다. 식별자는 확정된 소문자 slug를 사용한다. 제목 아래 구성은 실제 설계에 필요한 것만 둔다. 해당 구성이나 클래스 모델이 없으면 이유를 적는다.
- 모델 이름(Entity·Value Object·Aggregate·Domain Service·Application Service·포트·열거형·타입·클래스 다이어그램 클래스)은 예외 없이 영어 PascalCase 식별자 하나로 쓴다(`SearchExecutionSettings`, `평가 자료 후보`·`Name (설명)` 아님). 한국어 업무 용어는 설명·`업무` 열에 적어 영어 이름과 연결한다. 필드·매개변수·메서드는 camelCase로, 새 메서드 이름도 영어로 쓴다(`markFailed`, `실패확정` 아님). `rule_coverage[].method`·다이어그램·api/data 문서도 같은 이름을 쓴다. 코드에 이미 영어 식별자로 있는 이름은 그대로 보존하며 이 규칙만을 이유로 바꾸지 않는다. 한국어 업무 용어와 의미는 설명에 적고 영어 이름과 연결한다. 표와 클래스 다이어그램에는 같은 식별자를 쓴다.
- Entity는 식별자 이름, 정체성과 생애주기, 업무 상태를 표현하는 개념을 둔다. `식별자`는 필드 목록에 선언한 이름이다. 필드·구성 값과 메서드는 도메인 모델 표의 각 셀 안에 HTML `<ul><li>` bullet list로 적는다. 필드는 `이름: 보유하는 개념 이름 — 한 구절 뜻`, 메서드는 `이름(입력 개념 이름) → 결과 종류 — 상태 변화·실패 효과` 형식으로 쓴다. 콜론 뒤에는 모델이 보유하는 개념 이름만 두고 원시 타입, null 가능 여부, id·버전 형식은 적지 않는다([설계 해상도](../../tactical-contract-review/references/design-granularity.md)). 셀 안에서 `<br>`로 항목을 나열하지 않는다.
- Value Object는 ID 대신 값의 의미, 구성 개념·제약, 포함하는 Entity 또는 다른 Value Object를 식별한다. 제약을 강제하는 생성·변환 메서드를 명시한다. Domain Service는 모델 표에 `Domain Service`로 기입하고 상태가 없을 때만 필드 사유를 표시한다. 외부 소유 규칙은 모델 종류를 `외부 시스템`으로 쓰고 실제 공개 메서드나 계약을 선언한다. `업무`는 모델이 책임지는 BIZ를 적는다. BIZ 전체를 외부 시스템이 담당할 때만 그 외부 모델의 BIZ 행으로 Application Service를 대신한다.
- Aggregate는 Root, Entity·Value Object 멤버, 다른 Aggregate의 식별자 참조를 적는다. 클래스 다이어그램에서 Aggregate 경계와 내부 구성, 멤버와 메서드, 다른 Aggregate를 참조하는 ID와 방향을 나타낸다. 실제 Aggregate 구조가 없는 BC는 이유 한 줄로 설명한다.
- 규칙 책임 표의 각 INV·EX에는 간결한 판정, 요구사항 또는 승인 답변 링크 하나, 소유자 하나와 그 모델에 선언된 담당 메서드 하나를 연결한다. 규칙 전문을 복사하지 말고 설계에 영향 주는 조건·불변식·예외·결과만 요약한다. 필요한 정보가 없거나 상충하면 [소유 stage 반환 규칙](deepening.md)을 따른다.
- 크기: `규칙 책임` 행은 규칙 ID, 소유 모델, 근거 링크 하나, 담당 메서드만 싣고 `규칙` 칸의 판정은 짧은 구절 하나를 넘기지 않는다. 규칙 문장을 다시 쓰거나 행마다 해설을 붙이지 않는다(상세는 링크된 요구사항). 이미 다른 BC 절에 적은 Application Service·사용 인터페이스는 다시 설명하지 않고 AS ID·인터페이스 이름으로만 참조한다.
- Application Service 행마다 업무 ID, 입력 개념·결과 종류와 이름 붙은 호출 순서를 기록한다. 입력은 이름 붙은 개념이고 타입 있는 필드가 아니며, 결과는 이름 붙은 결과 종류이고, 호출 순서는 업무 수준의 이름 붙은 모델·포트 호출 사슬로 저장소 호출과 매개변수를 하나씩 풀어 쓰지 않는다. 한 행이 약 1.5KB를 넘으면 결과 둘 이상을 담았거나 세부를 나열한 것이므로 줄인다. 3KB를 넘는 새 행과, 3KB를 넘은 채 더 길어진 행은 검사가 돌려보낸다(모델·인터페이스 행 포함). 분기·실패 처리는 호출 순서나 인터페이스 실패 계약 중 한 곳에서만 정의하고 다른 곳은 이를 참조한다. 트랜잭션마다 수정하는 Aggregate 하나와 시작·커밋·롤백 시점을 실행 단계에 연결한다. 트랜잭션이 여러 개면 각 `T<number>: <Aggregate> — 시작 … / 커밋 … / 롤백 …`을 `<br>`로 나눈다. 트랜잭션이 없다면 `없음 — <이유>`를 기록한다. Application Service는 모델의 업무 판단을 호출하고 호출 결과와 외부 효과를 조율한다.
- 필요한 포트는 `사용 인터페이스`에서 쉼표로 구분한 이름으로 참조한다. 인터페이스 표 각 행에는 동일한 이름, 시그니처(포트의 목적과 이름 붙은 결과·실패 종류이며 제네릭 타입식과 소스 파일 경로는 쓰지 않는다), 실제 소유 위치, 사용하는 AS ID, 실패 계약을 둔다. 같은 BC의 모델 직접 호출은 호출 순서에 적는다. 사용 인터페이스가 없다면 `없음 — <이유>`를 적는다.
- Cross-BC 호출의 실제 구현 계약은 관련 AS 행과 사용 포트에 작성한다. 경계·관계 자체의 이유와 방향은 `CONTEXT-MAP.md`를 참조하며 중복 설명하지 않는다. 통신 방식에 따라 필요한 요청·응답 또는 메시지 계약과 실패 의미를 한 번 명시한다. 데이터와 내부 타입은 소유 BC 안에 둔다. 다른 BC가 제공하는 포트 행은 `제공 컨텍스트`에 그 BC 이름을, `전달 방식`에 `동기 조회`·`비동기 이벤트`·`없음`·`미정` 중 하나를 적고, 같은 BC 포트는 `-`로 둔다. 게이트는 `CONTEXT-MAP.md` 관계의 `전달 방식`과 이 값을 비교한다.
- 업무의 일관성이나 경계 선택이 후속 변경에도 적용되는 결정이면 `docs/adr/<decision>.md`에 근거와 결과를 쓰고 해당 BC 요소에서 링크한다. 영향받는 모델 행을 갱신할 때는 [공통 규칙](deepening.md)의 프로젝트 문서 소유권을 따른다.

## 구형 문서

marker 없이 이미 작성된 번호형 문서는 [기존 템플릿](legacy-template.md)으로 이어간다. `domain-model`은 직접 받은 수정 피드백이나 `input_refs`의 `upstream_user_revision`이 가리키는 사용자 수정 원문에서 형식 이동 지시를 확인한다. 지시가 있으면 기존 문서의 ID·행동·승인 근거를 보존하며 BC별 구성으로 제자리 이동한다. 기존 결정 중 후속 작업이 참조할 것은 ADR로 옮겨 현행 요소에서 링크한다. 이후 stage는 자기 요소의 근거와 계약을 확인하고, 빠진 사실을 소유 stage로 돌린다.
