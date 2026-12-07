# 실행 조율

정상 경로는 [SKILL.md](../SKILL.md)의 next/reply 루프다. 이 문서는 루프가 가리키는 세부 규칙만 둔다.

## stage 실패와 결과 없는 종료

stage가 실패했거나 결과 없이 끝나면 실행기가 기록하고 `next`가 `recover` 또는 재실행 `spawn`을 준다. orchestrator는 그대로 따른다. 재실행 여부를 따로 판단하거나 "폐기하고 계속할지"를 묻지 않는다.

- stage 소유 dirty 문서는 실행기가 보존하고 이어 간다. 사용자에게 묻지 않는다.
- 프로젝트 소유 dirty 파일 충돌로 실행기가 거부할 때만 사용자에게 파일 목록을 보여 주고 commit 또는 stash를 요청한다. 실행기가 거부하지 않은 파일은 임의로 버리거나 되돌리지 않는다.

## 계획 발행 승인

`to-ticket` 완료 후 `ask`로 받은 승인 요약과 plan 경로를 한국어로 보여 주고 plan 문서는 열지 않는다. 사용자가 직접 승인한 경우에만 그 답 원문을 `reply --intent approve`로 넘긴다. 계획 수정 요청은 `--revise-text`·`--revise-stage to-ticket`으로 넘긴다.

## linked worktree 선택

primary checkout에서 등록된 linked worktree가 있으면 먼저 기존 worktree에서 계속할지 새 workflow를 시작할지 묻는다. 기존을 선택하면 `linked_worktrees`의 절대 경로·branch·요청·상태를 보여 주고, 고른 경로로 이동해 orchestrator를 다시 호출하도록 안내한 뒤 멈춘다. 새 workflow를 선택하면 `primary_workspace_root`에서 compose를 실행한다. 문구 일치를 요구하지 말고 답의 뜻으로 선택을 판단한다.

이미 linked worktree 안에서 현재 workflow를 계속하라는 요청은 그 위치에서 이어간다. 새롭거나 별개의 workflow는 `primary_workspace_root`에서 새 worktree를 만든다. 새 workflow를 현재 linked worktree에 임의로 붙이지 않는다. 새 worktree를 만들었으면 절대 경로를 안내하고 멈춘다.

## 완료 승인 상세

- 요구사항 stage(stakeholder-analysis~requirements-fix)는 stage별 승인 없이 진행하고 `bounded-context` 완료 후 한 번 승인받는다. 전술 설계와 기술·UI·API·데이터 결정은 `tactical-data` 완료 후 한 번 승인받는다.
- 승인은 사용자의 실제 답일 때만 `--intent approve`로 넘긴다. 사용자 대신 답하지 않는다.
- 이미 저장된 답을 바꾸거나 끝난 stage에 사용자의 실제 답을 적용할 때는 `reply --revise-text '<사용자 답 원문>' --revise-stage <stage-id>`를 쓴다.
- 사용자 문서의 문구를 찾으려고 파일을 grep·read하지 않는다. 제품 코드·테스트·Spec·계획·계약의 편집과 Git 작업은 소유 stage와 실행기에 맡긴다.
