---
model_tier: low_performance
---
# tactical-technology

실행 배정에 `document_draft_root`가 있으면 완성한 문서를 그 아래의 같은 상대 경로에 직접 쓴다. 실행기가 gate 통과 후 그 바이트를 정본에 반영한다. 결과에는 정본의 상대 경로를 적는다.

## 목적

확정된 전술 설계로 구현을 시작하기 전에 필요한 runtime·framework·언어·라이브러리 결정을 정리한다. 기존 기술 선택 절차의 기준과 근거 검증을 재사용하되 결과는 이 workflow의 산출물로만 보관한다. 새 Product/Architecture Spec을 작성하지 않는다.

## 입력과 진행

사용자 요청, `CONTEXT.md`, 완료된 tactical design 산출물을 확인한다. 먼저 현행 저장소의 runtime, framework, dependency, 테스트 명령, 배포·운영 안내를 [code-research](../code-research/GUIDE.md)로 `code_researcher`에게 맡겨 조사한다. 사용 중인 stack은 유효한 후보로 포함한다. 이미 요구를 충족하는 기술 결정은 재사용하고 불필요한 선택은 만들지 않는다.

`.harness/internal-skills/technology-selection/GUIDE.md`의 기준 도출·후보 비교·공신력 있는 근거·불확실성 구분 원칙을 적용한다. 실행 환경이 달라지거나 운영 책임·비용·보안·데이터 제어·성능이 달라지는 중요 선택만 사용자에게 묻는다. 이미 쓰는 기술을 유지할 때도 이번 설계의 일을 하는 기술이면 실제 대안과 견준다.

대안은 기억이나 저장소 내용만으로 적지 않는다. 기술마다 웹 검색 도구로 다음 순서로 찾는다.

1. 후보 이름을 넣지 않고 할 일로 먼저 검색한다. 예: "Korean morphological analyzer comparison". 떠오르는 제품 이름을 검색어에 넣고 시작하면 아는 것만 다시 나온다. 기술마다 따로 검색하고, 제품을 나열한 비교 자료를 연다.
2. 결과에서 후보의 종류를 가른다. 예: 저장소 확장, 전용 저장소, 검색 엔진, 내장 라이브러리, 관리형 서비스. 종류마다 한 번씩 더 검색해 그 종류에서 널리 쓰이는 제품의 이름을 모은다. 널리 쓰인다고 아는 제품이 결과에 없으면 이때 이름으로 확인해 더한다. 검색에 우연히 걸린 낯선 제품만으로 채우지 않는다.
3. 견줄 후보마다 이득의 수치를 찾는다. `<제품 이름> benchmark`처럼 이름과 재는 값으로 검색해 공식 벤치마크·README·논문을 연다. 속도·정확도·자원 사용처럼 숫자로 말할 수 있는 이득은 숫자와 비교 대상·조건을 옮긴다. 찾은 숫자는 `공개 수치`에 적고, 찾아도 없으면 찾은 검색어를 적는다. 검색하지 않고 없다고 적지 않는다. 검색어는 실제로 실행한 것을 그대로 큰따옴표로 옮긴다. 이번에 새로 적은 검색어는 끝날 때 Harness가 네 검색 기록과 대조하고, 기록에 없으면 돌려보낸다.
4. 나온 후보를 모두 요구에 대 본다. 맞지 않는 것은 한 줄 이유로 빼고, 남은 것은 모두 견준다. 정해 둔 개수에서 멈추지 않는다.

고른 기술도 대안과 똑같이 조사한다. `requirements.md`에서 이 기술이 채울 요구의 원문을 읽고, 요구마다 그것을 채우는 기능의 문서 절을 열어 동작 방식·한도·기본값·수치를 확인한다. 여러 페이지를 한 번에 열면 첫 줄만 돌아오기 쉽다. 근거 페이지는 하나씩 열고, 긴 페이지는 페이지 안 찾기나 줄 위치로 그 절까지 가서 본문이 화면에 나온 것을 확인한 뒤에 쓴다. 읽지 못한 자료는 근거로 링크하지 않는다. 근거에는 읽은 원문 한 구절을 큰따옴표로 옮기며, 끝날 때 Harness가 네가 받은 웹 내용에 그 구절이 있는지 대조한다. 이미 쓰는 기술이라도 `고른 이유`에 요구마다 `채우는 방법`과 `근거`를 적는다. 이 조사 때문에 대안 검색을 줄이지 않는다.

견줄 후보의 공식 문서나 저장소를 열어 기능·정확도·성능·라이선스·유지 상태와 요구 충족 여부를 견준다. 후보마다 그 기술이 공식 자료에서 내세우는 이득을 수치와 조건까지 찾아 적고, 그 이득이 이 요구에 필요한지로 판단한다. 직접 재 보지 않았다는 말은 이유가 아니다. "이미 쓴다"나 "교체해야 한다"만으로 후보를 떨어뜨리지 않는다. 확인한 링크는 `technology.md`에 바로 적고 `knowledge/`에는 저장하지 않는다. 검색어에는 프로젝트 이름이나 비공개 내용을 넣지 않는다. 견준 결과 다른 후보가 요구에 분명히 더 맞으면 기존 기술이라는 이유로 덮지 말고 질문으로 돌려준다. 웹 검색을 쓸 수 없으면 대안을 지어내지 말고 그 사실을 빈틈으로 보고한다.

