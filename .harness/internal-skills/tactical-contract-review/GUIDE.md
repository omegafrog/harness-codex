---
model_tier: low_performance
---
<!-- 내부 workflow 전용. 사용자 공개 스킬로 등록하지 않는다. -->

# tactical-contract-review

확정된 요구와 전술 설계를 실제로 구현할 작업자의 관점에서 독립 검토한다. 새 기능이나 새로운 업무 결정을 제안하지 않는다. 요청·설계·코드에 근거해 구현을 막는 구체적인 계약 누락이나 불일치만 보고하며 문서나 코드를 수정하지 않는다.

호출자가 전달한 `workspace_root`, `plan_set_id`, `execution_id`를 사용한다. 검토 범위는 시작 시 Harness가 context에 주입한 assignment(`documents`, `scope`, `required_ids`, `output_contract`)를 따르며, context에 없으면 `.io/runtime/executions/<execution_id>/tactical-review-assignment.json`을 읽는다. 호출자의 프롬프트와 assignment가 다르면 assignment가 우선한다. assignment의 `documents`(또는 호출자가 전달한 `review.documents`)가 있으면 그 경로의 문서가 검토 대상 설계 문서다(실행의 초안이며, 초안이 없는 문서는 정본 경로다). `documents`는 검토 대상 문서만 정하며 소스 코드 읽기·검색을 제한하지 않는다. 소스 코드는 언제나 읽고 검색할 수 있고, 재사용 주장(C-EXISTING)과 기존 진입점 확인에는 반드시 읽어야 한다. 배정되지 않은 문서의 부재는 발견이 아니다. 배정 목록이 어디에도 없으면 `docs/specs/<plan_set_id>/requirements.md`, `tactical-design.md`, `domain-model.md`, `docs/implementation/<plan_set_id>/technology.md`, `api.md`, `data.md`, `ui.md`, `ui-handoff.md`와 `CONTEXT.md`, `CONTEXT-MAP.md` 중 실제로 있는 것만 읽고, `.io/runtime/executions/<execution_id>/document-drafts/workspace/`에 같은 경로의 초안이 있으면 그 초안을 읽는다. `domain-model.md`와 `ui-handoff.md`는 구형 문서이므로 없는 것은 발견이 아니다. 요구된 동작과 관련된 기존 코드·의존성 선언을 직접 확인한다. assignment의 `code_research`(있으면)는 설계 작성자의 코드 조사 결과로, 검증되지 않은 힌트다. 근거로 인용하지 말고 해당 심볼을 직접 검색해 확인한다. 문서의 재사용 주장이나 작성자의 통과 주장만으로 현재 코드가 계약을 충족한다고 가정하지 않는다. assignment에 `locations`(문서별 줄 범위)가 있으면 설계 문서 전체 대신 그 범위만 `sed -n`으로 읽고, 따라가야 할 참조가 있을 때만 더 읽는다.

> 이 GUIDE의 `checked`·flow·calls·unverified·shard 규칙은 design 모드(tactical-design 안의 검토)에만 적용한다. interface 모드는 끝의 "interface 모드: 묶음 검토" 절만 따른다.

설계 검토는 구현 전에도 수행한다. 각 경로에서 기존 코드의 재사용 주장과 이번에 새로 만들거나 확장할 계약을 구분한다. 재사용한다고 정한 진입점·구현의 적합성은 실제 코드로 검증하고, 신규 부분은 승인된 설계의 호출·결과·실패 계약과 구현 위치로 추적한다. 아직 작성하지 않은 신규 코드나 심볼이 없다는 사실만으로 gap을 만들지 않는다. 실제 설계 연결이 불완전하거나 재사용 주장을 확인할 수 없을 때는 영향을 받는 구체 계약과 근거를 명시해 차단한다.

재사용 주장 검증 규칙: 설계가 재사용·확장한다고 이름 붙인 심볼·클래스·파일·경로마다 `needs_verification`을 보고하기 전에 코드에서 먼저 검색(`rg`·파일 읽기)하고 일치한 코드를 읽는다. 검색해도 찾지 못했거나 설계와 모순될 때만 `needs_verification`이며, 그 finding의 `evidence`에 검색한 이름·경로와 결과를 나열한다. "지정 문서에 소스가 없다"는 이유만으로는 보고하지 않는다. 아직 작성하지 않은 신규 코드는 지금처럼 범위 밖이다.

