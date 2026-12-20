---
model_tier: low_performance
---
# tactical-data

실행 배정에 `document_draft_root`가 있으면 완성한 문서를 그 아래의 같은 상대 경로에 직접 쓴다. 실행기가 gate 통과 후 그 바이트를 정본에 반영한다. 결과에는 정본의 상대 경로를 적는다.

## 목적

요청된 application state의 저장 계약과 바운디드 컨텍스트의 outbound 인터페이스를 실행 코드에 연결할 구현 계약을 확정한다. 저장 상태가 없어도 외부 시스템 또는 다른 컨텍스트를 호출하면 그 인터페이스의 구현 계약을 작성한다.

## 입력

요청, 완료된 tactical design, `tactical-technology`와 `tactical-api` 결과, 현재 모델·저장소·database migration 관례를 읽는다. `context.workspace.preflight.valid`가 `false`이면 차단한다. 현행 모델·저장소·migration 조사는 [code-research](../code-research/GUIDE.md)로 `code_researcher`에게 맡긴다. 기존 domain owner, table/schema, repository와 transaction convention을 먼저 재사용한다.

먼저 tactical design의 `기존 진입점` 표를 확인한다. 기존 동작에 붙는 요구사항마다 행이 있는지, 저장 계약이 표의 `이번 요구가 바꾸는 점`과 맞는지 본다. 행이 빠진 요구사항은 모든 ID를 모아 `application-service` 소유 발견 하나로 돌려보낸다. 표 형식은 [템플릿](../domain-model/references/template.md)를 따른다.

디자인 freeze 전에 `technology.md`가 tactical-technology 체크리스트의 모든 적용 항목을 정했는지 확인한다. 특히 구현에 필요한 runtime·언어·framework, 저장소 client/driver, 테스트 도구·실행 CLI가 비었거나 `미정`이면 `blocked/DEPENDENCY_INCOMPLETE`로 `result.owner_stage: tactical-technology`와 구체적인 `result.dependency_gap`을 반환해 발행 전에 소유 stage를 다시 열게 한다. 해당 없는 영역은 근거를 확인하며 여기서 임의로 기술을 고르지 않는다.

전술 설계와 요청 또는 현재 codebase 근거로 상태 저장이 필요 없다는 점이 명확하면 근거를 기록한다. 단순히 사용자가 저장소를 언급하지 않았다는 이유로 생략하지 않는다. 필요 여부가 불분명하거나 선택이 data retention, privacy, consistency, 비용, 장애 복구를 바꾸면 그 결정만 질문한다. 저장 기술의 필수 결정이 빠졌으면 그 결정을 소유한 `tactical-technology`로 빈틈을 반환한다.

## 인프라 바인딩

`tactical-design.md`의 컨텍스트별 `인터페이스` 표와 `사용 인터페이스`를 실제 Application Service 메서드에서 대조한다. 저장 Aggregate를 읽고 쓰는 Repository, 외부·다른 컨텍스트를 호출하거나 이벤트를 발행하는 인터페이스를 연결한다. 트랜잭션은 기존 실행 경계로 충분한지 확인하고 설계가 실제 사용을 정한 경우만 별도 인터페이스를 연결한다. 기존 공개 인터페이스·구현·조립을 먼저 찾아 그대로 쓸 수 있는지 확인한다. 필요한 인터페이스가 설계에 빠졌으면 소유 stage로 빈틈을 반환한다.

각 use case에서 생성·변환된 필수 값이 호출과 저장을 거쳐 이후 소비자에게 전달되는 경로를 처음부터 끝까지 대조한다. 단계마다 입력·출력, 전달하는 포트와 메서드, 저장 필드와 버전, 게시·교체 경계, 실패와 기존 상태 보존을 해당되는 경우 확인한다. 예를 들어 분석 결과를 저장해야 한다면 분석기 출력이 게시 메서드의 입력과 저장 필드에 실제로 매핑되는지 확인한다. 기존 구현 재사용은 문서의 선언만 믿지 않고 현재 코드의 시그니처·저장 방식·트랜잭션·호출 연결을 확인한다. 빠진 값이나 연결은 이 문서에서 필요한 확장 계약으로 구체화하고, 기술 선택이 빠졌으면 `tactical-technology`, 전술 인터페이스 자체가 빠졌으면 그 소유 stage로 반환한다. 구현에 필요한 결정을 기존 행에 간결하게 적고, 해당하지 않는 경로나 중복 설명을 만들지 않는다.

컨텍스트별 형식(`<!-- tactical-design: context-components-v1 -->`)의 `data.md`에 `## 인프라 바인딩`을 만들고, 사용하는 인터페이스마다 다음 열로 한 행을 작성한다.

| 컨텍스트 | 인터페이스 | 시그니처 | 소유 위치 | 사용 메서드 | 실패 계약 | 인터페이스 경로 | 구현체 | 구현체 경로 | 기술·구현 선언 | 조립 위치 | 데이터 매핑 | 트랜잭션 공유 |
|---|---|---|---|---|---|---|---|---|---|---|---|---|

