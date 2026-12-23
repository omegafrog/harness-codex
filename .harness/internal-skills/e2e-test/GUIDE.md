---
model_tier: execution
---
# E2E 테스트 실행

먼저 [공통 검증 정책](references/verification-policy.md)을 적용한다. implement-wrapper가 split plan set의 최종 검증으로 호출하면 모든 split plan 구현·개별 검증·통합이 끝난 뒤 feature-level E2E를 한 번 실행한다. 개별 plan 구현 중에는 실행하지 않는다. 승인된 시나리오와 oracle을 사용하며, plan/test contract에 정의된 시나리오와 충돌하면 실행 전에 근거 있는 수정안을 제시한다. Runner는 테스트/source를 수정하지 않는다. 그 밖의 독립 작업에서는 명시된 E2E 요청 또는 저비용 검사로 판정할 수 없는 승인된 critical cross-boundary 위험에 대해서만 실행한다.

최종 E2E의 실행 승인은 plan 승인이 맡는다. 승인된 `docs/plans/<plan-set-id>/e2e-scenarios.json`(계약: `.harness/schemas/e2e-scenarios.schema.json`, 검증: `.harness/src/workflow/e2e-scenarios.mjs`의 `validateE2EScenarios`)이 시나리오·oracle·trial 수·통과 규칙을 정하며, 실행 단계에서 사용자에게 같은 승인을 다시 묻지 않는다. runner는 대상 commit과 시나리오 파일이 plan 승인 이후 바뀌지 않았는지, 실행할 `purpose: "e2e"` profile의 서비스 목록이 시나리오 `environment.services`와 같은지 확인하고, 파일이 바뀌었거나 서비스가 다르면 서버/인프라를 시작하지 않고 `USER_DECISION_REQUIRED`를 반환한다. 실패·timeout·환경 차단·cleanup 실패 뒤에는 증거 수집과 소유 자원 정리만 수행하고 중단한다. caller도 코드·테스트·profile을 자동 수정하거나 자동 재실행하지 않고 사용자에게 결과와 제안 조치의 승인을 요청한다. 단 증거로 테스트 코드 자체의 결함이 확정된 실패는 [테스트 코드 결함 빠른 경로](references/test-defect-fast-path.md)를 따른다.

E2E는 호출자와 대화를 공유하지 않는 fresh `e2e_test_runner`가 실행한다. `e2e-test` stage는 호출자가 이 profile의 fresh native 서브에이전트를 시작하므로 아래 절차를 직접 수행하고 다른 runner를 호출하지 않는다. 입력의 `approved_e2e_request` artifact에서 대상 commit, 시나리오, profile, timeout과 실제 승인 답을 읽고 확인한다. 결과를 공통 stage result로 반환하고 receipt, 실패 증거와 cleanup 결과를 artifact로 보존한다. 통과 반환에는 `e2e_receipt` 종류로 실제 harness-exec receipt와 `e2e_cleanup` 종류로 `runtime/e2e/<run_id>/cleanup.json`에 `{"status":"passed"}` 및 정리 근거가 담긴 session JSON을 포함한다. 실패 시 `runtime/e2e/<run_id>/failure.json`에 `status`, `profile_id`, `target_commit`, 각 시나리오의 관찰·기대·근거를 담은 `failures`를 기록하고, 같은 폴더에 실제 receipt의 동일한 복사본 `receipt.json`을 보존한다. stage 결과에는 `e2e_failure`와 원본 `e2e_receipt` artifact를 함께 반환하며 통과로 반환하지 않는다. 호출자는 `harness-native-stage.mjs start`로 stage를 예약하고 fresh `e2e_test_runner` 서브에이전트를 호출해 결과를 기다린 뒤 `finish`로 정본 결과를 검증한다. 활성 worktree의 절대 `workspace_root`를 확정하고 `<workspace_root>/.harness/agents/testing-guidance.md`를 먼저 읽는다. 값이 없거나 실행기가 활성 worktree 경로에서 명령을 실행할 수 없으면 테스트하지 않고 blocker로 보고한다.

프로젝트의 검증 기능 지도(있으면 `docs/verification/features.md`)에서 관련 시나리오·requirement/rule ID·진입점·성공 결과를 읽는다. 기능 변경으로 지도가 달라지면 검증한 항목만 갱신한다. 지도의 생성·전체 정합성 점검은 `maintain-verification`을 사용하며, 여기서는 요청된 범위의 실제 실행만 맡는다. 성능 목표가 있으면 plan의 workload·baseline·지표와 measurement 증거 계약을 따른다.

