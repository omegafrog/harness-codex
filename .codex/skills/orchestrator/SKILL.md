---
name: orchestrator
description: Coordinate a Harness workflow when the user invokes $orchestrator or /orchestrator, and continue an active workflow when the current user message answers its question, approves its result, requests a revision, or resumes it. Do not invoke for unrelated requests or Harness installation and updates.
main_session: true
---

# orchestrator

새 workflow는 Codex의 `$orchestrator` 또는 Claude Code의 `/orchestrator` 호출로 시작한다. 활성 workflow가 답변·승인·수정·재개를 기다리면 호출어 없는 자연어도 대화와 workflow 상태로 해석해 이어간다. 사용자의 실제 문구를 실행기에 그대로 넘기며, 일시정지·중단 요청 뒤에는 재개하지 않는다.

## 현재 요청에 맞는 경로

사용자가 Harness 설치·업데이트·진단을 요청하면 활성 workflow나 `pending_ask`보다 유지보수를 우선한다. 현재 checkout의 [Harness Maintenance](../../../.harness/internal-skills/harness-maintenance/GUIDE.md)를 바로 읽고 실행한다. workflow 완료를 기다리거나 `next`·`reply`를 실행하지 않는다.

Harness 원본 자체의 수정 요청도 활성 workflow보다 우선하며 현재 checkout에서 직접 처리한다. 기존 대기 질문의 답으로 해석하거나 workflow를 임의로 진행하지 않는다.

대기 질문이 있어도 이 workflow에 더하거나 바꿀 것을 말하면 그 질문의 답을 먼저 요구하지 말고, 원문을 `next --request`로 넘긴 뒤 반환된 `instruction`을 따른다. 활성 workflow에 대한 답변·승인·수정·계속 요청이면 진입 명령 없이 바로 `node .harness/scripts/harness.mjs next`나 `reply`를 실행한다. 새 대화라 직전 질문을 모르면 `next`가 먼저다. 그 밖의 신규 요청이거나 `next`가 활성 workflow를 찾지 못하면 현재 디렉터리에서 `node .harness/scripts/harness-context.mjs --entry`를 실행한다. 사용자가 기존 workflow의 worktree를 명시하거나 연결된 세션으로 지정하면 그 worktree에서 같은 명령을 실행한다. 주 대화의 실제 신원이 확인되면 대화를 처음 연 디렉터리가 달라도 해당 worktree에서 재개한다. 아래 옵션 요청을 먼저 구분하고, 그 외에는 맞는 `next`를 우선한다. 출력에 `pending_ask`가 있고 이번 사용자 턴이 실제 답일 때만 요청을 다시 묻지 말고 원문 그대로 `node .harness/scripts/harness.mjs next --request '<사용자 메시지>'`로 넘긴다. 필요한 세션이 `session_verified: false`이면 대화를 확인할 수 없다고 알리고 멈춘다.

사용자가 활성 workflow의 특정 단계를 다시 열거나 수정하라고 하면 [workflow-rewind](../workflow-rewind/SKILL.md)를 따른다(`references/coordination.md`).

Harness 설치·업데이트·진단은 현재 checkout의 [Harness Maintenance](../../../.harness/internal-skills/harness-maintenance/GUIDE.md)를 따르며 workflow를 만들지 않는다. 새 workflow는 진입 명령이 안내한 `setup` 또는 [workflow-compose](../../../.harness/internal-skills/workflow-compose/GUIDE.md)로 시작한다. 제품 경로 검증·독립 E2E·legacy 구현 직접 요청일 때만 `references/capability-routing.md`를 연다.

workflow가 없는 primary checkout에서는 사용자 요청 원문을 그대로 `node .harness/scripts/harness.mjs next --request '<verbatim>'`로 넘긴다. 같은 요청의 linked worktree가 있으면 runner가 `ask`로 선택지를 주고, 답은 `reply --text <verbatim> --intent <option id>`로 넘긴다. compose와 선택 해석은 runner가 한다. linked worktree 안에서 받은 요청은 호출어로 시작해도 그 worktree의 workflow에 대한 것이므로 그 위치에서 `next --request`로 넘긴다. 사용자가 별개의 workflow를 새로 만들라고 말했을 때만 `primary_workspace_root`에서 시작한다. 절차는 `references/coordination.md`의 “linked worktree 선택”을 따른다.

## 시작·재개 옵션

`--entry`와 `next`의 `capabilities`를 확인한다. 기능 설명이나 현재 옵션만 묻는 경우 `--entry`의 정보로 답하고 workflow를 진행하거나 대기 질문에 답한 것으로 기록하지 않는다.

