---
name: orchestrator
description: Coordinate a Harness workflow when the user invokes $orchestrator or /orchestrator, and continue an active workflow when the current user message answers its question, approves its result, requests a revision, or resumes it. Do not invoke for unrelated requests or Harness installation and updates.
main_session: true
---

# orchestrator

새 workflow는 Codex의 `$orchestrator` 또는 Claude Code의 `/orchestrator` 호출로 시작한다. 활성 workflow가 답변·승인·수정·재개를 기다리면 호출어 없는 자연어도 대화와 workflow 상태로 해석해 이어간다. 사용자의 실제 문구를 실행기에 그대로 넘기며, 일시정지·중단 요청 뒤에는 재개하지 않는다.

## 현재 요청에 맞는 경로

신규 요청이나 재개 시 현재 디렉터리에서 `node .harness/scripts/harness-context.mjs --entry`를 실행한다. 맞는 `next`가 있으면 우선한다. 필요한 세션이 `session_verified: false`이면 대화를 확인할 수 없다고 알리고 멈춘다.

사용자가 활성 workflow의 특정 단계를 다시 열거나 수정하라고 하면 [workflow-rewind](../workflow-rewind/SKILL.md)를 따른다(`references/coordination.md`). 

Harness 설치·업데이트·진단은 현재 checkout의 [Harness Maintenance](../../../.harness/internal-skills/harness-maintenance/GUIDE.md)를 따르며 workflow를 만들지 않는다. 새 workflow는 진입 명령이 안내한 `setup` 또는 [workflow-compose](../../../.harness/internal-skills/workflow-compose/GUIDE.md)로 시작한다. 제품 경로 검증·독립 E2E·legacy 구현 직접 요청일 때만 `references/capability-routing.md`를 연다.

primary checkout에 등록된 linked worktree가 있으면 기존 worktree 계속 여부를 먼저 묻는다. linked worktree 안의 계속 요청은 그 위치에서 잇고, 새·별개 workflow는 `primary_workspace_root`에서 만든다. 절차는 `references/coordination.md`의 “linked worktree 선택”을 따른다.

## 실행과 확인

정상 경로는 이 문서로 진행한다. reference와 result 파일은 열지 않고, stage의 GUIDE·schema·산출물 본문을 읽지 않고 반환된 `status`·`code`·요약·artifact 경로·질문·`next`로 조율한다. 오류 `next`가 지목한 파일만 연다.

1. Claude Code는 stage마다 `Agent` 한 번만 호출한다(`subagent_type: "workflow_stage"`). 사용자 답·수정도 같은 호출이다. 긴 원문은 아래 줄에 쓰고 옵션 값에 `@body`를 둔다.
   - stage 실행: `harness-stage: <stage> [launch 옵션]`(`--plan`·`--feedback` 등)
   - 질문·승인에 대한 사용자 답: 승인하려는 뜻일 때만 `harness-stage: approve`, 열린 질문 전부 추천안이면 `recommended`, 그 밖의 질문 답은 `answer` + 다음 줄에 선택 JSON(`[{"question_id":"…","option_id":"…"}]`, 자유 답은 `option_id` 대신·함께 `text`) + 그 아래 줄에 원문
   - 완료된 결과에 대한 사용자 수정 요청: `harness-stage: revise <소유 stage-id>` + 아래 줄에 원문. 소유 stage가 없거나 맞지 않으면 실행기가 수정 가능한 stage 목록을 돌려준다. 사용자가 고칠 문구를 파일에서 찾아 옵션으로 만들지 않는다.

   hook이 launch·bind·결과 기록을 하고 작업자가 `format_error`·`gate_error`를 고친 뒤 Agent가 compact envelope를 돌려준다. launch·bind·finish는 직접 실행하지 않고 envelope의 `next`를 따른다. hook 거부는 시작된 것이 없으며 사유의 `next`·되묻는 요청을 따른다.
2. (Codex 전용) `node .harness/scripts/harness-native-stage.mjs launch --stage-id <stage>`에 필요한 준비 옵션만 전달한다. 모델·effort 지정은 `--stage-binding`을 먼저 적용한다. 새 `execution_id`마다 `next.spawn`대로 fresh native 서브에이전트를 시작한다. `launch`가 `assignment_path`를 반환하면 그 경로 하나와 `receive_command`만 전달하고(없을 때만 `guide`·`input_path`·`schema_path`와 제공된 답변·피드백 경로), `bind`는 실행하지 않는다(SubagentStart hook이 bind한다). 바로 `wait_agent`로 결과를 기다리고 `next.finish`로 검증하며, `finish`가 worker 미bind(`NOT_BOUND`)를 알리거나 `launch`가 `bind_required`를 반환할 때만 `next.bind`를 실행한다. `format_error`나 `gate_error`는 같은 작업자에게 돌려준다(`gate_error`는 `retry_input`·`feedback_path` 포함).
3. `owner_stage`가 앞 단계면 오류·envelope의 `next`(`--reopen-for`)를 따른다. 오류의 `why`·`next`·`user_decision`을 사용하고 Harness 소스·state 파일은 읽지 않는다.

## 사용자 결정과 완료

- 반환된 `questions`(제목·맥락·선택지별 label·effect·example, 추천 표시와 `reason`)를 파일 없이 한국어로 보여 주고 기다린다. 확인 질문은 대화로 답한다. 답의 뜻은 orchestrator가 판단해 선언(선택 JSON·`recommended`·`approve`·`revise <stage-id>`)과 원문을 넘긴다(Claude Code: `harness-stage: …`, Codex: `harness-native-stage.mjs answer --text '<원문>' [--choices '<JSON>' | --intent recommended|approve]`). 처리 내용을 알리고, 불확실하면 묻는다.
- `completed/OK`인 stage가 끝나면 실행기 `next`를 따른다. 전술 설계와 기술·UI·API·데이터 결정은 중간 승인 없이 진행하고 `tactical-data` 완료 후 전체 설계를 한 번 승인받는다. 다른 흐름에서는 반환된 `result.summary`와 모든 artifact 경로를 한국어로 보여 주고 최종 승인을 묻는다. 사용자가 승인할 때까지 다음 stage, 다음 ticket, 완료 gate를 실행하지 않는다. 뜻이 승인이면 `approve`(`--intent approve`)로 원문을 넘기고 처리 결과의 다음 단계만 실행한다. 승인이 아닌 수정 요청은 소유 stage를 골라 `revise`로 넘긴다(Codex: `launch --stage-id <stage> --user-revision true --feedback '<원문>'`). 특수 승인 gate와 E2E 실패 뒤 규칙은 `references/coordination.md`의 “완료 승인 상세”를 따른다.
- 요청 범위의 남은 단계만 순서대로 진행하고, 완료 gate 통과 시 전체 완료를, 일시정지·대기면 그 상태를 보고한다.