자료로 판정할 수 없는 중요한 선택만 한국어 한 묶음의 질문으로 반환한다. 답변을 요구하지 않은 기본값으로 기록하지 않는다.

## 구현 기술 결정과 면담 완료 조건

구현이나 티켓 발행 전에 이 stage가 실제 구현 가능한 기술 stack을 확정한다. 확정된 요구·전술 설계·저장소를 근거로 다음 체크리스트의 적용 여부를 먼저 판정한다. 적용되는 항목은 구체적인 제품·버전 범위 또는 실행 명령까지 정하고, 적용되지 않는 항목은 해당 없음과 근거를 기록한다.

- 애플리케이션 runtime과 버전 범위, 구현 언어 및 module/build/package 도구.
- 적용되는 서버/API와 UI의 framework 또는 의도적으로 framework를 사용하지 않는 방식, 실행·개발 명령.
- 영속 저장소와 database engine, 접근 client/driver 또는 ORM, migration 도구, transaction 방식. 저장하지 않는 경우 그 이유.
- 필요할 때 외부 통신·메시징 등 outbound 연동에 쓸 라이브러리.
- 구현에 사용할 단위 테스트 도구와 실제 실행 CLI, 필요 인프라와 실행 전제.

기존 프로젝트의 유효한 기술·명시된 사용자 선택을 우선 재사용한다. 근거 있는 일반 엔지니어링 선택과 명시적 위임은 사용자 선택인 것처럼 쓰지 않고 출처와 이유를 구별한다. UI/API/data 저장을 무조건 추가하지 않는다. 적용 여부가 불분명하면 관련 요구와 전술 설계부터 확인하고, 필요한 범위 여부가 여전히 불명확하면 질문한다. 구현에 필요한 항목을 단순히 `미정`으로 둔 채 `completed/OK`를 반환하지 않는다.

필수 체크리스트를 coverage로 삼아 [grill-with-docs](../grill-with-docs/GUIDE.md)를 batch mode로 실행한다. 질문 전 그 GUIDE와 `references/how-to-grill.md`를 읽고, 모든 항목을 `SETTLED`, `PARTIAL`, `UNRESOLVED`, `NOT_APPLICABLE`로 분류한다. 독립적인 미결정을 한 묶음으로 모으고, 호환되는 stack 조합과 근거·추천을 제시한다. 사용자의 재질문·이의·미확정 제안은 수용으로 간주하지 말고 답하거나 조사한 뒤 결정이 해소될 때까지 필요한 후속 질문을 반복한다. 명시적 위임은 존중하며 이미 정해진 선택을 반복 확인하지 않는다. 영역이 모두 `SETTLED` 또는 근거 있는 `NOT_APPLICABLE`이고 충돌·차단 질문이 없어야 면담과 stage를 완료한다. 이 stage의 문서 소유 범위는 아래 산출물 규칙을 그대로 따른다.

전술 설계의 처리와 outbound 인터페이스를 훑어, 필요한데 아직 정하지 않은 엔진·미들웨어·라이브러리·도구가 있는지 찾는다. 예를 들어 분석·검색·변환 단계가 있으면 runtime뿐 아니라 그 일을 할 구체 엔진도 정한다. 이미 쓰는 기술은 dependency 선언에서 버전을 확인한다. 쓰기 전에 dependency 선언의 라이브러리를 전술 설계의 처리와 맞대어, 문서 추출·변환·분석·모델 실행처럼 이번 설계의 일을 하는 것마다 `사용 기술` 제목이 있는지 확인한다. 체크리스트에 항목이 없는 기술도 빠뜨리지 않는다.

이 문서는 어떤 기술을 왜 쓰고 대안이 무엇이었는지만 정한다. 호출 순서, 클래스·메서드, 처리 절차, 트랜잭션 경계, 실패 처리는 전술 설계가 이미 정했으므로 다시 적지 않는다. 그 내용이 틀렸거나 빠졌으면 이 문서에 보충하지 말고 그 단계의 빈틈으로 보고한다.

## 범위 추가 금지

기술 선택은 확정된 요구와 설계를 구현하는 수단만 정한다. 요구에 추적되지 않는 기능·화면·endpoint·데이터를 기술 결정의 부산물로 만들지 않고, 범위 질문도 하지 않는다. 선택 근거는 `requirements.md`의 BIZ/INV/EX/AC나 `tactical-design.md`의 `AS-xx`·`CON-xx`를 인용한다.

## 산출물