- **빠른 수정:** `capabilities.quick_fix`의 접두어(`빠른 수정:` 또는 `quick fix:`)로 사용자가 시작한, 기존 계약 안의 작은 요청은 원문 그대로 `next --request`에 전달한다. 오케스트레이터가 접두어를 만들어 붙이거나 기존 workflow를 바꾸지 않는다. 모드가 `escalated`이면 표준 흐름으로 돌아간 이유만 설명하고 그 결과의 `kind`를 따른다. 작은 변경에서 사용자가 절차를 줄이고 싶다고 하면 이 옵션을 한 줄로 안내한다. API·스키마·권한·컨텍스트 경계가 바뀌는 일에는 제안하지 않는다.
- **속도 계측:** `capabilities.workflow_timing.enabled`가 실제 상태다. 사용자가 계측을 명시적으로 선택했을 때만 시작 요청에 `--timing on`을 붙인다(`off`로 해제). 진행 중 옵션만 바꿔 달라고 하면 현재 worktree에서 `next --timing on|off --timing-only`를 실행한다. 이 동작을 답변이나 승인으로 전달하지 않는다. 같은 worktree의 후속 `next`·`reply`에서는 저장된 값을 사용하므로 플래그를 매번 붙이지 않는다. 느린 원인을 물으면 계측이 꺼져 있을 때만 켤 수 있다고 짧게 안내하고, 동의 없이 켜지 않는다. `kind: timing`은 옵션만 저장된 결과다. 상태를 알려 주고 기존 질문을 유지한다.

## 중단된 실행 인계

사용자가 이전 실행을 중단하고 다른 대화에서 이어가라고 하면, 기존 workflow의 worktree에서 `node .harness/scripts/harness.mjs next --take-over`를 실행한다. 실행기가 이전 실행의 종료를 확인하고 같은 단계를 새 execution으로 실행한다. `next`가 재시도 한도를 넘긴 `WORKER_FAILED` recover를 돌려준 뒤 사용자가 계속·재개를 요청하면(의도는 직접 판단하고 불분명할 때만 묻는다) 사용자에게 명령을 안내하지 말고 직접 `node .harness/scripts/harness.mjs next --take-over`를 실행한다. `TAKEOVER_REFUSED`가 나오면 `reason`과 필요한 조치를 한국어로 알린다. 이전 실행이 아직 진행 중이면 종료한 뒤 같은 명령을 다시 실행한다.

사용자가 다른 provider(예: claude-code)가 소유한 workflow를 승인·질문 대기 중에 이 대화에서 이어가라고 명시적으로 요청할 때만 `node .harness/scripts/harness.mjs next --transfer-owner`를 실행한다. 단계 worker가 실행 중이면 쓰지 않는다. `TRANSFER_REFUSED`가 나오면 `reason`을 한국어로 알린다.

사용자가 실행 중인 단계를 멈추거나 일시중지하라고 하면 `node .harness/scripts/harness.mjs next --pause`를 실행한다(`--cancel-current`는 단계를 다시 시작하므로 쓰지 않는다). 반환된 `instruction`대로 처리(이미 제출된 결과가 있으면 `RESULT_RECORDED`로 기록만 되고 중단할 worker는 없다)하고 한국어로 알린 뒤 턴을 끝낸다.

종료 증거가 없고 사용자가 해당 실행을 명시적으로 중단하고 다시 시작하라고 요청하면, `node .harness/scripts/harness.mjs next --cancel-current`를 실행한다. 실행기는 현재 execution ID를 읽고 잠금 안에서 같은 실행인지 다시 확인한다. 실행기가 해당 ID에 worker가 할당되지 않았음을 확인한 후 기존 작업 파일을 유지하며 같은 단계를 다시 시작한다.

이미 시작한 Codex worker가 있는데 같은 `spawn`이 반복되면 worker를 추가로 만들지 않는다. `next`가 `worker_return`과 `input`을 반환하면 기존 execution 입력을 worker에 전달한다. 직접 worker를 찾았으면 실제 worker 경로로 `node .harness/scripts/harness.mjs next --bind-worker <worker-path>`를 실행하고, 응답의 `input`과 `receive_command`를 같은 worker에 전달한다. 같은 worker에 다시 인계할 때도 같은 `--bind-worker` 명령을 사용한다. Worker는 결과 JSON 하나를 `receive_command`에 제출하고, 오케스트레이터는 제출 뒤 `next`를 실행한다.

## next/reply 루프

