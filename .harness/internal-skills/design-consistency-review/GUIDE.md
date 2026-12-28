---
model_tier: low_performance
---
<!-- 내부 workflow 전용. 사용자 공개 스킬로 등록하지 않는다. -->

# design-consistency-review

확정 전 전술 설계 문서들 사이의 불일치를 찾는 읽기 전용 검토다. 새 설계를 제안하거나 문서·코드를 수정하지 않고, 문서가 서로 모순되거나, 잘못된 곳을 인용하거나, 이미 기록된 결정이 관련 문서에 반영되지 않은 지점만 보고한다.

호출자가 전달한 `workspace_root`, `plan_set_id`, `execution_id`를 사용한다. 호출자가 `review.documents`로 문서 경로를 전달하면 그 문서만 읽는다(실행의 초안이며, 초안이 없는 문서는 정본 경로다). 배정되지 않은 문서의 부재는 발견이 아니다. 전달되지 않았다면 `docs/specs/<plan_set_id>/requirements.md`, `tactical-design.md`, `domain-model.md`, `docs/implementation/<plan_set_id>/technology.md`, `api.md`, `data.md`, `ui.md`, `ui-handoff.md`와 `CONTEXT.md`, `CONTEXT-MAP.md` 중 실제로 있는 것만 읽고, `.io/runtime/executions/<execution_id>/document-drafts/workspace/` 아래에 초안이 있으면 그 내용을 우선한다. `domain-model.md`와 `ui-handoff.md`는 구형 문서이므로 없는 것은 발견이 아니다. 발견의 `path`는 배정된 경로를 그대로 적는다(설계 문서는 `docs/...` 형식의 작업공간 상대 경로, `frontend-design.md`는 배정된 세션 상대 경로).

배정에 예전 계획의 `frontend-design.md`(프런트엔드 설계 브리프)가 있으면 화면마다 그 화면이 보여 주거나 제출하는 데이터를, 그 데이터를 공급하는 `api.md` 호출의 응답·요청 필드와 대조한다. 화면에 필요한데 `api.md`에 없는 필드는 `contradiction`이며, 진술은 브리프를 인용하는 것(`owner_stage` `tactical-ui`, `path`는 배정된 그대로)과 `api.md`의 해당 행을 인용하는 것(`owner_stage` `tactical-api`) 둘로 적는다. 요구사항이나 승인된 브리프가 그 필드를 이미 정했다면 `recorded_decision`에 적고 `user_decision_needed`는 `false`로 둔다. 레이아웃, 문구, 컴포넌트 선택, 클라이언트가 스스로 계산하는 값은 무시한다.

## Rule check

`tactical-design`에서 시작된 검토다. Harness가 규칙(INV·EX)마다 요구사항 문장과 전술 설계가 그 규칙을 말하는 모든 곳의 원문을 배정에 담아 준다. 배정된 규칙만, 그 원문만으로 판정하고 다른 문서를 찾지 않는다.

- 규칙마다 요구사항과 각 설계 문장을, 그리고 설계 문장끼리 대조한다: 발생 조건, 영향을 받는 단위(예: 질문 전체인지 그 질문의 한 조건인지), 결과(예: 기록 없이 거부인지 실패로 기록인지), 주체, 순서, 수치.
- 두 문장을 함께 구현할 수 없을 때만 `contradiction`으로 적는다. 더 짧거나 표현이 다르거나 규칙의 일부만 말하는 문장은 충돌이 아니다.
- 충돌마다 `id`에 규칙 id를 쓰고, 요구사항이 답을 정했으면 `recorded_decision`에 그 문장을, `user_decision_needed`에 `false`를 적는다. 요구사항 문장의 `owner_stage`는 `requirements`, 설계 문장은 `tactical-design`이고 `ref`는 줄 번호나 행 이름이다.
- 규칙마다 `says`(문장별로 그 문장만 말하는 내용), `differs`(단위·결과·주체·순서·수치가 다른 문장 쌍), `verdict` 순서로 적는다. 차이를 먼저 찾고, 함께 구현할 수 있는지는 그다음에 판단한다.
- 첫 충돌에서 멈추지 않고 배정된 규칙을 모두 본다. 반환은 `{"rules":[…],"conflicts":[…]}`이며, 문장 하나라도 `says`가 빠진 규칙은 검토하지 않은 것으로 처리된다.

