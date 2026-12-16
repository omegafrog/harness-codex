---
model_tier: execution
---
# E2E 사용량 분석

워크플로우 실행별 선택 기능이다. 사용자가 명시적으로 선택한 경우에만 새 요청에 `next --request '<원문>' --timing on|off`를 쓰거나, 현재 worktree에서 `next --timing on|off --timing-only`로 변경한다. 후자는 단계·질문·답변을 진행하지 않는다. 선택은 해당 worktree에만 보관되고 다른 세션의 `next`·`reply`와 작업자 훅도 읽는다. 저장된 선택이 없으면 `HARNESS_E2E_TELEMETRY=1`일 때 켜고, `0` 또는 미설정이면 끈다. 명시적인 worktree 설정은 환경 변수보다 우선한다.

Codex는 관찰한 `thread.started` ID를 사용한다. Claude Code는 `--provider claude-code`와 관찰한 root `session_id`를 사용한다. 단계 종료, 승인 대기, 실패 또는 cleanup 뒤 한 번 집계한다. 최초 명령과 이어진 명령에 서로 다른 root가 있으면 `--thread`를 각각 넘긴다. 기존 세션에서 시작했다면 run의 실제 시작 시각을 ISO 8601 UTC의 `--since`로 넘긴다. 같은 run을 이어 간 뒤에는 최초 시작 시각과 관찰한 전체 root ID로 갱신한다.

```sh
HARNESS_E2E_TELEMETRY=1 node .harness/internal-skills/e2e-telemetry/scripts/report.mjs \
  --root <절대-workspace-경로> --run-id <run-id> --provider <codex|claude-code> --thread <관찰한-root-id>
```

`--root`는 기존 E2E 증거의 세션을 결정한 workspace다. Codex 로컬 rollout은 `CODEX_HOME`에서, Claude Code 로컬 transcript는 `CLAUDE_CONFIG_DIR`(기본 `~/.claude`)의 `projects/`에서 읽는다. 확인된 하위 기록도 포함한다. 관찰 root가 없으면 수집 불가를 기록한다. 결과는 같은 run의 `runtime/e2e/<run-id>/telemetry.json`과 `telemetry.md`에 저장한다. 보고서에 수집 누락을 표시한다. 분석은 테스트 판정과 승인 상태에 영향을 주지 않는다.

Codex의 `ContextCompaction`과 Claude Code의 `compact_boundary`에서 오케스트레이터와 작업자별 압축을 기록한다. Claude Code는 한 메시지의 여러 블록을 메시지 ID로 합치고, 캐시 읽기를 캐시 입력으로 기록한다. 캐시 기록 입력은 캐시 제외 입력에 포함한다. provider가 기록하지 않은 수치는 수집 불가로 표시한다. 같은 스레드에서 압축 이후 단계가 결과를 제출했는지는 실제 실행 기록을 대조한다.

호출 ID와 도구·인자가 모두 같은 복사본은 한 번만 집계하고, 제외 건수를 보고한다. ID가 없거나 실제로 다시 호출한 도구는 별도 집계한다. 테스트 후보는 셸 명령 시작을 기준으로 판별하므로 `rg`의 검색 문자열에 테스트 명령이 들어 있어도 테스트 실행에 넣지 않는다.

보고서의 호출 후보를 원본 줄에서 대조한다. 앞 단계가 이미 제공한 경로를 다시 찾은 경우, 관련 변경 없이 같은 범위를 반복해서 읽은 경우, 동일 상태에서 무관하거나 중복된 테스트를 실행한 경우를 실제 비효율로 보고한다. `cat` 등으로 정해진 파일을 직접 읽은 호출은 정상일 수 있다. 원본 프롬프트·명령·출력은 분석 보고서에 복사하지 않는다. 개별 호출의 토큰 비용은 추정하지 않는다.

역할별 도구 노출은 각 스레드의 rollout에 기록된 전체 `world_state`와 `additional_tools`에서 센다. `telemetry.json`의 `tool_exposure_by_role`은 역할마다 스레드 수, 기록을 확인한 스레드 수, 최대 MCP namespace 수, MCP 요약과 기본 도구 설명의 추정 토큰(설명 텍스트 UTF-8 바이트/4)을 담는다. MCP 도구별 전체 schema는 rollout에 없어 `mcp_tool_schemas`를 수집 불가로 표시하고, 전체 `world_state`가 없는 스레드는 0이 아니라 수집 불가로 둔다. 호출 후보와 마찬가지로 노출 수치는 정책 위반 판정이 아니라 불필요한 컨텍스트 후보를 찾는 근거다. Claude Code transcript는 도구 노출을 기록하지 않으므로 수집 불가다.

`HARNESS_HOOK_TIMING=1`로 실행한 세션에는 `runtime/hooks/pretooluse-timing.jsonl`이 있고, `telemetry.json`의 `hook_timing`이 hook별 호출 수와 합계·평균·최대 시간을 `--since` 이후 기준으로 보여 준다. 파일이 없으면 `not_recorded`다. 설치된 shell 필터가 node 시작 전에 걸러 낸 호출과 node 기동 비용은 스크립트 시간에 들어가지 않는다(`max_node_uptime_ms`가 기동 포함 상한을 보여 준다).

같은 보고서의 `workflow_timing`은 새 수집 서비스 없이 현재 워크스페이스의 실행 로그와 훅 경계를 사용한다. 저장된 선택 없이 `HARNESS_E2E_TELEMETRY=1`을 보고서 실행에만 붙이면 과거 로그로 복원 가능한 항목만 나온다. 러너 자체의 `next`, 로컬 확인, 사용자 대기 시간을 보려면 worktree 계측을 먼저 켜거나 각 비교 대상 실행과 재개에도 환경 변수를 전달한다. 서로 다른 작업을 비교할 때는 별도 워크트리와 각 실행의 `--since`를 사용한다.

| 구간 | 관측 경계 |
|---|---|
| `next_to_spawn` | `next` 처리 시작 → 작업자 시작 지시 반환. 작업자 생성 완료 신호가 아니다. |
| `dispatch_to_binding` | 러너에 단계 실행 기록 → 작업자 ID 바인딩. |
| `provider_worker` / `independent_review` | 각 작업자 또는 독립 리뷰어의 짝이 맞는 시작·종료 훅 간 경과. 훅 미기록은 0이 아닌 수집 불가이고, 모델 추론만 잰 것이 아니다. |
| `local_runner` / `local_gate` / `ticket_readiness` | 러너 하위 프로세스, 완료 검사 하위 프로세스, 티켓 준비 검사. Git·트래커 비용이 포함될 수 있지만 별도 Git 순수 시간은 아니다. |
| `user_wait` | 러너의 질문 기록 → 처리된 답변 기록. UI에 표시되거나 사용자가 입력한 정확한 시각은 아니다. |

표본이 없는 구간은 `null`이다. 구간은 중첩될 수 있어 합산해서 총 시간을 만들지 않는다. 실행 ID가 달라진 같은 단계 반복과 실패 뒤 재시도는 별도로 보고한다. 정상적인 다음 티켓·질문 후 재개도 단계 반복에 포함될 수 있고 실패 뒤 재시도를 뜻하지 않는다. 첫 제출 통과는 실행 완료 기록 및 동일 실행의 거부 기록으로 판정하고, 사용자가 결정해야 하는 대기는 분모에서 제외한다. 훅이나 로그가 없으면 작업이 즉시 끝났음을 뜻하지 않는다. 두 실행에서 첫 제출 통과율, 재시도와 함께 경과 구간을 비교하고, 실제 놓친 결함은 실행한 테스트·리뷰 결과로 별도 확인한다.