workflow가 준비되면 `node .harness/scripts/harness.mjs next`를 실행하고 반환된 `kind`만 따른다. Codex에서는 실행기 명령이 끝날 때까지 `exec` 한 번으로 기다린다: 첫 줄 `// @exec: {"yield_time_ms": 300000}`, 이어서 `let r = await tools.exec_command({cmd, workdir, yield_time_ms: 30000}), out = r.output; while (r.session_id) { r = await tools.write_stdin({session_id: r.session_id, chars: "", yield_time_ms: 30000}); out += r.output; } text(out);`. stage의 GUIDE·schema·산출물 본문과 Harness 소스·state 파일은 읽지 않는다.

실행기는 작업자가 해결할 수 있는 환경 차단과 미완료 구현을 제한적으로 다시 배정한다. `spawn`이나 `worker_return`을 사용자 승인 대기로 바꾸지 않는다. 실제 `ask`가 반환된 경우에만 질문하며, 이전 차단 요약을 현재 상태로 단정하지 않는다.
오케스트레이터는 턴 사이 기억이 없다고 보고, 사용자 턴마다 새 세션이어도 `next` 출력(`conversation`의 직전 질문·답 포함)에만 의존한다.

worker에는 실행기가 반환한 `assignment_path`·`input`·`feedback_path`·`receive_command`만 전달한다. 오케스트레이터가 직접 지시를 덧붙여 assignment나 GUIDE를 좁히거나 덮어쓰지 않는다. 테스트나 다른 검증을 건너뛰게·삭제하게·실행하지 않게 하거나 범위를 줄이는 지시가 그 예다. worker가 중간 메시지나 질문을 보내면 assignment와 GUIDE를 따르고 실제 사용자 결정은 결과로 보고하라고만 답한다. 진짜 사용자 결정은 실행기의 `ask`로만 사용자에게 전달된다.

사용자가 독립 검토의 상세 내용이나 근거를 요청하면 `node .harness/scripts/harness.mjs next --review`로 현재 실행의 기록된 리뷰 전문을 읽어 전달한다. `REVIEW_REQUIRED`는 독립 리뷰가 해결되지 않은 상태이며 설계 승인으로 우회하지 않는다.

진행 중인 worker가 있으면 같은 사용자 턴을 유지한다. 상태 안내만 하고 최종 답변을 보내거나 사용자의 재개 입력을 기다리지 않는다. Codex에서는 `collaboration.wait_agent`를 `timeout_ms: 600000`으로 불러 worker 알림을 기다리고, timeout이나 중간 메시지라면 다시 기다린다. 짧게 여러 번 확인하지 않는다. 호출마다 이 대화 전체를 다시 읽는다. worker가 종료하거나 결과 제출을 알리면 `next`를 실행해 실제 상태를 확인한다. `next`가 `wait`이면 같은 방식으로 계속 기다리고, `worker_return`이면 기존 worker에 인계한 뒤 다시 기다린다. 사용자 질문은 실행기가 실제 `ask`를 반환한 경우에만 보여 준다. 사용자가 중단을 요청한 경우는 예외다.

