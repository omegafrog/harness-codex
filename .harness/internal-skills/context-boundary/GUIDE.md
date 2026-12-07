---
model_tier: high_performance
---
<!-- 내부 workflow 전용. 사용자 공개 스킬로 등록하지 않는다. -->

# context-boundary

실행 배정에 `document_draft_root`가 있으면 완성한 문서를 그 아래의 같은 상대 경로에 직접 쓴다. 실행기가 gate 통과 후 그 바이트를 정본에 반영한다. 결과에는 정본의 상대 경로를 적는다.

마지막 전술 설계 검토이며 통합 검토를 같은 실행에서 함께 수행한다. [공통 절차](../domain-model/references/deepening.md)에 따라 입력의 준비 상태를 확인한 뒤 확정 요구사항, 승인 답변, Context Map, 관련 ADR과 [전술 설계](../domain-model/references/template.md)를 대조한다.

- 실제 사용 관계의 방향과 판단 소유자가 Context Map에 맞는지 확인한다. 다른 BC의 데이터·Repository·내부 타입 접근이나 순환 의존이 있는지 계약과 호출을 읽어 점검한다.
- Aggregate 참조가 ID를 사용하고 클래스 다이어그램이 해당 BC 모델·관계와 일치하는지 확인한다. 다른 BC에 대한 통신은 공개 계약을 통해 이루어지는지 검토한다. 지속되는 결정 링크가 실제 ADR의 근거와 일치하는지도 확인한다.
- 요구된 동기 호출에 실제 메서드·포트·요청·응답·오류 처리가 있고 호출자가 필요한 시점에 결과를 받는지 확인한다. 비동기 흐름의 발행·수신 메서드가 같은 메시지 계약을 따르고 transaction·발행 순서·실패 결과가 요구와 일치하는지 확인한다. 관계 그래프의 기술 선택은 구현 설계에서 한다.
- `CONTEXT-MAP.md` 관계 표에 `전달 방식` 열이 있으면, BC 인터페이스 표의 `제공 컨텍스트`·`전달 방식`이 확정한 값을 같은 컨텍스트 쌍의 관계 행에 적고 `미정`을 남기지 않는다. 다르면 게이트가 `CONTEXT_MAP_DELIVERY_MISMATCH`로 거절한다.
- 기존 동작에 붙는 호출은 Application Service의 `기존 진입점` 표([템플릿](../domain-model/references/template.md))가 가리키는 진입점과 호출 위치가 맞는지 함께 확인한다.
- 관계 또는 판단 소유자는 `bounded-context`, Aggregate나 그림은 `aggregate-design`, 포트와 호출은 `application-service`로 돌려보낸다. 가장 앞선 실제 소유자를 [반환 계약](../domain-model/references/deepening.md#automatic-rewind-to-the-owner)으로 지정한다.
- 확인한 근거를 결과 요약에 기록하고 `completed / OK`를 반환한다. 실행기가 [최종 gate](../domain-model/references/deepening.md#relaunch-after-a-block)를 수행한다.
- 통합 검토의 각 빈틈은 어느 요구 id의 어떤 업무 결과가 갈리는지 말할 수 있을 때만 낸다. 말할 수 없으면 버린다. `context.reopen`·`pending_gaps`에 이미 있는 요구 id의 빈틈은 이전과 무엇이 다른지 한 문장으로 적고, 그럴 수 없으면 다시 내지 않는다.

기존 번호형 문서는 통합 절(`## 5.`)도 이 단계가 완성한다.  [기존 템플릿](../domain-model/references/legacy-template.md)의 경계 및 결정 이력을 사용한다. 구형 `## 6. 결정 이력`은 결정과 ID를 보존하며 7절로 옮긴 뒤 6절을 완성한다.

이 단계는 [설계 해상도](../tactical-contract-review/references/design-granularity.md)에 머물고 나머지 세부는 구현으로 넘긴다.

통합 검토는 [하류 질문](../tactical-contract-review/references/downstream-needs.md)에 적힌 질문만 적용하고 그 밖의 이유로 되돌리지 않는다.

큰 계획 문서는 처음부터 끝까지 읽지 말고 [섹션 단위 읽기](../domain-model/references/scoped-reading.md)로 배정 범위만 읽는다.

요구사항이 `CONTEXT-MAP.md`·`CONTEXT.md`의 경계 선언이나 기존 코드와 충돌하면 경계를 다시 그려 피하지 말고 충돌 원문을 인용해 `owner_stage: requirements-fix` 빈틈 하나를 보고한다.
