# 전술 설계 단계 공통 규칙

`domain-model`, `aggregate-design`, `application-service`, `context-boundary` 순으로 진행한다. 같은 `tactical-design.md`의 BC별 구성 요소를 소유 stage가 채우고 마지막 두 stage가 검토한다. 문서 구조는 [템플릿](template.md)을 따른다.

## 진입과 재개

- 입력의 `context.workspace.preflight.valid`가 `false`이면 그 `reason`으로 차단한다. 요구사항·이해관계자 분석·전술 설계·프로젝트 문서의 경로와 존재 여부는 `context.workspace.documents`를 그대로 쓴다.
- `stakeholder-analysis.md`가 `판정: 생략`이면 근거 경로와 함께 `completed / OK`를 반환한다. `requirements.md`가 없거나 `상태: fixed`가 아니면 `blocked / DEPENDENCY_INCOMPLETE`를 `owner_stage: requirements`로 반환하고, `dependency_gap`에 현재 `상태` 행(문서가 없으면 그 경로)을 인용한다. 사용자에게 묻지 않는다.
- 재개 시 이전 결과, 이미 작성된 설계와 실제 승인 답변을 읽고 빠진 작업부터 이어간다. `context.user_revision`이면 사용자 요청(feedback과 assignment의 User revision 블록)이 시키는 대로, 해당되는 모든 곳에 적용한다. 그 밖의 내용은 바꾸지 않는다. 형식 이동은 [구형 문서 절차](template.md#구형-문서)를 따른다. 예전 문서명 `domain-model.md`의 경로 이전은 실행기가 담당한다.
- 운영 중 사용자 요구의 범위를 추가하지 않는다. 모든 요소는 기존 `BIZ`, `INV`, `EX` 또는 `AC`에 추적돼야 한다. 범위 추가는 사용자가 요구사항 단계에서 결정한다.

<a id="no-new-scope"></a>
## 규칙 근거 확인

`requirements.md`의 해당 업무, 규칙, 예외, 완료 조건과 `diagrams/events/*.puml`의 이벤트 흐름을 읽고 연결된 승인·수정 답변 원문(`answers.json`, `question_id`)을 대조한다. 규칙의 발동 조건, 불변식이나 예외, 성공·실패 결과 중 빠진 정보가 있으면 문서의 소유 stage로 반환한다. 같은 판단을 모델 표·책임 표·Application Service에 여러 번 정의하지 않는다. 책임 표에서 정의하고 나머지 요소는 메서드와 요구 ID로 연결한다.

이미 확정된 동작의 사실이 불충분하거나 충돌하면 가장 앞선 소유 stage와 부족한 사실 및 근거를 기록한다. 요구사항 자체에 조건·예외·결과가 빠졌으면 `requirements-fix`, 관계와 결정 소유자가 불명확하면 `bounded-context`에 반환한다. Aggregate 일관성이나 호출 실패 시 사용자에게 보이는 결과처럼 설계를 바꾸는 업무 판단은 확정 근거를 먼저 찾는다. `aggregate-design`과 `application-service`는 이미 승인된 범위 안에서 실제 설계 선택이 남았을 때만 업무 결과의 차이, 권장안과 이유를 한 묶음의 한국어 질문으로 `action_required / USER_DECISION_REQUIRED`를 반환할 수 있다. 답변이 고정 요구사항을 바꾸거나 규칙·예외를 추가하면 답변 근거와 함께 `requirements-fix`로 반환한다. 변경된 요구사항은 다시 확정하고 사용자 승인을 받은 뒤 전술 설계에 반영한다.

## 프로젝트 문서

- 용어는 `CONTEXT.md`와 요구사항 용어 표에서 찾는다. 새 개념에는 [용어 생애주기](../../domain-modeling/references/language-lifecycle.md)를 적용한다.
- `docs/architecture/domain-model.md`는 프로젝트에 어떤 도메인 모델이 있고 어떤 의미와 구조를 갖는지 설명한다. 영향받는 모델에 이름과 의미, 소속 Context, Entity·Value Object·Aggregate와 Root 여부, 식별자·생명주기, 주요 상태·행위, 중요한 모델 관계와 핵심 불변식을 필요한 만큼 간결하게 기록한다. 구현 확인 사실은 `implemented`, 아직 구현되지 않은 승인 설계는 `accepted-target`으로 구분한다. 대표 소유 코드 경로와 해당 전술 설계 링크를 필요한 경우 둔다.
- AS별 호출 순서·분기·실패 처리, 포트·트랜잭션 상세, 검색·평가 절차, 작업 진행 상황, AS 목록과 장문의 코드 줄·조사 증거는 이 문서에 옮기지 않는다. 상세는 `tactical-design.md`에, Context 사이 책임·관계는 `CONTEXT-MAP.md`에 둔다. 영향받는 기존 항목에서 이번 변경과 관련된 중복 설명은 요약하거나 해당 문서 링크로 바꾸고, 다른 모델과 프로젝트 고유 내용은 보존한다. 각 stage는 모델 자체가 바뀔 때만 이 문서를 갱신한다.
- 지속되는 결정은 적용된 요소에서 `docs/adr/`의 구체적인 Markdown 파일이나 문서 절을 링크한다. 이미 같은 결정을 담은 ADR이 있으면 그 위치를 사용한다. 새로 기록할 때 결정, 근거(요구·답변 ID), 결과와 영향을 받는 경계를 적고 문서의 다른 결정을 보존한다. 실제로 바꾼 ADR·프로젝트 문서·클래스 다이어그램 파일은 결과의 workspace artifact에 개별 경로를 싣는다.
- `domain_context_pack`이 있으면 먼저 후보를 확인한다. 상세는 `node .harness/scripts/harness-domain.mjs get <ID>...`로, 후보가 부족하면 `discover` 또는 `search`로 조회한다. 사용한 공통 정의 ID를 근거로 남긴다.

<a id="automatic-rewind-to-the-owner"></a>
## 소유 stage로 반환

`blocked / DEPENDENCY_INCOMPLETE`의 `result.owner_stage`에 가장 앞선 **이전** 소유 stage를, `result.dependency_gap`에 그 stage가 변경할 요소·누락·근거를 기록한다. 실행기는 `launch --stage-id <owner_stage> --reopen-for <blocked execution_id>`로 해당 stage를 다시 열고 뒤 stage를 순서대로 갱신한다. 수정과 무관한 확정 결정은 유지한다. 반환하는 stage는 소유 stage의 요소를 쓰지 않는다. 이전 문서명 이동은 반환 중에도 실행기가 보존한다.

반환하기 전에 이 stage의 검토 대상 전체(요구된 모든 호출·Application Service·사용 포트·규칙 행)를 한 번 끝까지 훑는다. 첫 빈틈에서 멈추지 않고, 발견한 모든 빈틈을 `dependency_gap`에 모아 한 번에 반환한다(`owner_stage`는 그중 가장 앞선 소유 stage이고, 빈틈마다 소유 stage를 함께 적는다). 빈틈마다 요소 ID(`AS-xx`·포트·요구 ID)와 필요한 변경을 적는다. 소유 stage가 일부만 고쳐 돌아오면 이전에 반환한 항목이 해소됐는지와 이번 수정이 새로 만든 불일치가 없는지까지 전체를 다시 훑는다. 빈틈을 하나씩 나눠 반환하면 소유 stage와 뒤 stage가 그 횟수만큼 다시 실행된다.

<a id="pre-submit-check"></a>
## 제출 전 검사

`node .harness/scripts/harness-domain-model-check.mjs --workspace-root <absolute workspace root>`는 문서의 `checkWorkspaceTacticalDesign` 검사만 실행하며 제출 결과의 `rule_coverage`는 확인하지 않는다. `tactical-design`은 제출할 결과 JSON을 `--result <result JSON path>`로 함께 전달해 전체 규칙 범위도 검사한다. 이때 실행기 gate와 같은 방식으로 이전 출력의 항목을 이어 붙여 판정하며 `carry_source`가 원천 실행 id다. 실행 중인 stage의 초안을 읽으며, 결과 JSON의 `errors[].owner_stage`가 소유 stage다. 단계는 `completed / OK`를 반환하기 전에 이 검사를 실행하고, 자기 stage가 소유한 finding을 같은 실행 안에서 고친 뒤 다시 실행한다. 앞선 stage가 소유한 finding은 `blocked / DEPENDENCY_INCOMPLETE`와 `result.owner_stage`로 위 반환 규칙을 따른다. 뒤 stage가 소유한 finding(아직 쓰지 않은 문서 포함)은 이 단계가 고치지 않는다. 검사 명령은 판정을 바꾸지 않으며 실행기 gate가 최종 판정이다.

<a id="relaunch-after-a-block"></a>
## 최종 검증과 차단 후 재개

실행기는 `context-boundary`의 `completed / OK`가 제출되면 `harness-domain-model-check.mjs`로 고정 요구와 설계 문서의 정합성을 확인한 뒤 완료를 기록한다. 실패한 결과에 `gate_error`와 각 finding의 `owner_stage`가 반환된다. 차단된 stage를 재개할 때는 이전 오류를 참고하되 현재 문서에서 `node .harness/scripts/harness-domain-model-check.mjs --workspace-root <absolute workspace root>`를 실행하여 여전히 발생하는 오류를 근거로 삼는다. 소유 stage에서 바로 고칠 수 있는 오류는 수정하고, 앞 단계가 담당하는 오류는 위 반환 규칙을 적용한다.