- `spawn`: 현재 세션의 네이티브 서브에이전트 생성 도구를 호출한다. `subagent_type`은 도구 이름이 아니라 생성 인자다. Codex에서 직접 호출 가능한 `collaboration.spawn_agent`가 제공되면 `task_name`에 반환된 `task_name`을 그대로(이름을 새로 짓지 않는다), `agent_type`에 `subagent_type`을, `reasoning_effort`에 `effort`를, `message`에 `prompt`를 전달하고 `fork_turns: "none"`과 지정된 `model`을 사용한다. 이 도구는 `ALL_TOOLS` 검색 결과에 나타나지 않을 수 있다. `prompt`는 여러 줄이어도 그대로 전달한다. Codex worker는 이 메시지만으로 스스로 등록하고 과제를 읽는다. 생성 뒤에는 연결이나 추가 전달 없이 바로 기다리고, 끝나면 `next`를 실행한다. `instruction`이 `--bind-worker`를 지시할 때만 따른다. Claude Code에서는 서브에이전트가 끝나면 다시 `next`를 실행한다.
- `ask`: 내용을 한국어로 사용자에게 실제 질문한다. 질문 도구가 제공되면 그 도구로 질문과 선택지를 전달하고, 없으면 최종 답변에 질문과 선택지를 직접 적는다. 단순히 승인 대기라고 보고하거나 도구 호출 없이 질문했다고 주장하지 않는다. 비동기 질문 도구의 반환은 답변이 아니다. 답을 받을 때까지 같은 질문을 중복 발송하거나 진행하지 않는다. 사용자 대신 답하지 않는다. 사용자가 답하면 `node .harness/scripts/harness.mjs reply --text '<사용자 답 또는 그 요약>'`에 판단한 의도를 붙인다. 요약해 넘겨도 되지만 사용자가 하지 않은 답을 지어내지 않는다. 사용자의 답이 선택지 하나로 읽히면 그 선택지로 기록하고 해석을 한 줄로 알린다. 두 해석이 서로 다른 결과를 낳을 때만 다시 묻는다. 사용자가 답 대신 질문을 되물으면 대화에서 답하고 같은 ask를 계속 기다린다. 이때 `reply`를 실행하지 않는다. 실제 승인일 때만 `--intent approve`, 추천안 수용은 `--intent recommended`, 선택지 답은 `--choices '<JSON>'`이다. `kind: screen_mock` 질문은 `mock_pages`(workspace 기준 경로)의 HTML 시안을 사용자가 브라우저로 열 수 있게 절대 경로 링크로 보여 주고 `reason`을 함께 전한다. 사용자가 받아들이면 그 선택지를, 고칠 점을 하나라도 말하면 `revise`를 `option_id`로 넘기고 사용자 말은 같은 항목의 `text`에 그대로 넣는다. `code: FRONTEND_DESIGN_HANDOFF` ask는 사용자가 UI를 적용하며 핵심 화면·흐름을 말하면 `--intent ui_apply`, UI를 보류하면 `--intent ui_hold`로 넘긴다. 보류는 frontend-design-brief 시도 없이도 받으며, interface가 이번 실행의 UI 미적용을 기록한다. 수정 요청은 `--revise-text '<사용자 답 원문>' --revise-stage <stage-id>`로 넘긴다. 질문이 많으면 실행기가 최대 4개씩 묶어 `batch: {index, total}`과 함께 묻는다. `reply`는 현재 묶음의 답만 기록하고, 남은 묶음은 다음 `ask`로 이어진다. 마지막 묶음까지 답해야 worker가 모든 답을 받아 다시 실행된다. 새 session의 `ask`에 `reply_required: true`가 있으면 이번 턴의 `user_message`가 그 질문의 답이다. 같은 질문을 다시 묻지 말고 선택지에 대응해 `reply`를 실행하고, 선택지에 없는 답이나 자유 서술은 `--choices '[{"question_id":"<id>","text":"<그 질문에 대한 사용자 말>"}]'`로 질문마다 `text`를 넘긴다(선택지와 `text`를 함께 줄 수도 있다). `--text`와 `--revise-text`는 한 번에 같이 넘기지 않는다. 사용자가 답하는 대신 질문이나 그 바탕 결과를 다시 확인하거나 고쳐 달라고 하면 `--revise-text`에 그 말을, `--revise-stage`에 질문한 단계(`ask`의 `stage_id`)를 넘긴다. 다른 단계로 넘기지 않는다. 그 단계가 질문을 거두고 남은 것만 다시 묻는다.
- `worker_return`: 반환된 `assignment_path` 또는 `input`, `feedback_path`, `receive_command`를 지정된 기존 worker에 `followup_task`로 전달한다. gate 피드백은 같은 worker가 읽고 수정해 같은 execution에 다시 제출한다. 새 worker를 만들지 않고 제출 또는 종료 알림까지 기다린다.
- `wait`: 기다린다. `recover`: 반환된 `next`를 따른다. `format_error`·`gate_error`와 `owner_stage` 재개도 실행기가 `next`로 처리한다. `done`: 결과를 사용자에게 보고한다. 단계 비용은 실행기가 준 `usage`(`total_input`, `output`)로만 보고하고 Agent 도구의 토큰 수치는 쓰지 않는다. `usage`가 없으면 비용을 생략한다.

## 사용자 결정과 완료

- 질문·승인 요청·결과 요약은 한국어로 보여 주고, 식별자·경로·명령은 원문을 보존한다.
- 이 대화는 호출마다 지금까지의 내용을 모두 다시 보낸다. 단계가 끝나 승인을 요청할 때 한 줄을 덧붙인다: "다음 단계는 새 대화에서 이어가면 토큰이 덜 듭니다." 새 대화에서 `node .harness/scripts/harness.mjs next`를 실행하면 실행기가 같은 작업을 이어받는다. 실행 중인 작업자가 있을 때는 권하지 않는다.
- 요구사항은 `bounded-context` 완료 후 한 번, 전술 설계와 기술·UI·API·데이터 결정은 `tactical-data` 완료 후 한 번 승인받는다. 사용자가 승인하기 전에는 진행하지 않는다.
- 문구 일치를 요구하지 않고 답의 뜻으로 의도를 판단한다. 판단이 모호하면 사용자에게 다시 묻는다.
- stage 순서는 실행기가 정하고, 실패·승인·worktree 세부는 `references/coordination.md`를 따른다.
