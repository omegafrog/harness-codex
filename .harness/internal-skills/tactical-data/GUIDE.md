---
model_tier: low_performance
---
# tactical-data

실행 배정에 `document_draft_root`가 있으면 완성한 문서를 그 아래의 같은 상대 경로에 직접 쓴다. 실행기가 gate 통과 후 그 바이트를 정본에 반영한다. 결과에는 정본의 상대 경로를 적는다.

## 목적

설계가 정한 데이터를 **어디에, 어떤 규칙으로 보관하는지**만 정한다. `data.md`가 답하는 질문은 셋이다.

1. 무엇을 저장하고 어느 컨텍스트가 소유하는가 → `## 저장 상태`
2. 설계의 저장·연동 인터페이스가 각각 어떤 저장 상태나 외부 데이터에 닿는가 → `## 인프라 바인딩`
3. 요구가 고정한 보존·삭제·일관성 제약은 무엇인가 → `## 보존·일관성 제약`

다른 문서가 소유한 내용은 옮겨 적지 않고 필요하면 ID나 이름으로 가리킨다.

| 내용 | 소유 |
|---|---|
| 처리 순서, 업무 규칙, 실패 처리, 트랜잭션 경계, 인터페이스 시그니처, 값이 전달되는 경로 | `tactical-design.md` |
| 저장소·라이브러리 선택과 이유 | `technology.md` |
| 공개 요청·응답 | `api.md` |
| 컬럼·타입·인덱스, 클래스·파일 경로, 조립, migration 파일과 절차 | 구현(`tactical-code`) |

쓰다가 다른 문서의 빈틈을 찾으면 여기에 대신 채우지 않고 그 소유 stage의 빈틈으로 보고한다.

## 입력

요구사항, 완료된 `tactical-design.md`, `technology.md`의 저장 기술, 현재 저장 상태를 읽는다. `context.workspace.preflight.valid`가 `false`이면 차단한다. 기존 저장 상태의 이름과 소유자는 [code-research](../code-research/GUIDE.md)로 `code_researcher`에게 확인하고, 있으면 그대로 쓴다.

저장이 필요 없다는 점이 설계·요청·codebase에서 명확하면 근거를 기록한다. 사용자가 저장소를 언급하지 않았다는 이유만으로 생략하지 않는다. 보존 기간·개인정보·일관성처럼 결과가 달라지는 업무 결정이 비어 있을 때만 그 결정을 질문한다. 필요한 저장 기술이 `technology.md`에 없으면 `tactical-technology`의 빈틈으로 반환한다.

## 인프라 바인딩

`tactical-design.md`의 `인터페이스` 표 행마다 한 행을 쓴다. 필요한 인터페이스가 설계에 없으면 여기서 만들지 않고 소유 stage로 반환한다.

| 컨텍스트 | 인터페이스 | 데이터 매핑 |
|---|---|---|

- `컨텍스트`는 BC ID, `인터페이스`는 전술 설계 표의 이름 그대로다.
- `데이터 매핑`은 닿는 대상의 이름만 적는다. 저장 인터페이스는 `저장 상태` 표의 이름(표에 없으면 표에 먼저 더한다. 보관하는 원본 파일도 저장 상태다), 연동 인터페이스는 외부 시스템이나 상대 컨텍스트에서 주고받는 데이터의 이름이다. 닿는 데이터가 없으면 `해당 없음 — <근거>`를 적는다.
- outbound 인터페이스가 없으면 표 없이 `- 판정: 해당 없음 — <근거>`를 적는다.

## 보존·일관성 제약

제약은 기존 `data.md`가 아니라 `requirements.md`에서 찾는다. 기존 문서에 없던 제약도 요구에 있으면 적는다. 보관·보존·삭제·유지·기록·저장을 말하는 규칙을 검색해(예: `rg -n '보관|보존|삭제|지우|유지|기록|저장' requirements.md`) INV·EX 문장을 모두 확인하고, 데이터의 보관에 관한 것마다 한 행을 쓴다. **저장하지 말라**는 규칙도 제약이다. 화면 동작이나 처리 순서에 관한 규칙은 뺀다.

