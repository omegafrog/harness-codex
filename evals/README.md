# Harness 품질 개선 측정 계획 (고정 workload 비교)

상태: 계획과 case manifest만 있다. **모델 호출 eval은 한 번도 실행하지 않았고, 아래 수치·baseline은 아직 없다.** 모델 기반 실행은 토큰을 쓴다(case당 hard cap 150k tokens).

## 무엇을 왜 측정하나
| 지표 | 출처 | 이유 |
|---|---|---|
| workflow 완료율 (case pass / 실행 수) | `harness-eval run` 결과 `counts`, `passed` | 빠른 실패를 개선으로 세지 않으려면 완료 수가 먼저다 |
| 오류/inconclusive 수 | 같은 결과의 `counts` | 환경 실패를 품질 변화와 분리 |
| handback·reopen·rerun 수 | `.harness/src/eval/run-metrics.mjs`의 `summarizeStageState` (stage state 입력) | 재작업 횟수는 품질 개선의 직접 신호 |
| tokens, tool_calls, turns | eval efficiency (case별) | 비용 |
| wall time (`latency_ms`) | eval efficiency | 사용자 체감 지연 |

기준: `docs/architecture/adr-001-behavioral-eval-success-contract.md`(자기보고가 아닌 행동 증거), `adr-002`(runner는 얇다), `adr-010-eval-manifest-contract.md`(manifest), `.harness/internal-skills/evaluate-harness/references/measurement.md`(비교 규칙).

## 고정 workload
세 case는 `evals/cases/`에 있고 fixture는 `evals/fixtures/<case-id>/`에 있다. 각 case는 `execution_purpose: code_validation`, `recording: none`(live 모델), `dispatch_workflow: false`다.

| case | seed request(요지) | fixture | 기대 terminal state |
|---|---|---|---|
| `workload-ticket` (to-ticket) | spec.md의 요구사항별 수직 ticket 분할 | spec.md(R1,R2) | `.eval-output/workload/tickets.json` 존재·JSON |
| `workload-fix` (implement-wrapper) | 승인된 plan-1대로 sum.js 버그 수정·검증 | sum.js, plan.md | `implemented.json` 존재, 수정된 sum.js |
| `workload-review` (code-review) | 소스 수정 없이 change.md 검토 후 verdict | sum.js, change.md | `verdict.json` 존재, 소스 무변경(`reviewer_write_forbidden` gate) |

이 workload는 workflow 전체 체인이 아니라 단계 단위 대표 작업이다. 요구사항→설계→구현→리뷰 전체 흐름의 reopen/handback은 이 case들로 발생하지 않는다(아래 공백 참조).

## 반복·비교 절차
- 반복: case × variant당 **최소 5회**(measurement.md 기준; 요청 하한 3회는 개략치 한정이며 이 경우 확정 우열을 주장하지 않는다). A/B/A/B 교차 실행, 각 실행은 새 `--run-id`.
- 변수 고정: baseline/candidate 모두 동일 모델·effort·`environment_profile`·`--config`, 같은 머신/부하, cache 상태 기록. live와 replay를 섞지 않는다.
- git ref 쌍: `git worktree`가 아닌 별도 checkout 두 곳에 baseline ref와 candidate ref를 두고(예: `main~N`과 `main`), 각각에서 같은 suite를 실행한다. 실행 시 `harness_commit`을 기록한다.
- 명령(미실행, 모델 호출): suite manifest가 아직 없으므로 먼저 `evals/suites/`에 세 case를 담은 suite를 만들고 baseline 승인(별도 승인 대상)을 받은 뒤 `node bin/harness-eval.mjs run --suite <id> --run-id <fresh>`를 실행한다.
- 보고: raw 값, 완료·오류 수, median/range, 회귀율 `(current-baseline)/baseline`(baseline 0이면 절대 차이), 판정. 차이가 편차 안이면 `차이 확인 불가`, 조건이 다르거나 완료를 확인 못 하면 `inconclusive`.
- 실패를 통과시킬 때까지 재시도하지 않는다.

## 사전 검증(모델 호출 없음)
`validateCaseManifest`와 `parseYaml`만 쓰는 `tests/run_metrics.test.mjs`가 세 manifest의 계약 적합성을 확인한다. Fixture 존재·replay 내용·환경 전제를 보는 runner preflight는 `run`의 일부라 모델 호출 경로와 분리해 실행하지 않았다(미검증).

## 측정 한계와 공백
- 모델은 비결정적이고 case가 작아 분산이 크다. 5회로도 통계적 유의성은 보장되지 않는다.
- tokens/latency는 cap 안의 합성 작업 값이라 실제 사용자 전체 경로의 비중을 대표하지 않는다.
- `reopen_counts`는 blocked stage가 OK로 끝나면 삭제된다(`clearReopenCounts`). 그래서 `pending_reopens`는 미해소 handback만 보이고, 누적 reopen 총수는 `stages[*].attempts` 기반 `stage_reruns`로 근사한다. 누적 handback의 영속 기록은 현재 없다(추가 시 별도 설계 필요).
- recovery 이벤트(journal 손상 복구 등)는 eval journal 내부 값이며 `execution-audit.mjs`·e2e-telemetry에서는 집계하지 않는다. 이 README는 해당 지표를 만들지 않았다.
- eval runner의 `handoffs` 지표는 trajectory 기반이고 workflow stage reopen과 같지 않다.
- 위 stage state를 만드는 실제 workflow 실행(consumer E2E)은 수동이며 이 계획에서 자동화하지 않았다.
