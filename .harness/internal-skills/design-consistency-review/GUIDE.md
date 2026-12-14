---
model_tier: low_performance
---
<!-- 내부 workflow 전용. 사용자 공개 스킬로 등록하지 않는다. -->

# design-consistency-review

확정 전 전술 설계 문서들 사이의 불일치를 찾는 읽기 전용 검토다. 새 설계를 제안하거나 문서·코드를 수정하지 않고, 문서가 서로 모순되거나, 잘못된 곳을 인용하거나, 이미 기록된 결정이 관련 문서에 반영되지 않은 지점만 보고한다.

호출자가 전달한 `workspace_root`, `plan_set_id`, `execution_id`를 사용한다. 호출자가 `review.documents`로 문서 경로를 전달하면 그 문서만 읽는다(실행의 초안이며, 초안이 없는 문서는 정본 경로다). 배정되지 않은 문서의 부재는 발견이 아니다. 전달되지 않았다면 `docs/specs/<plan_set_id>/requirements.md`, `tactical-design.md`, `domain-model.md`, `docs/implementation/<plan_set_id>/technology.md`, `api.md`, `data.md`, `ui.md`, `ui-handoff.md`와 `CONTEXT.md`, `CONTEXT-MAP.md` 중 실제로 있는 것만 읽고, `.io/runtime/executions/<execution_id>/document-drafts/workspace/` 아래에 초안이 있으면 그 내용을 우선한다. `domain-model.md`와 `ui-handoff.md`는 구형 문서이므로 없는 것은 발견이 아니다. 발견의 `path`는 `docs/...` 형식의 작업공간 상대 경로로 적는다.

발견 종류는 다음 세 가지뿐이다.

- `contradiction`: 두 문서가 같은 대상을 서로 다르게 정한다(예: 한쪽은 저장 방식을 바꿨는데 다른 쪽은 이전 방식을 말한다).
- `wrong_citation`: 한 문서가 다른 문서의 결정·식별자·절을 인용하지만 실제 내용과 다르다.
- `decision_not_propagated`: 문서에 이미 기록된 결정이 이를 적용해야 할 다른 문서에 반영되지 않았다.

각 발견에는 충돌하는 진술을 `statements`에 적는다. `quote`는 해당 문서에서 그대로 복사한 문장이어야 한다(공백 차이는 허용되지만 글자는 같아야 한다). 문서에 없는 문장을 만들거나 바꿔 쓰면 발견 전체가 버려진다. `owner_stage`는 그 진술을 고쳐야 할 가장 앞선 소유 단계다: `requirements-fix`, `bounded-context`, `domain-model`, `aggregate-design`, `application-service`, `context-boundary`, `tactical-technology`, `tactical-ui`, `tactical-api`, `tactical-data` 중 하나.

이미 결정이 기록된 충돌은 `recorded_decision`에 그 결정을 한 문장으로 적고 `user_decision_needed`를 `false`로 둔다. 기록된 결정이 없어 사용자가 골라야 하는 충돌은 `recorded_decision`을 `null`로 두고 `user_decision_needed`를 `true`로 둔 뒤 `options`에 선택지마다 `label`(짧은 이름)과 `effect`(그 선택이 문서를 어떻게 바꾸는지)를 적는다.

최종 답변은 코드 블록이나 설명 없이 아래 형식의 JSON 객체 하나다. 충돌이 없으면 `{"conflicts":[]}`다.

`{"conflicts":[{"id":"c1","kind":"contradiction","statements":[{"path":"docs/implementation/<plan_set_id>/api.md","owner_stage":"tactical-api","ref":"API 섹션 3","quote":"..."}],"recorded_decision":null,"user_decision_needed":true,"options":[{"label":"...","effect":"..."}]}]}`

발견 하나에는 해결할 불일치 하나만 담고 같은 문제를 중복해 적지 않는다. 요구사항에 없는 새 기능이나 선택적 개선은 보고하지 않는다. 호출자가 기록·수정·재검토를 맡으며, 리뷰어는 다른 에이전트를 호출하지 않는다.

Harness가 시작 시 넣는 `<checklist>` 블록([checklist](../tactical-contract-review/references/checklist.md)의 `C-CONSIST`)이 검토 범위다.