## 범위 추가 금지

이 stage는 기능을 추가하지 않는다. 저장할 값은 `tactical-design.md`의 Application Service 메서드(`AS-xx`) 또는 `requirements.md`의 BIZ/INV/EX/AC에 추적되어야 하며 추적되지 않는 상태는 만들지 않는다. "이 데이터를 저장할까요?" 같은 기능 포함 여부는 묻지 않는다. 저장 상태 표는 행마다 `근거` 열에 `AS-xx`나 요구 ID를 적는다.

## 완료 검사

결과를 제출하기 전, 독립 검토자를 시작하기 전에 `node .harness/scripts/harness-design-freeze-check.mjs --workspace-root <absolute workspace root> --execution-id <자신의 execution_id>`로 초안을 검사해 `ok: true`를 확인한다. 이 명령은 판정만 출력하고 문서를 고치지 않는다. 오류의 `owner_stage`가 이 stage이면 `data.md`만 고치고, 앞 stage이면 아래 형식으로 반환한다. 이 검사의 통과는 독립 계약 검토와 전체 설계 승인을 대신하지 않는다.

## 산출물

`docs/implementation/<plan-set-id>/data.md`를 [템플릿](references/template.md)의 절 목록 그대로 채운다. 현재 결정만 적고 재검토 서술, 변경 이력, 상류 변경 해설, commit hash는 쓰지 않는다. 재실행은 행을 제자리에서 고치고 더는 해당하지 않는 행을 삭제한다. 질문은 한 묶음의 `action_required/USER_DECISION_REQUIRED`로, 입력 누락은 `blocked/INPUT_MISSING`으로 반환한다.

앞선 전술 설계 stage의 산출물이 부족해 진행할 수 없으면 `blocked/DEPENDENCY_INCOMPLETE`로 반환하고 `result.owner_stage`(빈틈을 소유한 가장 앞 stage)와 `result.dependency_gap`(그 stage가 추가하거나 고쳐야 할 내용과 근거)을 반드시 적는다. 실행기는 둘이 없으면 반려하며, orchestrator가 사용자에게 묻지 않고 그 stage를 다시 열어 이 stage까지 순서대로 다시 진행한다. 업무 결정이 필요하면 이 코드가 아니라 `USER_DECISION_REQUIRED` 질문을 쓴다. `result.dependency_gap`에는 이번 검토 전체에서 찾은 빈틈을 모두 담고, 각 빈틈에 소유 요소 ID를 붙이며 `owner_stage`는 그중 가장 앞 소유 stage로 한다. 한 번에 일부만 돌려보내 하위 stage를 반복 재실행하지 않는다.

## 공통 도메인 조회

입력의 `domain_context_pack`이 있으면 필요한 후보부터 확인한다. 상세는 `node .harness/scripts/harness-domain.mjs get <ID>...`로 일괄 조회하고 후보가 부족하면 `discover` 또는 `search`로 범위를 넓힌다. 설계에 사용한 공통 정의의 ID를 근거로 남기고 범위는 확정 요구사항을 따른다.

이 단계는 [설계 해상도](../tactical-contract-review/references/design-granularity.md)에 머물고 나머지 세부는 구현으로 넘긴다.

되돌림 사유는 [checklist](../tactical-contract-review/references/checklist.md)(assignment의 `<checklist>` 블록) 항목에 해당하는 빈틈으로 제한한다.

큰 계획 문서는 처음부터 끝까지 읽지 말고 [섹션 단위 읽기](../domain-model/references/scoped-reading.md)로 배정 범위만 읽는다.

요구사항이 `CONTEXT.md`·`CONTEXT-MAP.md`나 기존 코드와 충돌해 저장 설계로 충족할 수 없으면 저장 구조를 우회해 만들지 말고, 충돌하는 두 문장을 인용해 `owner_stage: requirements-fix` 빈틈 하나를 보고한다.