## 실패 학습과 다음 실행

Caller와 runner는 [실패 재발 방지](references/failure-learning.md)를 읽는다. 실행 전 프로젝트의 현행 `docs/verification/e2e-lessons.md`와 예방 검사를 확인한다. 실패 후 caller는 runner의 증거를 바탕으로 원인과 재사용 가능성을 분류한다. implement-wrapper의 최종 E2E에서는 사용자 결정 전 설정 수정이나 재검증을 시작하지 않으며, 승인된 조치 뒤 검증된 lesson·활성 workspace testing guidance를 갱신한다. runner는 시도별 증거와 `tests.e2e_failures` 입력을 반환하며 수정/학습 완료를 추정하지 않는다. 과거 실패 이력은 다음 성공 뒤에도 보존한다. 현재 테스트 결과와 학습 상태는 별개이며 지침 갱신·학습 분류 누락으로 테스트 통과나 workflow 완료를 차단하지 않는다.

## 실행 절차

1. 현재 디렉터리와 `git rev-parse --show-toplevel`을 확인해 활성 워크트리 경로를 확정한다. 호출 세션에서 전달된 워크트리와 다르면 실행하지 않고 불일치를 보고한다. 이후 모든 명령의 working directory는 이 경로로 고정한다. 인프라를 시작하기 전에 `node .harness/scripts/harness-workspace-preflight.mjs --workspace-root <worktree> --for-e2e --json`을 실행하고 `valid: true`, `cwd`, `git_root`, `worktree_registered`를 확인한다. E2E는 tracker lifecycle에 의존하지 않는다. 실패하면 서버나 테스트를 시작하지 않는다.
2. 활성 consumer/worktree의 `.harness/agents/testing-guidance.md`, `.harness/agents/EXEC.md`, E2E 대상의 실행 지침을 읽는다. 서버·인프라 준비, 환경 변수, 실행·대기·종료 명령은 이 consumer의 프로젝트 계약을 따른다. Harness black-box Codex workflow E2E는 별도로 parent/invocation에서 받은 정확한 Harness source checkout root를 사용해 `<harness_source_root>/.harness/agents/EXEC.md`의 `## Headless Codex E2E 실행 체크리스트`를 **모든 host `codex exec` launch argv 구성 직전과 각 `codex exec resume` argv 구성 직전** 다시 읽는다. 다른 source checkout을 탐색하지 않는다. 전달된 경로나 절이 없거나 읽히지 않으면 launch/resume하지 않고 blocker를 보고한다. Consumer EXEC는 앱·테스트 runtime 지침의 정본이며 source checklist는 이 승인 시나리오의 host launch 설정에만 적용한다. 그 밖에 필요한 계약이 없으면 추측해 환경을 바꾸지 말고 blocker로 보고한다.

   실제 E2E에 필요한 DB·메시지 브로커 등 인프라는 Docker 컨테이너로 실행한다. 프로젝트의 `EXEC.md`와 `purpose: "e2e"` execution profile에는 사용할 이미지와 버전, 컨테이너별 설정·네트워크·포트, readiness, 로그와 소유 자원의 종료·삭제 절차를 명시한다. 기존 서비스나 컨테이너를 추정해 재사용하거나 다른 실행의 자원을 삭제하지 않는다. Docker daemon, 이미지 또는 계약이 준비되지 않으면 환경 차단을 보고하며 host 서비스로 우회하지 않는다. 앱과 브라우저를 반드시 컨테이너화한다는 뜻은 아니며, 승인된 프로젝트 실행 계약을 따른다. Docker 설치나 이미지 변경이 필요하면 caller에게 구체적 결손을 반환한다.

   `ENVIRONMENT_UNAVAILABLE`을 반환하기 전에 승인된 요청 범위에서 준비할 수 있는 것을 먼저 준비한다. 승인 요청의 `manifest_sha256`은 `e2e-scenarios.json`이 아니라 `.harness/agents/execution.json`의 sha256이며, `manifest_path`가 있으면 그 경로가 해당 파일이다.
   - profile/EXEC가 정확한 tag 또는 digest로 고정한 이미지가 로컬에 없으면 `docker pull <image>`로 받는다. `latest` 같은 floating tag나 다른 버전은 받지 않는다.
   - 경로 값 필수 환경 변수가 비어 있으면, profile의 readiness·prepare 검사가 확인하는 내용을 이미 가진 기존 위치를 찾는다(도구의 표준 데이터 디렉터리, 도구 자체 CLI가 보고하는 위치 등). 찾은 값은 harness-exec 호출 앞에 인라인으로 붙여 이번 실행에만 전달한다(예: `OLLAMA_MODEL_ROOT=<경로> node .harness/scripts/harness-exec.mjs --root <worktree> --profile <id>`; harness-exec는 호출 환경을 그대로 상속하며 별도 `--env` 옵션은 없다). 프로젝트 파일이나 사용자 shell profile은 수정하지 않는다.
   - 제품이 시작·실행되지 않는 원인이 저장소 자체의 실행 계약(`.harness/agents/EXEC.md`·`.harness/agents/execution.json` profile의 `required_env`·`services`·`prepare`)이나 제품 설정이 제품에 필요한 것을 제공하지 않는 것이면 `ENVIRONMENT_UNAVAILABLE`이 아니라 제품 결함이다. `IMPLEMENTATION_REVISION_REQUIRED`를 반환하고 최종 `failure.json`에 `classification: "product"`, 실행하지 못한 시나리오, 계약 파일과 관련 제품 설정·코드를 가리키는 `suspect_paths`를 적는다. `ENVIRONMENT_UNAVAILABLE`은 저장소 밖의 것(secret·credential, 유료 자원, 받거나 찾을 수 없는 호스트 도구·이미지)에만 쓴다.
   - 받은 이미지와 찾은 위치는 결과 summary에 기록한다. secret·credential·유료 자원이 필요하거나 기존 위치가 없어 여전히 준비할 수 없을 때만 `ENVIRONMENT_UNAVAILABLE`을 반환하며, 사용자가 해야 할 일을 정확히 적는다.