- `컨텍스트`는 BC ID다. `컨텍스트`와 `인터페이스` 열은 전술 설계 표의 이름대로 직접 적는다. `시그니처`·`소유 위치`·`사용 메서드`·`실패 계약`은 Harness가 전술 설계 표의 값으로 채우므로 옮겨 적지 않고 `-`로 둔다. 구현체는 해당 시그니처와 실패 계약을 구현한다.
- `인터페이스 경로`와 `구현체 경로`는 저장소 상대 파일 경로다. 관례상 같은 파일이면 같은 경로를 적는다. `구현체`에는 구체 타입, 함수, 모듈이나 framework 선언에서 쓰는 이름을 적는다.
- `기술·구현 선언`에 선택 기술과 구현이 사용하는 구체 선언(예를 들어 Query/ORM·외부 클라이언트 API·메시지 publisher), `조립 위치`에는 적용할 실제 상대 파일 경로와 factory·등록 심볼 등 연결 지점을 적는다. 기존 구현을 재사용할 때도 같은 위치를 적는다.
- `데이터 매핑`에 저장·송수신하는 데이터 종류와 구현체가 변환하는 오류 종류를 이름 수준으로 적고 컬럼 타입, migration·조립 절차는 쓰지 않는다. `트랜잭션 공유`에 시작·종료 위치와 공유하는 세션·client·transaction 또는 독립 호출 근거를 적는다. 해당 사항이 없으면 그 열에 `해당 없음 — <근거>`를 적는다.
- outbound 인터페이스가 없으면 `## 인프라 바인딩` 아래에 표 없이 `- 판정: 해당 없음 — <근거>`를 적는다. 저장 여부는 본문에 따로 적는다.

## 범위 추가 금지

이 stage는 기능을 추가하지 않는다. 저장할 entity·값은 `tactical-design.md`의 Application Service 메서드(`AS-xx`) 또는 `requirements.md`의 BIZ/INV/EX/AC에 추적되어야 하며 추적되지 않는 상태는 만들지 않는다. 범위 질문("이 데이터를 저장할까요?" 같은 기능 포함 여부)은 하지 않는다. `data.md`의 저장 상태 표(`소유 컨텍스트`, `저장 상태`, `최소 값 및 제약`)에는 `근거` 열을 두고 행마다 `AS-xx`나 요구 ID를 적는다. Aggregate를 저장하는 행에는 사용하는 Repository 인터페이스도 인용한다.

이 stage는 마지막 구현 설계 stage이므로 완료 시 실행기가 design-freeze gate(`node .harness/scripts/harness-design-freeze-check.mjs --workspace-root <absolute workspace root>`)를 한 번 실행한다. 결과를 제출하기 전에 `node .harness/scripts/harness-design-freeze-check.mjs --workspace-root <absolute workspace root> --execution-id <자신의 execution_id>`로 자신의 초안을 검사해 `ok: true`를 확인한다. 이 명령은 `시그니처`·`소유 위치`·`사용 메서드`·`실패 계약` 셀을 전술 설계 값으로 채우고 채운 셀을 출력한다. `api.md` endpoint가 `AS-xx`·요구 ID에 추적되는지(`UNTRACED_ITEM`), 모든 BIZ가 `AS-xx` use case와(사용자 행위자가 있으면) endpoint·화면에 연결되는지(`REQUIREMENT_UNCOVERED`), 컨텍스트별 설계의 각 인터페이스에 추적 가능한 구현 계약이 있는지(`INFRASTRUCTURE_BINDING_*`)를 본다. 오류의 `owner_stage`가 이 stage이면 `data.md`만 고치고, 앞 stage이면 `blocked/DEPENDENCY_INCOMPLETE`로 `owner_stage`·`dependency_gap`을 적어 반환한다(추적되지 않는 항목은 그 소유 stage가 제거하고, 덮이지 않은 요구는 소유 stage가 추가한다). 이 형식 검사의 통과는 독립 계약 검토와 전체 설계 승인을 대신하지 않는다.

동결 검사는 독립 검토자를 시작하기 전에 먼저 돌린다. 이 검사가 `data.md`의 계약 칸을 채우므로, 검토 뒤에 채워지면 검토가 낡은 것이 된다.

