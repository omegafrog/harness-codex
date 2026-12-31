# 실행 입력 준비

실행 입력은 `node .harness/scripts/harness.mjs next`가 준비한다. orchestrator는 사용자 질문을 보여 주고 답을 넘기기만 한다.

## 사용자 답변으로 재개

`kind: ask`의 질문·선택지·추천안을 한국어로 그대로 보여 주고 멈춘다. 사용자 대신 답하지 않는다. 사용자가 답하면 사용자 답 원문을 `node .harness/scripts/harness.mjs reply --text '<사용자 답 원문>'`으로 넘긴다. 선택지 답은 `--choices '<JSON>'`, 추천안 수용은 `--intent recommended`를 붙인다. 끝난 stage에 대한 수정 요청은 `--revise-text '<사용자 답 원문>' --revise-stage <stage-id>`로 넘긴다. “모두 추천” 같은 일괄 답변은 사용자에게 제시된 질문 묶음에만 적용한다. 질문이 많으면 실행기가 최대 4개씩 묶어 `batch: {index, total}`과 함께 묻는다. `reply`는 현재 묶음의 답만 기록하고, 남은 묶음은 다음 `ask`로 이어진다. 마지막 묶음까지 답해야 worker가 모든 답을 받아 다시 실행된다. 새 session은 사용자 턴 원문을 `next --request`로 넘긴다. 원문이 대기 중인 단일 질문의 선택지 id·label과 정확히 같으면 runner가 그 답으로 기록한다. 아니면 `ask`가 `reply_required: true`와 `user_message`를 돌려준다. 이때 같은 질문을 다시 묻지 않고 `user_message`를 선택지에 대응해 `reply`를 실행한다. 선택지에 없는 답이나 자유 서술은 `--choices '[{"question_id":"<id>","text":"<그 질문에 대한 사용자 말>"}]'`로 질문마다 `text`를 넘긴다(선택지와 `text`를 함께 줄 수도 있다). `--text`와 `--revise-text`는 한 번에 같이 넘기지 않고, 열린 질문의 답에는 `--revise-text`를 쓰지 않는다. 사용자가 답 대신 다른 단계나 변경을 요청하면 `ask`의 안내대로 `--revise-text`·`--revise-stage`로 넘긴다. 사용자 답은 줄이거나 다듬지 않는다. `conversation.last_ask`도 직전 질문을 보여 준다. 사용자가 답 대신 질문을 되물으면 대화에서 답하고 같은 ask를 계속 기다리며, `reply`를 실행하지 않는다. 일반 질문의 `reply`는 대화 기록 수집 여부를 확인하지 않는다. 현재 대화에서 실제로 받은 답을 전달하고, 기록에서 찾지 못했다는 이유로 전달을 보류하지 않는다.

## 사용자 승인 답변 전달

승인을 물을 때 요약과 산출물 경로를 보여 주고 승인 또는 수정 요청을 자유롭게 답하도록 안내한다. 고정 문구를 요구하지 않는다. 답의 뜻이 실제 승인일 때만 `reply --text '<사용자 답 원문>' --intent approve`로 넘기고, 모호하면 다시 묻는다.
