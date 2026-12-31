# 실행 조율

정상 경로는 [SKILL.md](../SKILL.md)의 next/reply 루프다. 이 문서는 루프가 가리키는 세부 규칙만 둔다.

실행기 명령과 복구 방법은 `node .harness/scripts/harness.mjs next --help` 또는 `node .harness/scripts/harness.mjs reply --help`에서 확인한다.

## stage 실패와 결과 없는 종료

stage가 실패했거나 결과 없이 끝나면 실행기가 기록하고 `next`가 `recover` 또는 재실행 `spawn`을 준다. orchestrator는 그대로 따른다. 재실행 여부를 따로 판단하거나 "폐기하고 계속할지"를 묻지 않는다.

- stage 소유 dirty 문서는 실행기가 보존하고 이어 간다. 사용자에게 묻지 않는다.
- 프로젝트 소유 dirty 파일 충돌로 실행기가 거부할 때만 사용자에게 파일 목록을 보여 주고 commit 또는 stash를 요청한다. 실행기가 거부하지 않은 파일은 임의로 버리거나 되돌리지 않는다.

## 계획 발행 승인

`to-ticket` 완료 후 `ask`로 받은 승인 요약과 plan 경로를 한국어로 보여 주고 plan 문서는 열지 않는다. 사용자가 직접 승인한 경우에만 그 답 원문을 `reply --intent approve`로 넘긴다. 계획 수정 요청은 `--revise-text`·`--revise-stage to-ticket`으로 넘긴다.

## linked worktree 선택

workflow가 없는 primary checkout에서는 사용자 요청 원문을 `node .harness/scripts/harness.mjs next --request '<verbatim>'`로 넘긴다. 같은 요청의 linked worktree가 있으면 runner가 `ask`(code `WORKTREE_CHOICE`, 최대 4개 선택지)를 돌려주고 요청과 함께 기록한다. 선택지를 보여 준 뒤 `reply --text <verbatim> --intent <option id>`를 실행한다. 다음 새 session은 `next`의 `conversation`에서 이 질문과 요청을 받는다. `new`면 runner가 기록된 요청으로 compose하고, 기존 worktree면 그 경로를 돌려준다. 어느 쪽이든 `done`의 절대 경로를 안내하고 멈춘다. 일치하는 worktree가 없으면 runner가 바로 compose한다.

이미 linked worktree 안에서 받은 요청은 현재 workflow에 더하거나 바꾸는 것까지 그 위치에서 이어간다. 사용자가 별개라고 말한 workflow만 `primary_workspace_root`에서 새 worktree를 만든다. 새 workflow를 현재 linked worktree에 임의로 붙이지 않는다. 새 worktree를 만들었으면 절대 경로를 안내하고 멈춘다.

## 완료 승인 상세

- `discover`가 끝나면 결정 요약과 문서 경로를 보여 주고 멈춘다. 사용자가 진행하라고 해야 `requirements`를 시작한다. `requirements`는 완료 후 한 번 승인받는다. 전술 설계와 기술·UI·API·데이터 결정은 `tactical-data` 완료 후 한 번 승인받는다.
- 승인은 사용자의 실제 답일 때만 `--intent approve`로 넘긴다. 사용자 대신 답하지 않는다.
- `--intent unblock` 답은 현재 ask에 대한 사용자의 새 답이어야 한다. ask 이전 답을 재사용하면 runner가 `REPLY_NOT_FROM_USER`로 거부한다. transcript를 읽을 수 없으면(owner 세션·파일 없음 등) 거부하지 않고 수락하되 last-reply에 `verification.unverified`로 남긴다.
- 이미 저장된 답을 바꾸거나 끝난 stage에 사용자의 실제 답을 적용할 때는 `reply --revise-text '<사용자 답 원문>' --revise-stage <stage-id>`를 쓴다. 사용자가 바꿀 내용 없이 다시 돌려 달라고만 했으면 `--rerun true`를 붙인다(막힌 stage를 다시 돌리는 `--intent unblock`에도 같다). 그 말은 설계 수정 요청으로 전달되지 않는다.
- 사용자 문서의 문구를 찾으려고 파일을 grep·read하지 않는다. 제품 코드·테스트·Spec·계획·계약의 편집과 Git 작업은 소유 stage와 실행기에 맡긴다.
- frontend-implementation이 끝나면 stage 완료 출력의 `evidence`(스크린샷과 영상 경로)를 사용자 보고에 링크로 보여 준다.
