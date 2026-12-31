# 규칙과 실제 검사

이 문서는 색인이다(ADR-016 D12). 규칙 하나하나와 그 규칙을 강제하는 검사 코드·회귀 테스트는 생성 파일 [enforcement-rules.md](enforcement-rules.md)에 있다.

## 규칙을 고치는 방법

- 정본은 `tests/enforcement-rules.json`이다. 규칙마다 `id`(`ENF-NNN`, 바꾸지 않는다), `section`, `rule`, `enforcement`, `limit`(남는 판단), `checks`(검사 코드 경로), `tests`(`tests/*.test.mjs`)를 둔다.
- 고친 뒤 `node scripts/enforcement-map.mjs`로 [enforcement-rules.md](enforcement-rules.md)를 다시 만든다. 생성 파일은 직접 고치지 않는다.
- `tests/enforcement_map.test.mjs`가 없는 검사·테스트 경로, 중복 id, 낡은 생성 파일, 이 색인의 100줄 초과를 실패로 잡는다. `node scripts/enforcement-map.mjs --check`도 같은 대조를 한다.
- 새 오류는 `correct`로 반복 사례와 기존 검사 누락을 확인한 뒤 아래 seam을 넓힌다. 같은 역할의 검사기를 새로 만들지 않는다. 오류 이력을 추측해 행을 만들지 않는다.
- 폐기된 흐름(writer 위임, `harness-stage:` launch/bind 지시)의 규칙은 옮기지 않았다. 흐름을 없애면 해당 규칙 행도 지운다.

## 통제 계층