3. `ARTIFACT_GUARD=.harness/internal-skills/e2e-test/scripts/artifact-guard.mjs`로 지정하고 `node "$ARTIFACT_GUARD" snapshot --root <worktree> --manifest <session_directory>/runtime/e2e/<run_id>/artifacts.json`을 실행해 기존 untracked/ignored 경로를 기록한다. manifest는 공통 resolver로 구한 세션 디렉터리의 runtime/e2e/<run_id>/ 아래에 둔다.

   cleanup에는 이번 실행이 만든 임시 파일임을 개별 확인한 경로만 `--owned <worktree-relative-path>`로 반복 전달한다. 새 Spec·계획·제품 코드 등 workflow 산출물과 소유권이 불명확한 경로는 삭제하지 않고 반환된 `preserved`에 기록한다. `--owned`를 생략하면 새 파일을 삭제하지 않는다.
4. `purpose: "e2e"`가 지정된 EXEC 인프라 profile을 harness-exec로 foreground 실행해 살아 있는 tool session/PID로 보존하고, 같은 방식으로 E2E server profile을 시작한다. E2E profile은 별도 호출에서 서버·인프라 readiness를 다시 검사한다. 시작 PID와 receipt 경로를 기록하고 이 run이 소유한 CLI에만 SIGTERM을 전달하여 정리한다. 대상 애플리케이션과 필요한 인프라가 준비된 뒤, 지정된 브라우저/UI/API 절차로 엔드유저 시나리오를 실행한다. 시작한 프로세스의 로그·종료 코드·URL을 수집하고, 성공·실패·timeout·환경 차단을 구분한다. 로그·스크린샷·임시 결과는 세션 디렉터리의 runtime/e2e/<run_id>/ 아래에 저장한다.
5. 실행 종료, 시작 실패, 테스트 실패, timeout 모두에서 정리 절차를 수행한다. 소유한 서버/인프라 프로세스를 종료한 뒤 다음 cleanup hook을 실행한다.

   ```bash
   node "$ARTIFACT_GUARD" cleanup --root <worktree> --manifest <session_directory>/runtime/e2e/<run_id>/artifacts.json
   ```

6. cleanup hook 결과를 확인한다. 실행 전 경로와 `.io` 증거, 새 workflow 산출물은 보존하고 소유한 임시 파일은 제거한다. `preserved`를 검토해 미확인 임시 파일이 남았거나 cleanup이 실패하면 `inconclusive`로 보고하고 해당 경로를 명시한다.
7. Git 변경사항을 기록해 테스트 산출물이 tracked/staged 상태가 아닌지 확인한다. 테스트 runner는 `git add`, `git commit`, `git push`, merge를 실행하지 않는다.

## 시나리오 실행과 판정

