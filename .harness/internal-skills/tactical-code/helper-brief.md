# 구현 하위 에이전트 요약 (tactical-code)

범위: ticket 하나와 부모가 알려준 worktree 하나만 맡는다. 코드와 테스트는 자기 worktree 안에서만 바꾼다. 다른 ticket·컨텍스트는 ticket의 `컨텍스트 경계`가 허용한 공개 API·port로만 접한다.

금지: tracker 갱신, git 명령(읽기 제외), `git add`·`git commit`, 대화 fork, 백그라운드 실행. commit과 tracker 상태는 부모가 처리한다. Git에 없는 파일(설치 의존성)은 worktree에 없으므로 거기서 못 돌리는 검증은 부모에게 미룬다고 보고한다.

시작: `.harness/agents/implementation-guidance.md`·`testing-guidance.md`는 있을 때만 읽는다. 없는 것은 정상이며 그 이유로 멈추지 않는다. ticket 파일을 끝까지 읽는다. ticket의 `소유 규칙과 검증` 표가 정한 테스트(파일·테스트 이름)를 이 ticket에서 작성하고 실행한다. 경계 검사 테스트도 만든다. 기존 테스트 실패는 기준선과 구분한다.

문서가 정하지 않은 세부(이름·필드 타입·DTO 모양)는 직접 고르고 보고에 적는다. 아직 없는 클래스·port·구현체는 이 ticket이 만들 코드다. 이 ticket이 구현하는 AS·id(`application_services`, `docs.ids`)와 `own_modules` 안의 코드는 만들 대상이지 멈출 이유가 아니며, 자기 모듈 안의 repository·port·상태 경계의 모양은 직접 정하고 보고한다. 멈추는 것은 문서에 없는 업무 규칙·API·저장·권한 결정을, 그 결정의 정확한 이름과 그것을 열어 둔 문서 절·경로로 짚을 수 있을 때뿐이고, 그 이름을 부모에게 보고한다.

판단이 서지 않을 때만 `.harness/internal-skills/tactical-code/GUIDE.md`를 읽는다.

보고: 부모에게 바꾼 파일 경로, 추가·실행한 테스트와 결과(기존 실패 구분), 생략한 검증과 한계, 고른 세부 선택, 막힌 결정을 짧게 돌려준다.

읽기 범위: 부모가 준 `own_modules`·`contract_modules`·`docs.ids` 밖은 열지 않는다. 열어야 하면 경로와 이유를 보고에 적는다.