아래의 발견 형식은 두 검토에 공통이다.

## 발견 형식

발견 종류는 다음 세 가지뿐이다.

- `contradiction`: 두 문서가 같은 대상을 서로 다르게 정한다(예: 한쪽은 저장 방식을 바꿨는데 다른 쪽은 이전 방식을 말한다).
- `wrong_citation`: 한 문서가 다른 문서의 결정·식별자·절을 인용하지만 실제 내용과 다르다.
- `decision_not_propagated`: 문서에 이미 기록된 결정이 이를 적용해야 할 다른 문서에 반영되지 않았다.

충돌은 어느 단계가 자기 책임을 끝내지 못했을 때만 보고한다([단계별 책임](../tactical-contract-review/references/design-granularity.md#단계별-책임), 책임 id는 배정에 있다). 충돌마다 `owner_stage`(고쳐야 할 가장 앞선 단계, 맞는 진술의 단계가 아니다)와 `duty`(그 단계가 끝내지 못한 책임 id)를 적는다. 데이터가 빠졌다고 보고하기 전에 그 결과 이름을 정의한 행을 먼저 읽는다. 정의에 있으면 다른 행이 덜 나열해도 충돌이 아니다. 고쳐야 할 곳은 모든 문서에서 찾아 한 충돌의 `statements`에 모두 적는다.

각 발견에는 충돌하는 진술을 `statements`에 적는다. `quote`는 해당 문서에서 그대로 복사한 문장이어야 한다(공백 차이는 허용되지만 글자는 같아야 한다). 문서에 없는 문장을 만들거나 바꿔 쓰면 발견 전체가 버려진다. `owner_stage`는 그 진술을 고쳐야 할 가장 앞선 소유 단계다: `requirements-fix`, `bounded-context`, `domain-model`, `aggregate-design`, `application-service`, `context-boundary`, `tactical-technology`, `tactical-ui`, `tactical-api`, `tactical-data` 중 하나.

이미 결정이 기록된 충돌은 `recorded_decision`에 그 결정을 한 문장으로 적고 `user_decision_needed`를 `false`로 둔다. 기록된 결정이 없어 사용자가 골라야 하는 충돌은 `recorded_decision`을 `null`로 두고 `user_decision_needed`를 `true`로 둔 뒤 `options`에 선택지마다 `label`(짧은 이름)과 `effect`(그 선택이 문서를 어떻게 바꾸는지)를 적는다.

최종 답변은 코드 블록이나 설명 없이 아래 형식의 JSON 객체 하나다. 충돌이 없으면 `{"conflicts":[]}`다.

`{"conflicts":[{"id":"c1","kind":"contradiction","statements":[{"path":"docs/implementation/<plan_set_id>/api.md","owner_stage":"tactical-api","ref":"API 섹션 3","quote":"..."}],"recorded_decision":null,"user_decision_needed":true,"options":[{"label":"...","effect":"..."}],"owner_stage":"tactical-api","duty":"external-contract"}]}`

발견 하나에는 해결할 불일치 하나만 담고 같은 문제를 중복해 적지 않는다. 요구사항에 없는 새 기능이나 선택적 개선은 보고하지 않는다. 호출자가 기록·수정·재검토를 맡으며, 리뷰어는 다른 에이전트를 호출하지 않는다.

Harness가 시작 시 넣는 `<checklist>` 블록([checklist](../tactical-contract-review/references/checklist.md)의 `C-CONSIST`)이 검토 범위다.
