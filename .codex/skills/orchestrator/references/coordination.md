# 실행 조율

stage 작업자의 반환 계약(status·code 조합, 질문 반환, 출력 파일 작성, 실행 산출물 위치, 작업 경계)은 설치기가 각 stage agent profile(`.codex/agents/<role>.toml`과 Claude agent 사본)의 지시문에 넣어 두므로 서브에이전트가 시작될 때 함께 적용된다. orchestrator는 그 내용을 다시 전달하거나 다른 공통 문서를 읽으라고 지시하지 않는다. `finish`가 반환하는 status·code와 `next`로 다음 단계를 정한다.

사용자에게 질문을 제시할 때 결과 객체를 그대로 전달하지 않는다. 대신 [사용자 답변으로 재개](input.md#사용자-답변으로-재개)에 따라 반환된 compact 질문의 `title`·`context`와 선택지별 `label`·`effect`·`recommended`를 모두 질문 도구에 담는다. 새 질문 묶음에 이전 답변을 재사용하지 않고 질문을 보인 뒤 받은 사용자 답변만 `--text`로 넘긴다.

실행할 스킬과 다음 단계는 orchestrator가 요청과 결과를 기준으로 결정한다. 작업 위치는 정본 `worktree.json`에서 읽는다. stage의 모델·effort는 [실행 배정](dispatch.md#실행-배정)에서 지정한 사용자 값, worktree binding, setup tier 순으로 정한다. setup의 네 tier 중 어느 값을 쓸지는 skill 문서 frontmatter의 `model_tier`가 정하고 workflow stage의 선택적 `model_tier`가 덮어쓴다. stage 밖에서 배정하는 보조 작업자는 `node .harness/scripts/harness-stage-runtime.mjs binding --root <workspace_root> --skill <skill>`로 기본값을 확인하고, 사용자 지정 범위에 포함되면 지정값을 우선한다. skill은 사용자 결정과 workflow 단계 전환을 caller에 반환한다.

For an assigned stage, the caller starts a native subagent and hands it the selected internal GUIDE path and current input path. Load linked procedures only when their phase begins; do not preload later-phase references. On same-session resume, continue from new answers or feedback and the current phase without rereading unchanged entry instructions. If a new session or context compaction leaves required rules unavailable, reload the current phase's guide and authoritative references before proceeding.

비대화식 Claude 메인 orchestrator의 시작과 재개는 대상 workspace를 cwd로 `node .claude/harness/scripts/harness-claude-orchestrator.mjs '<요청>'` 또는 `node .claude/harness/scripts/harness-claude-orchestrator.mjs --resume '<session-id>' '<요청>'`으로 실행한다. 이 호출은 사용자 요청 범위의 메인 Claude에 `bypassPermissions`를 명시한다. 각 stage의 권한은 아래 profile 규칙을 따른다.

orchestrator가 직접 시작하는 모든 stage는 native 서브에이전트로 실행한다. `harness-native-stage.mjs launch`가 입력을 준비하고 실행을 예약해 입력과 schema 경로를 반환한다(`start`는 준비된 입력을 예약한다). 서브에이전트는 GUIDE·입력·schema를 직접 읽어 출력 파일을 작성하고, 호출자는 `finish`로 형식을 검증한다. 형식 오류는 잘못된 키와 값을 같은 에이전트에 돌려 재작성한다. 상세 절차는 [실행과 결과](dispatch.md)를 따른다. 실제 승인, 독립 리뷰와 workspace 신뢰 경계는 유지한다.
준비기는 정본 worktree와 Git 등록을 확인하고 입력·답변·피드백 및 실행 디렉터리의 실제 절대 경로를 결정해 전달한다. 준비기와 결과 검증기는 같은 경로 계산을 사용하며 모델이 결과 파일 위치를 선택하지 않는다. 리뷰 대상은 정본 workspace와 admission snapshot을 기준으로 지정한다. 결과 artifact는 기존 `base`와 상대 경로를 사용한다.

Workflow stage execution maps the manifest's stage `role` to `.codex/agents/<role>.toml` or the installed Claude equivalent `.claude/agents/<role>.md` and applies that profile's sandbox/permission mode. `danger-full-access` is permitted only for an explicitly designated workflow stage; in this repository it is reserved for the `tracker-publish` stage of the `to-ticket` and `tactical-to-code` workflows and is not inherited by the plan author or other stages.

서브에이전트가 중단되거나 세션 상태가 불명확하면 실제 도구 결과와 기존 세션을 확인한다. 종료되지 않은 작업을 중복 실행하거나 결과를 추정하지 않는다.
- 입력 준비와 최초 worktree 생성: [입력 준비](input.md)
- 출력 계약과 실행 상태: [스키마와 실행 상태](state.md)
- 선택한 실행 호출과 결과 검증: [실행과 결과](dispatch.md)

현재 단계에서 다음 전환을 결정할 정보가 부족할 때 [workflow 지도](workflow-map.md)의 해당 부분을 확인한다.

## stage 실패와 결과 없는 종료

stage가 실패했거나 작업자가 쓸 수 있는 결과 없이 끝나면(`finish`의 gate 오류, `receive`의 빈 출력, `no_result`) 실행기가 그 실행을 `failed/EXECUTION_ERROR`로 기록하고 결과의 `next`에 `node .harness/scripts/harness-native-stage.mjs launch --stage-id <id> --feedback '<gate error>'` 하나를 준다. orchestrator는 그 `next` 명령을 그대로 실행한다. 재실행 여부를 따로 판단하거나 사용자에게 "폐기하고 계속할지"를 묻지 않는다.

- gate 오류가 다른 소유 stage를 가리키면(`ownerStageChoices`·`owner_stage`) 그 stage로 보낸다. 되돌리기 절차는 [상위 stage 되돌아가기](dispatch.md#상위-stage-되돌아가기)를 따른다.
- stage 소유 dirty 문서는 실행기가 `runtime/restarts/takeover-*`에 patch를 저장하고 이어 간다. 사용자에게 묻지 않는다.
- 프로젝트 소유 dirty 파일 충돌로 실행기가 거부할 때만 사용자에게 파일 목록을 보여 주고 commit 또는 stash를 요청한다. 실행기가 거부하지 않은 파일은 임의로 버리거나 되돌리지 않는다.

## 계획 발행 승인

`to-ticket` 완료 후 orchestrator는 결과의 승인 요약(`result.summary`: 리뷰를 통과한 전체 계획의 ticket 목록·의존 순서·검증)과 plan 경로를 한국어로 사용자에게 보여 주고 plan 문서는 열지 않는다. 발행 여부를 물으면서 [승인 답변 형식](input.md#사용자-승인-답변-전달)을 안내한다. 사용자가 직접 답한 뒤에만 그 답 원문을 `approve` 의도로 넘기며, 실행기가 `harness-native-stage.mjs launch --stage-id tracker-publish --publication-approved true --approval-answer '<사용자 답 원문>'`으로 publisher 입력을 준비한다. 준비기는 `to-ticket` 완료 뒤의 provider 대화 기록에서 실제 사용자 메시지나 질문 도구 답변과 대조한다. 사용자가 계획 수정을 요청하면 `to-ticket`으로 돌아가 다시 리뷰하고 다시 승인받는다.

GitHub tracker를 쓰고 사용자가 계획 PR을 요청하면 발행 뒤 `plan-pr` stage를 `pr_author`로 실행한다. 이미 발행·활성화된 plan set이 변경되면 종전 발행 승인과 Issue 연결을 유지한다. 해당 Issue에 변경 내용 업데이트를 사용자 요청 범위에 따라 `harness-tracker.mjs comment --ticket <issue> --body <변경 요약>`으로 기록한다.

## linked worktree 선택

primary checkout에서 등록된 linked worktree가 있으면 먼저 기존 worktree에서 계속할지 새 workflow를 시작할지 묻는다. 기존을 선택하면 `linked_worktrees`의 절대 경로·branch·요청·상태를 보여 주고, 고른 경로로 이동해 orchestrator를 다시 호출하도록 안내한 뒤 멈춘다. 새 workflow를 선택하면 `primary_workspace_root`에서 compose를 실행한다. 문구 일치를 요구하지 말고 답의 뜻으로 선택을 판단한다.

이미 linked worktree 안에서 현재 workflow를 계속하라는 요청은 그 위치에서 이어간다. 새롭거나 별개의 workflow를 요청하면 `primary_workspace_root`를 사용해 primary checkout에서 새 worktree를 만든다. 새 workflow를 현재 linked worktree에 임의로 붙이지 않는다. 새 worktree를 만들었으면 결과를 검증한 뒤 절대 경로를 안내하고 멈춘다.

## 완료 승인 상세

`SKILL.md`의 완료 승인 항목에서 옮긴 원문이다.

- `completed/OK`인 stage가 끝나면 실행기 `next`를 따른다. `bounded-context` 앞의 요구사항 stage(stakeholder-analysis~requirements-fix)는 stage별 승인 없이 진행하고(stage 안의 질문은 그대로 답을 받는다) `bounded-context` 완료 후 요구사항을 한 번 승인받는다. 전술 설계와 기술·UI·API·데이터 결정은 중간 승인 없이 진행하고 `tactical-data` 완료 후 전체 설계를 한 번 승인받는다. 다른 흐름에서는 반환된 `result.summary`와 모든 artifact 경로를 한국어로 보여 주고 해당 stage 산출물의 최종 승인을 묻는다. 승인 지점에서는 사용자가 승인할 때까지 다음 stage, 다음 ticket, 완료 gate를 실행하지 않는다. 답의 표현이 어떻든 뜻이 승인이면 `approve`(`--intent approve`)로 원문을 넘긴다. 승인 처리 결과의 다음 단계만 실행한다. 요구사항·전술 설계·계획 발행의 기존 특수 승인 gate도 그대로 따른다. 특히 requirements 승인 전에는 전술 설계를, 전체 계획 승인 전에는 tracker 발행을 시작하지 않는다. 승인이 아닌 수정 요청은 소유 stage를 골라 `revise`로 넘긴다(Codex: `launch --stage-id <stage> --user-revision true --feedback '<원문>'`). E2E 실패 뒤에는 자동으로 재실행하지 않는다.

## 진입 요약에서 옮긴 세부 규칙

- 사용자 revision과 dependency block 재개(`--reopen-for`), requirements rollback(`--restart-requirements`)을 구분하고, runner가 지원하지 않는 단계를 임의 재실행하지 않는다.
- 실행기는 문구를 해석하지 않고 gate·열린 질문의 존재, 선택지·stage id, 승인의 실제 사용자 발화만 확인한다.
- 사용자 문서의 문구를 찾으려고 파일을 grep·read하지 않는다.
- 같은 실행에서 새 답이나 결과를 받으면 기존 실행의 반환으로 이어간다.
- 고정 명령어·링크 형식·정확한 문구를 요구하지 않는다.
- 제품 코드·테스트·Spec·계획·계약의 편집과 Git 작업은 소유 stage와 실행기에 맡긴다.
- 불명확한 Codex 실행을 중복 시작하지 않는다.
- `--reopen-for`(dependency block 재개)와 `--restart-requirements`(requirements rollback)는 사용자 revision과 구분하고, runner가 지원하지 않는 단계를 임의 재실행하지 않는다.
- 이미 저장된 답을 바꾸거나 끝난 stage에 사용자의 실제 답을 적용할 때는 blocked stage를 다시 launch하지 말고 `answer --revise-text '<사용자 답 원문>' --revise-stage <stage-id>`를 쓴다. 실행기가 transcript로 사용자 원문임을 확인한다.
