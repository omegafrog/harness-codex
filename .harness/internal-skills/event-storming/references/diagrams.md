# 이벤트 다이어그램

`event-storming`이 서브도메인 후보마다 하나, 서브도메인 간 하나를 PlantUML로 쓰고 직접 렌더한다. 이 그림이 이벤트 흐름의 유일한 원본이다. `requirements.md`에는 이벤트 표를 두지 않는다. 근거(정상 시나리오, 채택한 `CAND`, 요청 문구)가 없는 단계를 그리지 않는다.

## 파일

- 위치는 `docs/specs/<plan-set-id>/diagrams/events/`다. 서브도메인 후보마다 `SD-xx.events.puml`, 서브도메인 간 이벤트는 `cross-subdomain.events.puml`이다. `.svg` 렌더는 커밋하지 않는다.
- `.puml`이 유일한 편집 원본이자 유일하게 커밋하는 다이어그램 파일이다. `.svg`는 문법 검증용 임시 결과이므로 링크·커밋하지 않는다.
- 제목, 행위자, 이벤트, 정책 같은 설명 텍스트는 한글로 쓰고 ID와 PlantUML 키워드는 원형을 유지한다. 원본 첫 줄 주석에 포함한 `SD`·`BIZ` ID를 적는다.
- 이벤트와 정책에는 `EVT-01`, `POL-01`, 상태 전이에는 `TRN-01`을 앞에 붙인다. 번호는 요구사항마다 문서 전체에서 하나뿐이고 지운 번호는 다시 쓰지 않는다. `requirements.md`의 머리글이 이 폴더를 링크한다.
- 외부 URL이나 워크스페이스 밖을 가리키는 `!include`는 쓰지 않는다.

## 서브도메인 후보별 다이어그램

행위자별 swimlane 활동 다이어그램이다. 레인은 그 서브도메인 `BIZ`의 행위자, 이벤트와 정책이 놓이는 `업무`, 사용한 외부 시스템 순으로 둔다. 업무 순서대로 `명령 → 도메인 이벤트 → 정책`을 잇고, `BIZ`의 첫 명령에 그 `BIZ` 이름을 노트로 붙인다. 이벤트가 없는 `BIZ`는 `이벤트 없음 — 이유`를 노트로 남긴다. 명령은 기본색, 이벤트는 주황 `#FFB84D`, 정책은 보라 `#D9C2FF`로 칠한다.

```plantuml
@startuml
' SD-01 게시판 이벤트 흐름: BIZ-01 게시글 작성, BIZ-02 게시글 삭제
title SD-01 게시판 이벤트 흐름
skinparam shadowing false
skinparam defaultFontName sans-serif
legend right
  |= 모양 |= 뜻 |
  | 흰색 | 명령 |
  | <back:#FFB84D>주황</back> | 도메인 이벤트 |
  | <back:#D9C2FF>보라</back> | 정책 |
endlegend

|회원|
|업무|
|외부 시스템|

|회원|
start
:게시글을 올린다;
note right: BIZ-01 게시글 작성
|업무|
#FFB84D:EVT-01 게시글이 작성됨;
#D9C2FF:POL-01 정책: 작성되면 목록에 올린다;
|회원|
:게시글을 삭제한다;
note right: BIZ-02 게시글 삭제
|업무|
#FFB84D:EVT-02 게시글이 삭제됨;
#D9C2FF:POL-02 정책: 삭제되면 딸린 댓글도 지운다;
|외부 시스템|
:알림 서비스에 통지한다;
stop
@enduml
```

## 서브도메인 간 다이어그램

반응이 다른 서브도메인에 있는 이벤트만 그린다. 서브도메인은 사각형, 이벤트는 발생 쪽에서 받는 쪽으로 가는 화살표다. 라벨에는 이벤트와 받는 쪽 반응을 함께 쓴다.

```plantuml
@startuml
' 서브도메인 간 이벤트 흐름: SD-01, SD-02
title 서브도메인 간 이벤트 흐름
skinparam shadowing false
skinparam defaultFontName sans-serif
left to right direction
rectangle "SD-01 게시판" as SD01
rectangle "SD-02 신고 처리" as SD02
SD01 --> SD02 : EVT-02 게시글이 삭제됨\n→ 그 글의 미처리 신고를 닫는다
@enduml
```

## 렌더

1. Java와 Graphviz가 필요하다. PlantUML jar는 `${XDG_CACHE_HOME:-~/.cache}/harness-codex/plantuml/plantuml-1.2024.7.jar`에 둔다. 없으면 `node .harness/tools/plantuml-bootstrap.mjs`가 고정 버전을 받아 해시를 검증하고 경로를 출력한다.
2. 파일마다 `node .harness/tools/plantuml-render.mjs --workspace <workspace_root> --jar <jar> <파일>.puml`을 실행한다. 같은 위치에 `.svg`가 생기지만 문법 검증용일 뿐이므로 확인 뒤 지우고(또는 untracked로 둔다) 커밋하지 않는다.
3. 종료 코드가 0이 아니면 그 다이어그램은 실패다. 문법 오류는 오류 그림이 든 `.svg`를 남기므로 지우고, 메시지가 가리키는 행의 `.puml`을 고쳐 다시 렌더한다.
4. Java, Graphviz, jar를 쓸 수 없거나 받을 수 없으면 `blocked` / `ENVIRONMENT_UNAVAILABLE`로 렌더러의 메시지를 반환한다. 렌더가 실패한 채로 완료하지 않는다.