1. 실행 전 `e2e-scenarios.json`을 `validateE2EScenarios`로 검증한다. 실패하면 실행하지 않고 반환한다. profile은 한 번만 실행한다. 시나리오별 k번의 trial은 `e2e` ticket이 구현한 테스트 코드 안에서 돈다.
2. 실행 뒤 `runtime/e2e/<run_id>/results.json`(`run_id`, `target_commit`, `scenarios[].trials[].oracles[]` = `{ id, kind, verdict: pass|fail|needs_judgement, evidence, output_ref? }`)을 읽는다. 시나리오·trial·oracle이 빠졌거나 모양이 틀리면 해당 시나리오는 실패다. deterministic·invariant verdict는 코드가 계산한 값을 그대로 쓰며 runner가 바꾸지 않는다.
3. `needs_judgement`인 rubric oracle은 runner가 `output_ref`의 실제 출력·transcript를 시나리오의 `rubric_items`와 `reference_facts`에 비춰 항목마다 yes/no로 판정한다. 각 판정에 출력에서 그대로 인용한 근거 구간을 적는다. 인용할 근거가 없으면 no다. 각 항목을 새로 읽는 두 번째 판정으로 한 번 더 판정하고, 두 판정이 다르면 그 항목은 fail이며 `judge_instability`로 보고한다.
4. 시나리오는 모든 trial의 deterministic·invariant oracle이 pass이고, trial×항목 전체에서 rubric yes 비율이 `pass_rule.rubric_min_rate` 이상일 때 통과한다. 한 trial의 invariant 실패는 비율로 상쇄하지 않는다.
5. 시나리오별 판정과 `requirement_ids`를 `failure.json`/receipt에 적고(최종 E2E의 `failure.json`은 `{ status, profile_id, target_commit, classification: "product" | "test_defect" | "environment", failures: [ { scenario_id, requirement_ids, status: "fail", test_defect: true|false, observed, expected, evidence, suspect_paths: ["repo-relative path"] } ] }`이며 runner가 이 모양으로 실패를 담당 ticket에 되돌린다; `suspect_paths`는 증거(스택 트레이스, 로그의 클래스명 → 파일)가 가리키는 코드의 저장소 상대 경로이며, 같은 원인으로 여러 시나리오가 실패해도 원인 파일을 적어 라우팅이 소수의 담당 ticket만 고르게 한다; 환경·인프라 때문에 판정하지 못했으면 `classification: "environment"`), 항목별 판정·인용·두 번째 판정·불안정 여부를 `runtime/e2e/<run_id>/judgements.json`에 기록한다. 실패 시나리오의 소유 ticket은 `ownerTicketsForScenario`로 찾는다. 실패 학습·테스트 코드 결함 빠른 경로·cleanup 규칙은 그대로 적용한다.


## 결과 보고

적용 lesson ID, 실패별 evidence/원인 가설/예방 조치 필요 여부와 `tests.e2e_failures` 입력, 활성 워크트리 경로, 정확한 실행 명령, 시작한 서비스와 endpoint, polling 간격 및 timeout, 결과 증거, 프로세스 종료 여부, artifact cleanup 결과를 보고한다. 환경이 준비되지 않았거나 cleanup을 입증할 수 없으면 통과로 처리하지 않는다.

실행별 사용량 분석은 기본적으로 꺼진다. 사용자가 분석을 켜도록 요청했거나 `HARNESS_E2E_TELEMETRY=1`이면 [E2E 사용량 분석](../e2e-telemetry/GUIDE.md)을 적용한다. 사용자가 끄도록 요청하면 환경보다 우선한다. 승인 대기나 실패에서도 현 지점까지 측정할 수 있다. 보고서 수집 실패는 별도로 보고하고 E2E 결과와 재개 조건을 유지한다.

## 관찰자 점검과 use-case 보고

아래 명령은 활성 worktree에서 실행하는 읽기 전용 점검이다. 상태와 산출물을 쓰지 않고 workflow를 막지 않으며, 표시한 `flags`는 근거를 사람이 판단하는 입력이지 통과·실패 판정이 아니다. 관찰자는 stage 실패나 모델 복구에 개입하지 않고 이 출력과 원본 rollout으로 사실만 기록한다.

