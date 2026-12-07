# ADR-015: Stage 수명주기 투영, 전이표, 복구 이벤트 로그, 수렴 규칙

상태: 제안(구현 단계별로 갱신)

## 배경

2026-11-29~12-06의 68개 커밋 중 약 60%가 (A) stage 실행 복구·takeover, (B) 설계 handback이 수렴하지 않는 루프, (C) revision/stale/reopen 상태 불일치를 한 조합씩 막는 패치였다. 공통 원인은 다음과 같다.

1. 저장된 stage entry는 `status` 문자열 하나(completed, running, blocked, failed, waiting, action_required 등)와 `stale` 객체의 여러 필드로 **실행·개정·승인 세 수명주기를 함께** 표현한다. 분기는 `stage-cli.mjs`, `stage-input.mjs`, `execution-state.mjs`에 흩어져 있고, 교차 조합이 늘 때마다 가드가 추가된다.
2. 복구는 provider별 에이전트 transcript에서 상태를 재구성한다. Claude와 Codex의 흔적 형태가 달라 한쪽 수정 뒤 정렬 커밋이 따른다.
3. 리뷰 수렴은 프롬프트 지침으로 유도한다. `REOPEN_LIMIT`(쌍 3회)·`REOPEN_TOTAL_LIMIT`(총 4회) 상한은 있으나 같은 gap이 되풀이되는지는 구조적으로 확인하지 않는다.

## 결정

저장 형식은 바꾸지 않고, 가산적 세 단계로 도입한다. 각 단계는 독립적으로 되돌릴 수 있다.

### 1. 수명주기 투영과 전이표 (`.harness/src/workflow/stage-lifecycle.mjs`)

- 저장된 entry에서 `{ execution, revision, approval }`을 계산하는 순수 함수 `projectStage(entry, context)`를 둔다.
  - execution: `idle | running | finished_ok | finished_blocked | failed | taken_over`
  - revision: `current | stale | waiting_owner | superseded`
  - approval: `not_required | pending | granted | invalidated`
- 허용 전이를 데이터 표(`TRANSITIONS`)로 선언한다. 각 상태 조합은 **적어도 하나의 나가는 명령**(실행, 재실행, takeover, 사용자 결정 중 하나)을 가져야 한다.
- 속성 테스트가 세 축의 모든 조합을 나열해 (a) 나가는 명령이 없는 데드락 조합, (b) 투영이 정의되지 않는 저장 entry를 찾는다. 발견된 항목은 결함으로 기록하고 기존 가드를 이 표를 읽도록 점진 이전한다.
- 이 단계는 동작을 바꾸지 않는다. 표는 우선 기존 동작을 문서화·검증하는 용도다.

### 2. provider 중립 복구 이벤트 로그 (`.io/runtime/orchestrator/events.jsonl`)

상태: 2a 기록·재생 구현됨, 복구 코드 전환은 미구현.

- 러너가 기존 전이 지점(`execution-state.mjs`)에서 append-only 이벤트(`stage_started`, `worker_bound`, `worker_ended`, `result_received`, `gate_passed`, `gate_failed`, `taken_over`, `reopened`, `released`)를 기록한다. ADR-016 D7 이후 `orchestrator_session_rebound`(새 오케스트레이터 세션이 같은 worktree를 이어받음)도 기록한다. 이 이벤트는 stage 투영에 영향을 주지 않는다. 이벤트는 러너가 아는 사실만 담는다. transcript 내용은 담지 않는다.
- `replayStage(events)`가 같은 entry 투영을 재현한다. 테스트가 "기록된 state == 로그 재생 결과"를 강제한다.
- 복구 코드는 이후 transcript 대신 로그 재생을 먼저 쓰도록 이전한다. transcript는 worker 종료 증명 같은 외부 사실 확인에만 남긴다.
- 로그가 없거나 손상된 기존 workspace는 현재 경로로 동작한다(호환).

### 3. 수렴 규칙은 러너가 소유한다

- 기존 `REOPEN_LIMIT`/`REOPEN_TOTAL_LIMIT`은 유지한다.
- handback의 gap에서 구조적으로 추출한 id 집합(`scopeHint`와 같은 패턴)을 저장하고, 같은 (blocked stage, owner stage) 쌍이 **이전에 닫힌 gap id를 다시 열면** 사용자 결정을 요구한다. 의미 판단이나 문구 목록은 쓰지 않는다.
- 설계 리뷰 라운드는 같은 stage에서 finding id가 단조 감소하지 않으면(새 id만 계속 증가하는 경우 포함) 설정 상한 뒤에 멈추고 사용자에게 `user_decision`을 반환한다.
- 답변 뒤 이어 실행이 다시 `USER_DECISION_REQUIRED`를 반환하면, `follows_from`이 비어 있지 않고 모든 id가 이 chain에서 답이 기록된 질문 id(`<execution-id>:<n>`)인 질문만 후속 질문이다. 그 밖의 질문(늦은 질문)이 있는 라운드는 chain당 한 번만 통과하고, 두 번째는 worker에게 돌려보내지 않고 `finish`가 orchestrator에게 `LATE_QUESTIONS` 오류와 `user_decision`을 낸다(stage는 running, 제출 결과는 그대로). 사용자가 고른 대로 `--late-questions-as-defaults true`(늦은 항목을 `요청 해석(에이전트 제안)`으로 정하라는 repair feedback을 worker에게 전달) 또는 `--allow-late-questions true`(이 라운드를 그대로 기록해 질문을 사용자에게 전달)로 `finish`를 다시 실행한다. 문구가 아닌 구조 id만 읽는다.

## 변경 동결

이 ADR의 1~3단계가 끝나고 속성 테스트가 통과하기 전에는 새 stage·상태값·재시도 가드를 추가하지 않는다. 버그 수정은 전이표에 대한 테스트를 먼저 추가하는 경우에만 받는다. 예외는 사용자 데이터 손실·보안 문제다.

## 채택하지 않은 대안

- 저장 형식을 한 번에 세 필드로 교체: 설치된 소비자의 state와 호환이 깨지고 `stage_runtime_schema_compatibility` 범위를 넘는다.
- 복구를 transcript 파싱 강화로 해결: provider마다 형태가 달라 정렬 비용이 계속 든다.
- 수렴을 프롬프트 지침 추가로 해결: 이미 효과가 없었음이 이력에서 확인된다(`Stop the design loops at their source`).

## 결과와 한계

- 투영은 초기에는 읽기 전용 진단이다. 속성 테스트가 찾는 데드락은 실제 사용 경로에서 도달 가능한지 별도로 확인해야 한다.
- 이벤트 로그는 러너가 기록하지 못한 사실(worker 내부 실패)을 복원하지 못한다. 그 경우 기존 transcript 확인 경로를 쓴다.
- 문서화된 개선 효과는 아직 측정되지 않았다. 동결 해제 전에 [eval 비교 계획](../../evals/README.md)의 고정 시나리오로 handback·복구 커밋 빈도와 완료 성공률을 비교한다.