| 계층 | 하는 일 | 위치 |
|---|---|---|
| 쓰기 시점 검사 | stage 소유가 아닌 경로 쓰기를 거부하고, 쓰는 순간 문서 구조를 검사한다 | `.harness/scripts/harness-write-guard.mjs`, `.harness/src/workflow/write-structure.mjs` |
| stage 완료 gate | `finish`가 산출물·소유권·문서 gate를 검사하고 실패를 같은 작업자에게 `gate_error`로 돌려준다 | `.harness/src/workflow/stage-gates.mjs`, `stage-lifecycle.mjs`, `requirements-document-gate.mjs`, `stakeholder-analysis-gate.mjs`, `domain-model-gate.mjs`, `design-freeze-gate.mjs`, `.harness/src/gates/` |
| Stakeholder 토의 | 새 아이디어와 새 목표는 사용자 인터뷰를 먼저 거친다. 코드가 쓰는 사람이 겪는 일의 자리마다 상태와 출처를 확인하고, 모르는 자리가 남거나 사용자가 정리를 확인하지 않으면 역할을 시작하지 않는다. 고정 네 역할의 제안(역할당 5개)·쟁점(10개)·거부(역할당 3회)와 답변 형식을 코드가 확인하고, 문서의 토의 절을 기록에서 쓴다. gate가 의도 확인, 끝나지 않은 라운드, 쟁점별 사용자 결정과 출처, 의도 대조, 문서와 기록의 일치를 검사한다. 쟁점이 제안을 왜곡했는지와 의도가 미묘하게 바뀌었는지는 대조 역할과 사용자가 확인한다 | `.harness/src/stakeholders/interview.mjs`, `discussion.mjs`, `stakeholder-analysis-gate.mjs` |
| 러너 guard | 실행 위치, stage 순서, 중단 stage 이어받기, commit, 이벤트 기록을 러너가 정한다. Codex가 subagent hook을 실행하지 않으면 제출 수신 때 기록 없는 하위 agent를 찾아 `subagent_hook_not_running` 환경 차단으로 멈춘다. 그 뒤에 다른 이벤트가 기록됐으면 hook은 살아 있는 것이므로 막지 않고, 기록이 빠진 검토만 다시 요구한다(`hook-liveness.mjs`) | `.harness/src/workflow/cli-context.mjs`, `stage-takeover.mjs`, `stage-commit.mjs`, `.harness/scripts/harness-native-stage.mjs` |
| 결정적 리뷰 검사 | 리뷰 결과·범위·재시도를 구조로 검사한다 | `.harness/src/workflow/spec-review.mjs`, `plan-review.mjs`, `contract-review.mjs`, `tactical-contract-review.mjs`, `review-attempts.mjs`, `.harness/src/wrapper/` |
| tactical contract review (interface 모드) | 러너가 설계를 범위 묶음으로 나눠 reviewer마다 하나를 배정하고, 실행 기록에서 묶음 읽기 범위를 확인해 안 읽은 줄을 돌려보낸다. 결과는 `{verdict, findings}` 모양이며 blocking finding은 존재하는 근거 경로를 가져야 한다. 스냅샷마다 모든 묶음에 검토가 있어야 하고, 같은 묶음 digest의 이전 결과는 이어받는다. 이어받기(id별·묶음별)는 reviewer 기준 파일(tactical-contract-review의 GUIDE.md와 references/*)의 digest가 결과를 만들 때와 같을 때만 유효하고, 기준 정보가 없는 이전 기록은 이어받지 않는다(`review-criteria-digest.mjs`). id 장부(`checked`)와 기존 코드 확인(symbol_facts·C-EXISTING)은 design 모드에서만 쓴다. interface 모드 reviewer는 코드를 열지 않는다 | `.harness/src/workflow/range-review.mjs`, `tactical-contract-review.mjs`, `.harness/scripts/harness-agent-event.mjs` |
| interface 계약 재검토 (review-ledger, stage-duties) | 차단 지적과 충돌은 소유 단계가 끝내지 못한 책임(`duty`)을 적어야 막는다. 없으면 한 번 되돌려 묻고, 그래도 없으면 비차단으로 기록한다. 일치 검토의 첫 충돌은 고치기 전에 gate가 고칠 단계를 정하며, 상위 단계면 아래 문서를 고치지 않고 끝낸다. 재검토 묶음에는 지적이 가리키는 결과의 정의 행 전체를 넣는다. 첫 검토 뒤에는 finding을 ledger에 고정 id로 남기고 변경·관련 줄만 재검토한다. finding은 인용 줄이 그대로면 열려 있고, 재검토 `resolved` 또는 근거 있는 이의(1회)에 동의해야 닫힌다. 한 번 고치고 재검토해도 열려 있거나 상위 단계 소유면 추가 검토를 시작하지 않는다. 바꿀 내용 없는 재실행(`reply --rerun true`)이면 section writer를 시작하지 않는다. 차단 지적이 없으면 `fix` writer에게 할 일이 없다고 바로 끝내게 한다. `design_consistency_reviewer`는 계약 검토가 통과한 뒤에만 시작한다. | `.harness/src/workflow/review-ledger.mjs`, `stage-duties.mjs` |
| tactical-design 리뷰 라운드 (design-review-ledger, submission gate) | 규칙 대조와 계약 검토는 병렬로 시작하고 두 결과의 지적을 한 번에 반려한다. 규칙 reviewer에게는 규칙·statement 칸이 채워진 결과 파일을 준다. 계약 검토가 현재 본문을 모두 덮으면 규칙 충돌과 계약 지적을 execution별 장부에 고정 id로 남기고, 그 뒤에는 열린 지적과 바뀐 문장만 계약 reviewer가 한 번 재검토한다. 첫 라운드에서 확인되지 않은 규칙만 규칙 reviewer가 한 번 더 받고, 그 밖의 규칙 reviewer는 거절한다. 재검토 뒤에도 열려 있거나 requirements 소유면 더 검토하지 않는다. 다음 execution은 마지막으로 검토된 본문의 장부를 이어받아 첫 검토부터 바뀐 문장과 되돌아온 빈틈만 본다(새로 쓴 문장이 60KB를 넘으면 전체 검토, 지운 문장은 세지 않는다; 검토 기준이 바뀌면 통과한 내용은 유지하고 열린 지적은 본문이 그대로여도 다시 판정). 사용자 답변과 수정 요청은 원문 그대로 reviewer에게 준다 | `.harness/src/workflow/design-review-ledger.mjs`, `review-ledger.mjs`, `user-decisions.mjs`, `tactical-submission-gate.mjs`, `design-rule-check.mjs`, `.harness/scripts/harness-agent-event.mjs` |
| 의미적 리뷰 | 구조 검사가 잡지 못하는 의도 오해, 과잉 설계, 누락 기능을 독립 리뷰어가 본다 | `.harness/internal-skills/*/GUIDE.md`, `.harness/agents/` |
| 설치·Doctor | 설치·갱신이 hook과 runner를 맞추고 Doctor가 어긋남을 보고한다 | `.harness/src/installer/`, `.harness/src/doctor/` |

## 생성 규칙 표의 절

[enforcement-rules.md](enforcement-rules.md)는 다음 절로 나뉜다. 각 행은 규칙, enforcement, 검사, 테스트, 남는 판단을 가진다.

- 공통: 실행 위치, 이벤트 로그, 질문·승인, stage 순서·이어받기, 작업자 제출
- 통합 계약 완료 gate, implement-wrapper 최종 완료 gate
- orchestrator 메인 세션 쓰기 가드
- Tracker lifecycle와 mirror gate, Workflow worktree 종료 gate
- 세션 출력 경계, 실행 전제 누락, 기존 Spec 산출물
- 설치/업데이트의 반복 수동 수리 방지, 구현 전 프로젝트 준비
- E2E 실패 학습과 이력 보존, 요구사항·계획·구현 추적
- Spring Boot Diagnostic Log Schema v1

## 관련 문서

- 모델·용어·호환성: [domain](../../.harness/agents/domain.md)
- workflow 수명 주기: [workflow-lifecycle](workflow-lifecycle.md)
- 단순화 결정: [ADR-016](adr-016-workflow-simplification.md)