완료 전에 별도의 fresh read-only `tactical_contract_reviewer`가 [계약 검토 GUIDE](../tactical-contract-review/GUIDE.md)에 따라 구현 가능성을 독립 검토한다. Codex 작업자는 `fork_turns: none`과 assignment에 적힌 `tactical_contract_reviewer`의 `model`·`reasoning_effort`로 reviewer를 직접 시작한다. assignment가 없으면 `.harness/harness.yaml`의 `agents.codex.<model_tier>_model`·`_reasoning_effort`를 읽는다(`<model_tier>`는 계약 검토 GUIDE frontmatter 값). `workspace_root`, `plan_set_id`, `execution_id`만 전달하고 작성자의 대화나 통과 주장을 전달하지 않는다. documents·scope·검토 대상 id는 Harness가 reviewer 시작 시 주입하므로 프롬프트에 옮겨 적지 않는다. `design_consistency_reviewer`도 같은 방식으로 `fork_turns: none`과 assignment에 적힌 값으로 시작한다. Claude Code stage 작업자는 `Agent`를 사용할 수 없으므로 초안을 완성한 뒤 보통의 `completed/OK` JSON을 제출한다. 실행기가 `REVIEW_REQUIRED` handoff를 반환하면 메인 오케스트레이터가 같은 실행의 초안에 대해 독립 reviewer를 시작한다. reviewer의 `verdict`와 `findings`는 실행기 hook이 실제 시작·종료와 문서 및 코드 snapshot에 연결해 기록한다. `pass`와 빈 findings가 현재 초안 및 코드에 대해 기록돼야 완료한다. `revise`에서 이 stage 소유 누락은 `data.md`만 고친 후 새 reviewer로 재검토하고, 선행 stage 소유 누락은 가장 앞선 `owner_stage`와 구체적인 `dependency_gap`을 담아 `blocked/DEPENDENCY_INCOMPLETE`로 반환한다. 이 검토에 별도의 사용자 승인은 없다. 승인된 전체 전술 설계로 티켓을 작성하기 전에 기존 전체 설계 승인 절차는 그대로 따른다.
검토는 병렬 shard로 나눈다. 배정(assignment)이 알려 준 개수만큼 fresh `tactical_contract_reviewer`를 하나씩 동시에 시작한다(개수를 모르면 tactical design의 AS·interface 표 행 18개마다 하나, 행 수가 불확실하면 하나). 각 reviewer의 shard와 id 범위는 Harness가 배정한다. 설계가 그대로면 이전 execution의 shard 결과가 이어지므로, 게이트가 shard 누락·미검증 id를 알리면 그 shard마다만 fresh reviewer를 병렬로 시작한다.

## 산출물

문서는 [템플릿](references/template.md)의 절 목록을 그대로 유지해 채운다. 현재 결정만 적고 재검토·재확인 서술, 변경 없음 메모, 변경 이력, 상류 변경 해설, 조사한 저장소의 commit hash는 쓰지 않는다. 새 주제나 AS는 기존 표의 행으로 더하고 새 `##` 절을 만들지 않는다. 재실행은 행을 제자리에서 고치고 더는 해당하지 않는 행을 삭제한다. `docs/implementation/<plan-set-id>/data.md`에 적용 범위와 근거 및 인프라 바인딩을 기록한다. 필요하면 데이터 소유자, 필요한 entity/value shape, 저장·일관성 경계, migration/retention 제약을 포함한다. 적용이 없으면 사용자 요청·전술 설계 또는 관찰한 codebase 근거를 남긴다. 질문은 한 묶음의 `action_required/USER_DECISION_REQUIRED`로 반환한다. 입력 누락은 `blocked/INPUT_MISSING`으로 반환한다. 실행기가 완료 시 이 stage 소유 문서만 자동 commit한다. 업무 규칙이나 Spec 문서를 만들지 않는다.

앞선 전술 설계 stage의 산출물이 부족해 진행할 수 없으면 `blocked/DEPENDENCY_INCOMPLETE`로 반환하고 `result.owner_stage`(빈틈을 소유한 가장 앞 stage)와 `result.dependency_gap`(그 stage가 추가하거나 고쳐야 할 내용과 근거)을 반드시 적는다. 실행기는 둘이 없으면 반려하며, orchestrator가 사용자에게 묻지 않고 그 stage를 다시 열어 이 stage까지 순서대로 다시 진행한다. 업무 결정이 필요하면 이 코드가 아니라 `USER_DECISION_REQUIRED` 질문을 쓴다. `result.dependency_gap`에는 이번 검토 전체에서 찾은 빈틈을 모두 담고, 각 빈틈에 소유 요소 ID를 붙이며 `owner_stage`는 그중 가장 앞 소유 stage로 한다. 한 번에 일부만 돌려보내 하위 stage를 반복 재실행하지 않는다.

## 공통 도메인 조회

입력의 `domain_context_pack`이 있으면 필요한 후보부터 확인한다. 상세는 `node .harness/scripts/harness-domain.mjs get <ID>...`로 일괄 조회하고 후보가 부족하면 `discover` 또는 `search`로 범위를 넓힌다. 설계에 사용한 공통 정의의 ID를 근거로 남기고 범위는 확정 요구사항을 따른다.

이 단계는 [설계 해상도](../tactical-contract-review/references/design-granularity.md)에 머물고 나머지 세부는 구현으로 넘긴다.

되돌림 사유는 [checklist](../tactical-contract-review/references/checklist.md)(assignment의 `<checklist>` 블록) 항목에 해당하는 빈틈으로 제한한다.

큰 계획 문서는 처음부터 끝까지 읽지 말고 [섹션 단위 읽기](../domain-model/references/scoped-reading.md)로 배정 범위만 읽는다.

요구사항이 `CONTEXT.md`·`CONTEXT-MAP.md`나 기존 코드와 충돌해 저장 설계로 충족할 수 없으면 저장 구조를 우회해 만들지 말고, 충돌하는 두 문장을 인용해 `owner_stage: requirements-fix` 빈틈 하나를 보고한다.
