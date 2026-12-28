# 서브에이전트 실행과 결과

stage 실행은 `node .harness/scripts/harness.mjs next`가 정한다. orchestrator는 실행 명령을 직접 조합하지 않는다.

## 실행 배정

`next`가 `kind: spawn`을 주면 `subagent_type`·`model`·`effort`·`prompt`를 바꾸지 않고 서브에이전트 하나를 띄운다. 끝날 때까지 기다린 뒤 다시 `next`를 실행한다. 같은 stage를 중복 실행하지 않는다.

## 결과 처리

결과 판정·기록·후속 stage 선택은 실행기가 한다. orchestrator는 다음 `next`의 `kind`만 따른다. `ask`는 한국어로 그대로 보여 주고 사용자 답을 `harness.mjs reply`로 넘긴다. 묶음(`batch`)으로 나뉜 질문은 묶음마다 `ask`/`reply`를 반복한다. `recover`는 반환된 `next`를 따른다.

## UI 적용과 보류

실행기는 `interface`나 `to-ticket`을 시작하기 전에 `frontend-design-brief`가 없거나 낡았으면(화면이 인용한 요구·설계 행의 digest 변경, 새 UI 관련 ID) 먼저 실행한 뒤 원래 stage를 이어서 시작한다. UI 적용 여부와 `ui.md`는 이 stage가 소유한다. 화면의 모습은 프런트 ticket의 `frontend-implementation`이 impeccable 흐름으로 정하며, 그 단계가 묻는 디자인 질문은 사용자에게 그대로 전달한다. 보류·적용 여부를 묻는 `ask`는 사용자 답을 그대로 `reply`로 넘긴다.

## 상위 stage 되돌아가기

`blocked/DEPENDENCY_INCOMPLETE`의 `owner_stage`·`dependency_gap`이나 `gate_error`의 소유 stage가 있으면 실행기가 가장 앞선 소유 stage를 다시 연다. 사용자가 단계 수정을 요청하면 [workflow-rewind](../../workflow-rewind/SKILL.md)를 따른다.

## Workflow 완료

`next`가 `kind: done`을 주면 완료 결과와 산출물 경로를 한국어로 보고한다.