- `node .harness/scripts/harness-execution-audit.mjs executions [--flagged] [--verbose]`는 재시도를 포함한 모든 stage 실행을 나열한다. 각 행은 native thread ID, spawn 때의 `fork_turns`와 agent 종류, 실제 완료 turn의 model·reasoning effort, runtime attestation 상태(`captured`·`unavailable`·`not_recorded`)를 담는다. `retry`는 같은 stage가 같은 ticket에서 앞 실행을 대체했다는 뜻이다. flag는 `not_fresh`·`forked_transcript`(앞 대화를 물려받은 시작), `thread_reused`(두 실행이 한 thread를 씀), `model_mismatch`·`spawn_binding_mismatch`(요청과 다른 model·effort), `attestation_not_captured`·`attestation_thread_mismatch`, `thread_unresolved`·`rollout_unavailable`(확인 불가)이다. rollout을 찾지 못하면 `status`를 `partial`로 남기며 확인 불가를 통과로 읽지 않는다. Codex rollout만 읽고 Claude Code 실행은 `unavailable`로 표시한다.
- `node .harness/scripts/harness-execution-audit.mjs read-scope [--plan <ticket-id>] [--verbose]`는 구현 작업자의 rollout이 읽거나 검색한 파일을 그 ticket이 선언한 파일·디렉터리·바운디드 컨텍스트와 비교해 `out_of_scope`를 보여 준다. 선행 단계 문서, 계획 세트 문서와 Harness·프로젝트 기본 문서는 범위 안으로 본다. 관찰 보고이며 차단하지 않는다. 범위 밖 읽기는 원본 줄로 선행 결과 누락이나 ticket의 모듈 목록 누락 같은 원인을 확인한 뒤 보고한다.
- E2E 명령 안의 테스트는 승인된 시나리오·use case(`E2E-01`, `UC-01`)의 검증을 끝낼 때마다 `HARNESS_E2E_USE_CASES_FILE`이 가리키는 파일에 ID를 한 줄씩(또는 `{"use_case":"UC-01"}`) 덧붙인다. `harness-exec.mjs`가 경로를 주입하고 receipt의 `use_cases`에 기록한다. 완료 gate는 요청의 `use_cases`(없으면 `scenarios`)와 대조한다. 보고한 run에서 승인된 ID가 빠졌으면 `approved_e2e_use_cases_uncovered`로 완료를 차단하고, 아무것도 보고하지 않은 run은 `unverified`로 통과시키며 gate 결과에 경고를 남긴다. 보고 파일이 없거나 읽히지 않는다고 통과한 run을 실패로 바꾸지 않는다.
- `HARNESS_HOOK_TIMING=1`을 세션 환경에 두면 Harness `PreToolUse` hook 스크립트(`fresh-agent`·`write-guard`·`agent-admission`)가 호출 시각, 스크립트 실행 시간, node 기동 포함 시간, stage 실행 ID를 `runtime/hooks/pretooluse-timing.jsonl`에 한 줄씩 남긴다. 기본은 꺼져 있으며 hook 명령과 판정은 바뀌지 않는다. 설치된 shell 필터가 node 실행 전에 걸러 낸 호출은 기록되지 않는다. [사용량 분석](../e2e-telemetry/GUIDE.md)이 호출 수와 시간을 집계한다.

## 소유 worktree

상위 workflow가 전달한 worktree를 그대로 쓰고 소유권·종료를 다루지 않는다. 직접 소유한 실행이면 [session-worktree](../../../.harness/internal-skills/session-worktree/GUIDE.md)를 따른다.

## 테스트·서비스 실행 전제

테스트·서버·인프라 명령은 `.harness/agents/EXEC.md`와 해당 프로젝트의 `.harness/agents/execution.json`을 먼저 대조한 뒤 `node .harness/scripts/harness-exec.mjs --root <workspace_root> --profile <id>`로만 실행한다. 필수 인자·환경값·설정 prepare/verify·인프라와 선행 서버 readiness가 실제 entrypoint와 일치해야 한다. 프로필 누락/실패 시 직접 명령으로 우회하지 않는다. caller가 프로필을 보완하고 runner는 설정을 추정·수정하지 않는다. 설정/의존성/시작 인자가 바뀐 구현은 프로필·EXEC도 함께 갱신한다. 결과에는 실행 profile·receipt·실제 준비/검증 실패를 포함한다.

Harness black-box 관찰자는 내부 stage 실패나 모델 자체 복구를 이유로 외부 `codex exec`·`claude -p` 세션이나 timeout wrapper에 종료 신호를 보내지 않는다(서브에이전트는 그 부모 세션 안에서만 실행된다). 그 동작을 관찰·기록하며, 관찰자의 종료는 사용자의 명시적 취소 지시가 있을 때만 허용한다. 앱·인프라 cleanup 권한은 테스트 대상 workflow를 종료할 권한이 아니다.
