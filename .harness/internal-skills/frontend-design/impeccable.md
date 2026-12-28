# Impeccable 사용 규칙 (frontend 단계 공통)

`vendor/impeccable/`은 공식 impeccable skill의 고정 사본이다(수정 금지). public skill로 설치하지 않으며, 프로젝트에 이미 있는 impeccable(`.agents/skills`, `.claude/skills` 등)과 섞지 않는다.

## 실행

- skill 문서의 `<skill-base-dir>/scripts/impeccable <verb>`, `.agents/skills/impeccable/...`는 모두 `node .harness/scripts/harness-impeccable.mjs <verb>`(cwd는 `workspace_root`)로 바꿔 실행한다. 문서 경로는 `.harness/internal-skills/frontend-design/vendor/impeccable/`을 기준으로 읽는다.
- 브라우저나 긴 임시 경로가 필요한 실행은 `node .harness/scripts/harness-native-command.mjs ... -- node .harness/scripts/harness-impeccable.mjs <verb>`로 감싼다.
- `vendor/impeccable/SKILL.md`의 Setup을 따라 `context`를 세션당 한 번 실행한다. `reference/`는 지금 단계에 필요한 파일만 읽고 전체를 읽지 않는다.
- 첫 실행은 network로 engine을 받는다(고정 버전, sha256 검증, `~/.impeccable/harness`). 실행할 수 없으면 playbook 문서는 그대로 따르고, 확인하지 못한 검사를 결과에 적는다.

## 우선순위

사용자 요청·승인 요구사항 > 프로젝트 design system(DESIGN.md, token, 공유 컴포넌트, 기존 UI) > impeccable > Harness의 일반 취향 문구. 기존 시각 정체성은 계승하며, 사용자가 redesign을 요청하지 않으면 바꾸지 않는다. Harness 계약(단계 산출물, UI Copy Restraint, 접근성, viewport 정책, Figwright 흐름)은 그대로 지킨다.

## PRODUCT.md와 DESIGN.md

- 둘 다 프로젝트 소유다. DESIGN.md는 프로젝트에 하나만 둔다.
- 프로젝트 root, `.agents/context/`, `docs/`, `docs/design/`에 이미 있으면 그 파일을 쓴다. 옮기거나 복제하지 않는다. `context`가 한쪽만 읽었으면 다른 쪽은 파일을 직접 읽는다.
- 없어서 새로 만들 때는 `docs/design/PRODUCT.md`, `docs/design/DESIGN.md`다(공식 기본 위치인 root 대신).
- 기존 내용은 사용자 결정 없이 덮어쓰거나 고치지 않는다. `CONTEXT_STALE`은 결과에 한 줄로 보고만 하고, `context`가 요구하는 고정 마무리 문장은 단계 결과에 넣지 않는다.
- `.impeccable/`의 runtime 파일은 Git 제외 대상이다. 공유 파일(`config.json`, `design.json`, `critique/ignore.md` 등)은 사용자가 관리하며 단계가 임의로 만들지 않는다.

## 공식 사용법과 다른 점

| 공식 | Harness 단계 | 이유 |
| --- | --- | --- |
| `serve-question` 결정 페이지 | [mock 질문](references/style-options.md)을 `action_required`로 반환. `shape`의 확인은 HTML 시안과 `screen_mock` 질문으로 받는다 | worker는 대화형 서버를 유지할 수 없다 |
| 하위 agent(critique, finish 등) | 호출하지 않는다. 독립 `critique`는 별도 agent인 `frontend-visual-review`가 맡고, 나머지는 `reference/degraded/`의 대체 절차나 문서의 순차 절차를 따른다 | 단계 worker는 중첩 agent를 만들지 않는다 |
| live mode, `pin` | 사용하지 않는다 | 장기 실행 서버, public skill 생성 |
| design hook 설치, hook 설치 제안 | 설치하지 않고 제안은 무시한다. 정해진 시점에 `detect`를 실행한다 | Harness hook과 충돌한다 |
| `context`가 출력하는 `MANUAL_DETECTOR_REQUIRED`의 launcher 직접 실행 명령 | 그 명령 대신 `node .harness/scripts/harness-impeccable.mjs detect ...`를 실행한다 | 설치본 launcher에는 실행 권한이 없고, 직접 실행하면 wrapper의 telemetry/update 차단이 빠진다 |
| 자체 갱신 | 하지 않는다 | 고정 commit을 Harness 갱신으로 바꾼다 |
| 사용 통계 질문(`USAGE_QUESTION_FIRST`) | 실행기가 `DO_NOT_TRACK`으로 끈다. 사용자 대신 동의하거나 전송하지 않는다 | 사용자만 결정할 수 있다 |
| 계정 연동·업로드·외부 roll/card 조회 | 실행기가 허용한 verb만 실행하고, 사용자의 impeccable 로그인과 분리된 폴더를 쓴다. 로그인하지 않는다. `concept-seed` 등 network verb는 사용자가 새 시각 세계를 요청한 경우에만 쓴다 | 외부 전송 최소화 |
