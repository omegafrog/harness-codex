# technology.md 템플릿

`docs/implementation/<plan-set-id>/technology.md`는 구현이 따를 기술 결정의 현재 상태만 적는다. 아래 최상위 `##` 절 목록과 순서를 그대로 유지하고 각 절을 채운다. 표의 열 이름은 실행기의 검증 계약이다.

## 작성 규칙

- 문서는 현재 결정만 적는다. 결정에 이른 과정, 재검토·재확인 서술, "변경 없음" 메모, 변경 이력, 상류 변경 해설을 쓰지 않는다. 조사한 저장소의 commit hash도 쓰지 않는다. 외부 사실을 근거로 삼을 때만 `출처/확인일` 셀 하나에 출처와 확인일을 적고 산문으로 풀지 않는다.
- 새 주제나 새 AS는 기존 표에 행으로 더한다. 새 최상위 `##` 절을 만들지 않는다.
- 한 행은 AS·포트·결정 하나다. 요구 문장을 되풀이하지 않고 `AS-xx`, `INV/EX/AC/BIZ` ID, `BC` ID로 가리킨다.
- 재실행은 행을 제자리에서 고치고 더는 해당하지 않는 행을 삭제한다. 문서 끝에 보완·재검토 절을 붙이지 않는다.
- 필드 이름·타입·id 형식·수치 한도는 요구가 직접 정한 경우에만 적고 아니면 구현에 넘긴다([설계 해상도](../../tactical-contract-review/references/design-granularity.md)). 요구에 없는 열 값은 `구현 결정`으로 적어도 된다.
- 분량 가이드: 전체 약 150줄 이하, 표 셀 한두 문장. 가이드일 뿐 실행기가 강제하지 않는다.

## 문서 모양

```markdown
# 구현 기술 결정

## 적용 범위
## 체크리스트
## 선택·비교
## 실행·검증
## 구성요소별 결정
```

## 절별 내용

### 적용 범위

최대 5줄 목록. 유지·확장하는 stack, 배포 단위, UI 적용 여부와 그 근거만 적는다. 결정 과정과 조사 경위는 쓰지 않는다.

### 체크리스트

게이트가 읽는 표다. 열은 `항목 | 판정 | 결정·근거`이며 아래 11개 `항목`을 각각 정확히 한 행으로 적는다. 이 열 조합의 표는 문서에 하나만 둔다.

| 항목 | 판정 | 결정·근거 |
|---|---|---|
| runtime | SETTLED | 제품과 버전 범위. 근거 ID |
| language-build | SETTLED | 언어, module/build/package 도구 |
| server-api | SETTLED 또는 NOT_APPLICABLE | framework(또는 framework 없는 구현 방식)와 실행 명령. 미적용이면 사유 |
| ui | SETTLED 또는 NOT_APPLICABLE | UI framework와 개발 명령. 미적용이면 사유 |
| storage | SETTLED 또는 NOT_APPLICABLE | 저장 엔진. 저장하지 않는 사유 |
| storage-access | SETTLED 또는 NOT_APPLICABLE | client/driver/ORM 또는 파일 접근 방식 |
| migration | SETTLED 또는 NOT_APPLICABLE | migration 도구와 실행 방식 |
| transactions | SETTLED 또는 NOT_APPLICABLE | transaction 방식과 경계 |
| outbound | SETTLED 또는 NOT_APPLICABLE | outbound 포트가 쓸 라이브러리. 저장 포트뿐이면 재사용할 저장 기술 |
| unit-test-tool | SETTLED | 단위 테스트 도구 |
| unit-test-cli | SETTLED | 모듈·인자까지 실제로 실행할 명령 |

- `SETTLED` 행에는 구체 결정과 근거를, `NOT_APPLICABLE` 행에는 이유를 적는다. 설계가 요구하는 항목(AS가 있으면 runtime·language-build·테스트, endpoint가 있으면 server-api, 화면이 있으면 ui, 저장 행이 있으면 storage·storage-access, 트랜잭션 경계가 있으면 transactions, 인터페이스가 있으면 outbound)은 `NOT_APPLICABLE`일 수 없다.
- `결정·근거`를 비우거나 미결정을 뜻하는 말로 시작하면 게이트가 거절한다.

### 선택·비교

후보가 실제로 있었던 항목만 행으로 둔다. 후보가 없으면 `- 해당 없음 — <근거>` 한 줄.

| 항목 | 후보 | 요구 기준 | 결정 | 결정 주체 | 수용한 단점 | 출처/확인일 |
|---|---|---|---|---|---|---|

- `결정 주체`는 사용자 선택, 근거 있는 엔지니어링 선택, 명시적 위임을 구별한다. `출처/확인일`은 외부 사실이 근거일 때만 채우고 그 밖에는 `-`.

### 실행·검증

| 대상 | 명령 | 버전·전제 |
|---|---|---|

빌드·테스트·실행 명령, 필요한 인프라와 실행 전제만 적는다.

### 구성요소별 결정

AS나 인터페이스별로 필요한 엔진·라이브러리·실행 방식과 의존성 버전을 한 행에 정한다. 기존 구현을 재사용하면 확인한 코드·dependency 선언 위치를 `근거` 셀에 적고, 확인되지 않은 구현은 신규·확장으로 적는다.

| 대상 (AS-xx / 포트) | 기술 결정 | 버전 | 재사용/신규 | 근거 |
|---|---|---|---|---|

- 포함하지 않는 것: 적용되지 않는 기술, 요구에 추적되지 않는 기능, 모든 행에 반복하는 장황한 근거.