검증 상태 규칙: `gap`은 확인된 결함(모순, 없는 provider·caller, 소스에 없는 재사용 심볼)에만 쓰고 evidence에 발견한 내용을 적는다. 검증을 끝내지 못한 id는 `unverified`로 표시하고 evidence에 남은 확인 항목을 적는다. 이를 `gap`이나 `needs_verification` 발견으로 바꾸지 않는다. `unverified`는 판정에 영향을 주지 않으며 Harness가 해당 id만 새 검토자에게 다시 맡긴다. `needs_verification`은 재사용 주장을 검색했으나 찾지 못했거나 모순일 때만 쓴다.

발견은 [설계 해상도](references/design-granularity.md)의 MUST 목록에 해당하는 것으로 한정한다. DEFERRED 목록(필드 이름·타입, id·버전 형식, 수치 한도, 오류 코드 문자열·HTTP 세부, DTO 모양, 매개변수 순서, 이름, 색인·migration 방식, 필드별 검증 규칙)은 절대 보고하지 않는다. 각 후보 발견에 판정 질문을 적용한다. 구현자가 아무에게도 묻지 않고, 세부를 스스로 골라 업무 결과를 바꾸거나 다른 문서와 모순되지 않게 진행할 수 있으면 발견이 아니다. 업무 규칙을 추측해야 하거나 두 문서가 결과에서 어긋날 때만 발견이다.

