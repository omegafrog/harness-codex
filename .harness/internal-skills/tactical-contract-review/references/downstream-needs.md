# 하류 단계가 묻는 경로 완결성

질문과 경계는 [checklist](checklist.md)의 `C-ENTRY`, `C-FLOW`, `C-STATE`, `C-FAIL`, `C-CONSIST`, `C-REQCONFLICT`로 옮겼다.

## 효과 확인

MUST 판정 기준의 효과는 다음 plan set이 `to-ticket`까지 끝난 뒤에만 평가한다. session 기록에서 (1) `DEPENDENCY_INCOMPLETE` 재개 횟수와 소유 stage, (2) 이전 단계에서 이미 확인할 수 있었던 MUST 빈틈인지, (3) 동일 ID 빈틈의 반복 여부, (4) ID diff와 입력 snapshot 근거로 재실행을 건너뛴 단계 수를 집계한다. 새 기준의 효과를 주장하기 전에 해당 빈틈을 실제 재검토해 MUST 항목에 맞는지 확인한다. 다음 라운드 전에는 효과가 확인됐다고 쓰지 않는다.
