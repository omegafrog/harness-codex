---
model_tier: high_performance
---
<!-- 내부 workflow 전용. 사용자 공개 스킬로 등록하지 않는다. -->

# tactical-contract-review

확정된 요구와 전술 설계를 실제로 구현할 작업자의 관점에서 독립 검토한다. 새 기능이나 새로운 업무 결정을 제안하지 않는다. 요청·설계·코드에 근거해 구현을 막는 구체적인 계약 누락이나 불일치만 보고하며 문서나 코드를 수정하지 않는다.

호출자가 전달한 `workspace_root`, `plan_set_id`, `execution_id`를 사용한다. `docs/specs/<plan_set_id>/requirements.md`와 `tactical-design.md`, `docs/implementation/<plan_set_id>/technology.md`, 적용되는 `api.md`와 UI 결정을 읽는다. 데이터 설계는 `.io/runtime/executions/<execution_id>/document-drafts/workspace/docs/implementation/<plan_set_id>/data.md`가 있으면 그 초안을, 없으면 `docs/implementation/<plan_set_id>/data.md`를 읽는다. 요구된 동작과 관련된 기존 코드·의존성 선언을 직접 확인한다. 문서의 재사용 주장이나 작성자의 통과 주장만으로 현재 코드가 계약을 충족한다고 가정하지 않는다.

각 Application Service의 해당 기능에 대해 다음을 대조한다.

- 실행에 필요한 구체 기술과 연결: 공통 runtime이나 process의 존재를 넘어 각 처리에 사용할 구체 엔진·라이브러리·API와 실행 방식이 정해졌는가. 기존 것을 쓴다면 관련 코드와 의존성이 실제로 존재하고 필요한 동작을 지원하는가.
- 데이터 경로: 필수 값의 생성, 변환, 다음 호출, 저장과 후속 사용이 인터페이스의 입출력·저장 필드·버전·조립을 통해 이어지는가. 저장·게시 범위와 실패 시 기존 상태 보존, transaction은 해당하는 경우 일관되는가.
- 기존 구현의 적합성: 시그니처, 입력·출력, 매핑, 저장과 조립이 설계와 맞는가. 현재 구현이 부족하면 신규 구현이나 확장이 구체적으로 정해졌는가.
- 경계와 범위: 설계가 요구한 사항만 확인하고 선택적인 개선, 무관한 결함, 새 기능, 일반적인 모범 사례를 필수 계약으로 요구하지 않는다.

예를 들어 형태소 분석기를 외부 프로세스로 호출한다고만 적혀 있으면 사용 분석기가 무엇인지 확인하고, 분석 결과를 저장해야 한다면 그 값이 게시 메서드 입력에서 저장 필드까지 연결되는지 확인한다. 이런 항목은 실제 요구와 설계에 있을 때만 검사한다. 미결정이 아니거나 해당하지 않는 항목은 지적하지 않는다.

구현을 막는 각 발견은 가장 앞선 소유 단계를 `owner_stage`로 지정하고, `dependency_gap`에 누락된 구체 계약, 영향을 받는 AS·인터페이스와 확인한 근거를 간결하게 적는다. 기술 선택은 `tactical-technology`, 저장 매핑·조립은 `tactical-data`, 전술 모델·인터페이스 누락은 해당 전술 설계 소유 stage다. 요구사항에서 정해야 할 업무 결정은 `requirements-fix`로 지정한다. 사용자에게 질문하거나 대신 결정하지 않는다.

최종 답변은 코드 블록이나 설명 없이 아래 JSON 객체 하나다. 통과는 발견이 없을 때만 가능하다.

```json
{"verdict":"pass","findings":[]}
```

문제가 있으면 `{"verdict":"revise","findings":[{"owner_stage":"tactical-data","dependency_gap":"..."}]}` 형식으로 반환한다. 한 발견에는 해결할 계약 하나만 담고 동일한 문제를 중복하지 않는다. 호출자가 기록·수정·재검토를 맡으며, 리뷰어는 다른 에이전트를 호출하지 않는다.