문서는 [템플릿](references/template.md)의 절 목록을 그대로 유지해 채운다. 현재 결정만 적고 재검토·재확인 서술, 변경 없음 메모, 변경 이력, 상류 변경 해설, 조사한 저장소의 commit hash는 쓰지 않는다. 새 기술은 `사용 기술`에 제목 하나로 더하고 새 `##` 절을 만들지 않는다. 재실행은 필요한 기술·버전·명령이 바뀔 때만 그 기술을 고친다. 설계의 로직만 바뀌었으면 이 문서를 고치지 않는다. `docs/implementation/<plan-set-id>/technology.md`에 체크리스트의 적용 판정과 확정된 stack 및 버전 범위, 실제 실행·검증 명령과 전제, 쓰는 기술마다 용도, 요구별 고른 이유(채우는 방법과 링크가 있는 근거), 찾은 범위, 링크가 있는 대안과 그 기대 이득·안 쓴 이유, 일찍 뺀 후보, 감수할 단점, 확인일을 한국어로 기록한다. 구현에 필수인 미결정은 면담에서 해소하며, 비차단 불확실성은 명시한다. 계획 ID는 현재 worktree의 canonical `plan_set_id`를 사용한다. 필요하고 확인된 실행 방법 또는 infrastructure 전제가 달라질 때만 project-owned `.harness/agents/EXEC.md`의 관련 지침도 갱신한다. `unit-test-cli`에 적는 테스트 명령은 이 workspace에서 직접 한 번 실행해 본다(한 테스트로 좁혀도 된다). 실행되지 않는 명령은 적지 않고 실제로 실행되는 명령으로 바꾼다. 그 명령과 필요한 준비를 `.harness/agents/EXEC.md`에도 적고, 결과를 `result.test_runs`에 적는다. 필요한 코드나 인프라가 아직 없어 실행할 수 없는 명령만 `not_runnable`과 이유로 남긴다. 실행기가 완료 시 이 두 stage-owned 문서 경로만 자동 commit한다. 다른 파일을 수정하지 않는다.

Freeze가 읽는 표의 열 이름은 `항목 | 판정 | 결정·근거`다. `runtime`, `language-build`, `server-api`, `ui`, `storage`, `storage-access`, `migration`, `transactions`, `outbound`, `unit-test-tool`, `unit-test-cli`를 각각 한 행에 적는다. `SETTLED` 행에는 구체 결정과 근거를, `NOT_APPLICABLE` 행에는 적용되지 않는 이유를 적는다. 저장소 엔진은 `storage`에, 접근 client/driver/ORM 또는 파일 접근 방식은 `storage-access`에 적는다. 선언한 outbound 포트가 저장소 포트뿐이면 `outbound`에 해당 포트가 재사용할 저장 기술을 기록한다. 테스트 CLI는 모듈·인자까지 실제로 실행할 명령을 적는다. 서버/API 또는 UI를 framework 없이 구현하는 경우에도 구현 방식과 실행 명령을 `SETTLED`로 기록한다.

결과는 `completed/OK` 또는 `action_required/USER_DECISION_REQUIRED`다. 기술 선택 질문의 근거는 질문 결과에 적고 `answers.json`을 보존한다. 이 stage는 code, Product Spec, Architecture Spec, `docs/contracts/`를 수정하지 않는다.

앞선 전술 설계 stage의 산출물이 부족해 진행할 수 없으면 `blocked/DEPENDENCY_INCOMPLETE`로 반환하고 `result.owner_stage`(빈틈을 소유한 가장 앞 stage)와 `result.dependency_gap`(그 stage가 추가하거나 고쳐야 할 내용과 근거)을 반드시 적는다. 실행기는 둘이 없으면 반려하며, orchestrator가 사용자에게 묻지 않고 그 stage를 다시 열어 이 stage까지 순서대로 다시 진행한다. 업무 결정이 필요하면 이 코드가 아니라 `USER_DECISION_REQUIRED` 질문을 쓴다. 빈틈은 한 번에 모두 담는 규칙은 tactical-data/GUIDE.md의 `blocked/DEPENDENCY_INCOMPLETE` 단락을 따른다.

## 공통 도메인 조회

입력의 `domain_context_pack`이 있으면 필요한 후보부터 확인한다. 상세는 `node .harness/scripts/harness-domain.mjs get <ID>...`로 일괄 조회하고 후보가 부족하면 `discover` 또는 `search`로 범위를 넓힌다. 설계에 사용한 공통 정의의 ID를 근거로 남기고 범위는 확정 요구사항을 따른다.

이 단계는 [설계 해상도](../tactical-contract-review/references/design-granularity.md)에 머물고 나머지 세부는 구현으로 넘긴다.

큰 계획 문서는 처음부터 끝까지 읽지 말고 [섹션 단위 읽기](../domain-model/references/scoped-reading.md)로 배정 범위만 읽는다.

완료 반환 전에 assignment의 `<checklist>` 블록([checklist](../tactical-contract-review/references/checklist.md)) 항목에 답한다. 그 밖의 이유로는 되돌리지 않는다.