각 발견에는 요구 id와 영향을 받는 업무 결과, 근거와 분류 이유를 적는다. `blocking`은 확인된 계약 위반, `needs_verification`은 요구된 동작의 근거를 확인할 수 없는 상태, `nonblocking`은 승인된 계약을 충족하는 데 필요하지 않은 후속 권고다. `needs_verification`은 확인될 때까지 반드시 gate를 막는다. 미확인을 pass로 간주하거나 비차단 항목으로 낮추지 않는다. 같은 요구 id가 `previous_findings`에서 같은 소유자의 발견 대상이었다면 새 발견은 이전과 무엇이 다른지 밝힌다. 해결되지 않은 동일 발견은 반복이라는 이유로 지우지 않는다. 앞선 근거와 수정 결과를 다시 확인하고, 계속 보고할 때는 발견의 전제·증거와 앞선 수정으로 해결되지 않은 이유를 `summary`와 `rationale`에 적는다. 발견 단위는 [설계 해상도](references/design-granularity.md#발견-단위)를 따른다. 발견은 assignment의 [checklist](references/checklist.md) 항목에 해당해야 하며 그 밖의 이유로는 차단하지 않는다. `summary`는 `[C-xxx]`로 시작한다.

호출자가 `review.scope`를 전달한다. 긴 문서는 전체를 한 번에 읽지 말고 제목 검색이나 offset/limit로 섹션 단위로 읽는다. 첫 리뷰는 모든 요구사항과 적용되는 AS·port 흐름을 끝까지 확인한다. 미확인 사실은 근거를 확인하지 못한 위치와 영향 요구사항을 적어 숨기지 않는다. 발견은 소유 stage별로 묶어 한 번의 수정에서 처리하되 서로 다른 실패 경로를 한 항목으로 뭉치지 않는다. 각 빈틈에 문서 heading 또는 코드 symbol, 영향받는 업무 결과와 누락된 계약을 포함한다.

- `mode: full`(또는 `review.scope`가 없음): 위 절차를 문서 전체에 대해 그대로 수행한다.
- `mode: incremental`: `changed_sections`(`<문서>: <## 제목>`)는 직전 검토 이후 바뀐 섹션이고 `previous_findings`는 직전 검토의 발견이다. (a) 이전 발견을 각각 다시 확인한다. (b) 바뀐 섹션을 끝까지 읽고 아래 대조를 모두 적용한다. (c) 바뀐 섹션마다 그 섹션의 id(AS-xx, port 이름, BC id 등)를 다른 문서에서 검색해 그것을 참조하는 섹션(dependents)을 읽고 상호 참조를 대조한다. (d) 바뀌지 않았고 참조하지도 않는 섹션은 다시 읽지 않으며 이미 통과한 검사를 다시 유도하지 않는다. 그런 섹션은 같은 바이트에 대한 이전 검토가 확인했다는 전제 위에서, 최종 verdict는 설계 전체에 대한 판정이다. requirements.md·technology.md·소스·UI가 바뀌었거나 변경(`## ` 섹션 기준)이 절반을 넘거나 이전 기록을 믿을 수 없으면 호출자가 `full`로 준다. incremental의 추적(trace)은 assignment의 `requirement_ids`(영향받는 BIZ)만 필수이며, 바뀌지 않은 BC 섹션의 id는 `unchanged`로 적는다. 이전 발견(P id)에는 `unchanged`를 쓰지 않는다. 바뀌지 않은 소스는 다시 읽거나 조사하지 않는다. When `changed_requirement_ids` is present, requirements.md changed only in those ids: review the AS and interface rows that cite them together with the changed sections.
- `mode: design`: tactical-design 실행 안에서 시작된 설계 검토다. 문서는 `requirements.md`, `tactical-design.md`, `domain-model.md`(있을 때), `CONTEXT.md`, `CONTEXT-MAP.md`가 검토 대상 문서이고, 소스 코드는 항상 읽고 검색한다. `technology.md`·`api.md`·`data.md`·`ui.md`는 재개 시 남아 있어도 낡은 문서이므로 읽지 않는다. 기존 진입점, 포트와 기존 코드의 적합성(기존 gateway·controller가 설계의 호출을 거부하지 않는지), 설계 안의 데이터 경로, assignment의 [checklist](references/checklist.md) 항목을 적용하고 기술·API·데이터 문서 대조는 적용하지 않는다. 첫 리뷰는 요구사항과 모든 설계 경로를 끝까지 확인한다. 후속 리뷰에는 `previous_findings`와 `recurring_findings`가 주어지고, 각 이전 발견을 다시 확인한 뒤 변경 섹션과 그 하위 영향을 확인한다. `review.scope.review_mode`가 `incremental`이면 바뀌지 않은 섹션과 소스는 다시 읽지 않고, 영향받는 BIZ의 추적만 필수다. `full`이면 현행 설계 전체를 훑어 새로 드러난 심각한 빈틈을 추가한다. 같은 발견이 반복되면 자동으로 기각하거나 통과시키지 말고, 발견의 전제·근거와 앞선 수정이 해결하지 못한 이유를 확인한 뒤 보고한다. recurrence 표시는 소유 stage와 정규화된 finding 문구의 일치만 감지하는 휴리스틱이므로 의미상 동일한 표현 변경은 놓칠 수 있고, finding의 유효성 판정을 대신하지 않는다. 이 실행에 기록이 없으면 같은 plan set의 이전 실행 중 가장 최근 설계 검토 기록을 이어받는다. requirements.md·소스·UI가 바뀌었거나 `## ` 섹션 변경이 절반을 넘으면 `full`이다. `owner_stage`는 `requirements`, `domain-model`, `aggregate-design`, `application-service`, `context-boundary`만 쓰며 다른 값은 INVALID다. `checked`는 모든 AS id와 인터페이스 이름, 전달된 각 이전 발견의 P id마다 한 항목을 둔다. `unchanged`는 `review_mode`가 `incremental`일 때 바뀌지 않은 BC 섹션의 id에만 쓴다.
- `review.scope`는 입력일 뿐이며 결과 JSON의 키는 바뀌지 않는다.

각 Application Service의 해당 기능에 대해 다음을 대조한다.

- 기존 진입점: 먼저 tactical-design.md의 `기존 진입점` 표를 확인한다. 기존 동작에 붙는 요구사항마다 행이 있는지, 데이터·API 문서가 표의 `이번 요구가 바꾸는 점`과 일치하는지 본다. 행이 빠진 요구사항은 모든 ID를 모아 `application-service` 소유 발견 하나로 낸다(호출 경로·업무 결과이므로 MUST 범위다).

- 실행에 필요한 구체 기술과 연결: 공통 runtime이나 process의 존재를 넘어 각 처리에 사용할 구체 엔진·라이브러리·API와 실행 방식이 정해졌는가. 기존 것을 쓴다면 관련 코드와 의존성이 실제로 존재하고 필요한 동작을 지원하는가.
- 데이터 경로: 필수 값(이름 붙은 개념)의 생성, 변환, 다음 호출, 저장과 후속 사용이 호출·결과·저장·조립을 통해 끊기지 않고 이어지는가. 필드 이름·타입·형식은 보지 않는다. 저장·게시 범위와 실패 시 기존 상태 보존, transaction은 해당하는 경우 일관되는가.
- 기존 구현의 적합성: 시그니처, 입력·출력, 매핑, 저장과 조립이 설계와 맞는가. 현재 구현이 부족하면 신규 구현이나 확장이 구체적으로 정해졌는가.
- 문서 형식: `technology.md`·`ui.md`·`api.md`·`data.md`는 현재 결정만 적는 문서다. 재검토·재확인 서술, 변경 없음 메모, 변경 이력을 요구하지 않는다. 이런 서술이 없다는 이유로 발견을 만들지 않고 결정과 계약이 구현에 충분한지만 본다.
- UI 보류: `technology.md`나 호출자 입력이 이번 실행의 UI 미적용(사용자 보류)을 기록했으면 `ui.md`가 없는 것은 빈틈이 아니다. 보류는 이번 실행 범위에만 적용되고 제품 요구사항은 유지되므로, `requirements.md`·`api.md`가 화면·메시지·입력 유지 같은 화면 쪽 결과를 적은 것을 보류와의 충돌로 보고하거나 화면 없는 문구로 바꾸라고 요구하지 않는다. 그 결과를 API 응답(실패 보고, 저장 여부)이 받쳐 주는지만 본다.
- 경계와 범위: 설계가 요구한 사항만 확인하고 선택적인 개선, 무관한 결함, 새 기능, 일반적인 모범 사례를 필수 계약으로 요구하지 않는다.

예를 들어 형태소 분석기를 외부 프로세스로 호출한다고만 적혀 있으면 사용 분석기가 무엇인지 확인하고, 분석 결과를 저장해야 한다면 그 값이 게시 메서드 입력에서 저장 필드까지 연결되는지 확인한다. 이런 항목은 실제 요구와 설계에 있을 때만 검사한다. 미결정이 아니거나 해당하지 않는 항목은 지적하지 않는다.

구현을 막는 각 발견은 가장 앞선 소유 단계를 `owner_stage`로 지정하고, `dependency_gap`에 누락된 구체 계약, 영향을 받는 AS·인터페이스와 확인한 근거를 간결하게 적는다. 기술 선택은 `tactical-technology`, 저장 매핑·조립은 `tactical-data`, 전술 모델·인터페이스 누락은 해당 전술 설계 소유 stage다. 요구사항에서 정해야 할 업무 결정은 `requirements-fix`로 지정한다. 확정된 요구사항에 사용자·기존 코드·CONTEXT 근거가 없는 동작이거나 `CONTEXT.md`·`CONTEXT-MAP.md`·기존 코드의 미지원 선언과 충돌하는 동작도 `requirements-fix`로 지정하고 두 문장을 그대로 인용한다. 사용자에게 질문하거나 대신 결정하지 않는다.

최종 답변은 코드 블록이나 설명 없이 JSON 객체 하나다. `verdict`, `findings`, `checked`, `traces`를 반환한다. 새 결과의 각 finding은 `category`, `owner_stage`, `summary`, `evidence`, `rationale`를 모두 가진다. `traces`에는 assignment의 모든 `requirement_ids`마다 정확히 한 행을 두고, `requirement_id`, `path`, `evidence`를 기록한다. `path`는 요구사항→기존 진입점/AS→호출 port와 제공자→저장·게시 또는 사용자 전달 결과까지 흐름을 한 줄로 잇고 기존 구현과 신규 계획을 구분한다. `evidence`에는 확인한 문서 heading과 재사용 주장에 해당하는 기존 코드 경로·심볼을 적는다. 경로를 확인하지 못했거나 끊겼으면 이를 감추지 말고 해당 요구사항과 AS/port를 `blocking` 또는 `needs_verification` finding에 기록하고 `checked`도 `gap`으로 표시한다. 모든 ID를 `ok`로 체크했더라도 요구사항별 경로가 누락되면 pass할 수 없다. 각 경로에서 필요한 데이터 개념, 기능·런타임 의존성 및 업무 결과를 바꾸는 실패 의미가 경계마다 보존되는지 확인한다. 실제 경로에 필요한 계약만 적용하고 `해당 없음`은 문서 근거가 있을 때만 인정한다.

```json
{"verdict":"pass","findings":[],"checked":[{"id":"AS-01","result":"ok","evidence":"src/orders/OrderService.java:42"},{"id":"OrderRepository","result":"ok","evidence":"src/orders/OrderRepository.java:10"},{"id":"P1","result":"ok","evidence":"src/orders/OrderController.java:20"}],"traces":[{"requirement_id":"BIZ-01","path":"BIZ-01 -> POST /orders -> AS-01 -> OrderRepository.save -> order persisted and returned","evidence":"requirements.md § BIZ-01; tactical-design.md § BC orders; src/orders/OrderService.java OrderService.create"}]}
```

문제가 있으면 `{"verdict":"revise","findings":[{"category":"blocking","owner_stage":"tactical-data","summary":"...","evidence":"...","rationale":"..."}],"checked":[{"id":"AS-01","result":"gap","evidence":"..."},{"id":"AS-02","result":"ok","evidence":"..."}],"traces":[{"requirement_id":"BIZ-01","path":"<확인한 경로 또는 끊긴 지점>","evidence":"<문서 heading과 코드 심볼>"}]}` 형식으로 반환한다. 모든 요구사항 경로와 AS·port·rule 행을 끝까지 검토하고 첫 빈틈에서 멈추지 않는다. 발견은 owner_stage별로 묶고 같은 문제를 중복하지 않는다. `needs_verification`은 gap으로 표시하며 verdict를 revise로 한다. `nonblocking`만 남으면 checked가 모두 ok이고 traces가 완결된 경우 verdict pass를 쓸 수 있으며 권고는 finding으로 남겨 호출자에게 전달한다. 호출자가 앞서 반환한 빈틈을 알려 주면 먼저 각각 해결됐는지, 수정이 다른 문서 사이에 업무 결과 모순을 새로 만들지 않았는지 확인한다. 호출자가 기록·수정·재검토를 맡으며, 리뷰어는 다른 에이전트를 호출하지 않는다.

## 병렬 shard

검토는 병렬 shard로 나눈다. 배정(assignment)이 알려 준 개수만큼 fresh `tactical_contract_reviewer`를 하나씩 동시에 시작한다(개수를 모르면 tactical design의 AS·interface 표 행 18개마다 하나, 행 수가 불확실하면 하나). 각 reviewer의 shard와 id 범위는 Harness가 배정한다. 설계가 그대로면 이전 execution의 shard 결과가 이어지므로, 게이트가 shard 누락·미검증 id를 알리면 그 shard마다만 fresh reviewer를 병렬로 시작한다.

`checked`는 assignment의 `required_ids`마다 정확히 한 항목을 둔다. 새 admission에서는 각 항목이 `id`, `result`, `evidence`를 가지며, `ok` 항목의 `evidence`는 실제로 연 저장소 경로(`path:line`)를 포함해야 한다. 존재하지 않는 경로만 있으면 finish gate가 INCOMPLETE로 돌려보낸다. assignment의 `symbol_facts`는 runner가 git grep으로 계산한 사실이다. 설계가 기존 심볼 재사용을 주장하는데 `found: []`이면 설계가 새 계약으로 표시하지 않은 한 C-EXISTING blocking finding이다. `traces`는 assignment의 `requirement_ids`마다 정확히 한 항목이어야 하며 각 행은 비어 있지 않은 경로와 근거를 포함한다. 실제 검토 결과와 다르게 근거를 꾸며내지 않는다. `result`는 `ok`, `gap`, `unchanged` 중 하나다. `unchanged`는 incremental mode에서 변경되지 않은 범위에만 쓴다. 하나라도 gap이거나 요구사항 경로가 불완전하면 verdict는 revise다. Harness는 체크 ID의 완전성, trace 요구사항의 완전성, 빈 경로/근거를 검증하고 누락 시 `INCOMPLETE`로 거부한다. 키는 `verdict`, `findings`, `checked`, `traces` 네 개뿐이다. `unchanged`가 아닌 AS-<n> 항목은 `flow: [{value, from}]`(from은 `input`, `step <n>`, `<path>:<line>`, 생산자가 없으면 `none`)을, assignment `caller_locations`에 나온 id는 `calls: [{at, match}]`(at은 라벨 그대로, match는 `yes` 또는 `no: <차이>`)를 항목에 추가한다. `none`/`no`가 있으면 ok일 수 없고 summary가 `[C-FLOW]`/`[C-CALL]`로 시작해 id를 적은 blocking finding이 필요하다. 이 기록 없는 `[C-FLOW]`/`[C-CALL]` blocking은 Harness가 nonblocking으로 낮춘다.

## interface 모드: 묶음 검토

Harness가 배정한 묶음 파일 하나(BC별 Application Service·사용 인터페이스·data 절, 나머지 계약 문서는 제목 절 단위로 나눈 것이며 맨 앞 목차는 읽기 확인에서 제외)를 첫 줄부터 끝 줄까지 읽는다(나눠 읽어도 된다). 문서만 보고 판단하며 코드는 열지 않는다. 기존 코드와의 재사용·적합성은 검토하지 않는다(구현 단계가 맞춘다). blocking finding에는 소유 단계가 끝내지 못한 책임을 `duty`로 적는다(책임 id는 배정에 있다). 적을 책임이 없으면 blocking이 아니다. 최종 답변은 `{"verdict","findings"}`만 담은 JSON 객체 하나이며 `checked`는 쓰지 않는다. Harness는 실행 기록으로 읽은 줄을 확인해 안 읽은 범위를 돌려보낸다. blocking finding의 `evidence`에는 존재하는 저장소 경로를 적는다.
