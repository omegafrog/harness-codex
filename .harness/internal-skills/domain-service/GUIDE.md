---
model_tier: implementation
---
<!-- 내부 workflow 전용. 사용자 공개 스킬로 등록하지 않는다. -->

# domain-service

실행 배정에 `document_draft_root`가 있으면 완성한 문서를 그 아래의 같은 상대 경로에 직접 쓴다. 실행기가 gate 통과 후 그 바이트를 정본에 반영한다. 결과에는 정본의 상대 경로를 적는다.

`aggregate-design`이 자연스러운 Entity·Value Object 소유자를 찾지 못한 도메인 판단을 구현 가능한 메서드로 정의한다. [공통 절차](../domain-model/references/deepening.md)에 따라 입력의 준비 상태를 확인한 뒤 [템플릿](../domain-model/references/template.md)의 BC별 모델 표와 규칙 책임 표를 채운다.

1. 확정 요구사항, 적용된 사용자 답변과 앞 단계의 소유 모델을 대조한다. 다른 Entity나 Value Object가 자연스럽게 소유할 수 있는 규칙은 `domain-model`이나 `aggregate-design`으로 반환한다.
2. 필요한 Domain Service만 모델 표에 추가한다. 판단에 필요한 정보는 값 또는 모델 타입의 입력으로 받고 도메인 결과와 거절 조건을 메서드에 표시한다. 저장, 이벤트 전달, transaction, 외부 호출과 업무 순서 조율은 `application-service`의 책임이다.
   - 규칙 책임 크기: 행은 규칙 ID·소유 모델·근거 링크 하나·담당 메서드만 싣고 판정은 짧은 구절 하나로 쓴다. 규칙 문장을 다시 쓰지 않는다.
3. 실제 발동 조건, 불변식·예외, 결과를 확인한 INV·EX마다 책임 표에 이 모델과 실제 메서드를 연결한다. 이전 stage가 소유한 규칙 행은 그대로 둔다. 근거가 부족하면 가장 앞선 소유 stage에 반환하고 서비스·규칙을 만들어 채우지 않는다.
4. 변경한 전술 설계와 프로젝트 모델 행·ADR을 workspace artifact로 보고한다.
5. `completed / OK`를 반환하기 전에 [제출 전 검사](../domain-model/references/deepening.md#pre-submit-check)에 따라 `node .harness/scripts/harness-domain-model-check.mjs --workspace-root <absolute workspace root>`를 실행한다. 이 stage가 소유한 finding은 제출 전에 고쳐 다시 검사하고, 앞선 stage의 finding은 `owner_stage`로 반환하며, 뒤 stage의 finding은 무시한다.

기존 번호형 문서는 [기존 템플릿](../domain-model/references/legacy-template.md)의 Domain Service 및 관련 결정 이력을 사용한다.
