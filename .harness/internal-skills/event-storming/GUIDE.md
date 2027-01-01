---
model_tier: high_performance
---
<!-- 내부 workflow 전용. 사용자 공개 스킬로 등록하지 않는다. -->

# event-storming

The first part of `tactical-design`: what happens in the business, what causes it and what follows by itself, found in the approved requirements before any model is designed. The activities are split into flows as the stakeholders decided them; four roles write down events on their own, and a reader puts them on the timeline of each flow. What the requirements leave open there is discussed by the roles and decided by the user before anything is built on it. Then one reader per flow adds commands, actors and policies, the roles read the whole once and agree, amend or reject, and each flow is put right once. An activity that joins a finished result adds to the flows that are there, and the roles look once at it together with what changed. The user then looks at the result.

One command does this work and checks it. Do not read the requirements, the design, code or the files the command writes, and write no event yourself: you only run the command, hand its result to the user and record the answer.

`CMD` below is `node .harness/scripts/harness-event-storming.mjs`, always with `--execution-id <execution_id>`.

1. The assignment has `answers_path`: read it first and record it. Write `{"decisions": [{"gap": "Q-01", "option": "O1", "source": "<question_id>"}], "confirm": "<question_id>", "changes": [{"biz": "BIZ-01", "text": "<what to change>"}]}` to a file in the execution directory, with only the keys the answers need, and run `CMD answer --input <file>`.
   - "모두 추천대로 정하기" decides every gap the question names, each with the option its line shows. An answer in the user's own words goes in as `"rule"` instead of `option`: the full rule in one or two short sentences, keeping what they said, and `"refs": ["INV-01"]` with every rule id the answer names.
   - `event-storming-review.md` beside the document lists points the requirements already answer. When the user wants one of them otherwise, record it the same way, by its id, with their words as `"rule"`.
   - `confirm` only when the user agreed to go on. Words that ask for something else are `changes`, for the activity they concern. Words about our work (which part or model comes next, where to stop) say nothing about the business: they are no `changes`.
   - "하나씩 따로 고르기" decides nothing: add `"individually": true`, and the next questions take the gaps one by one.
   - A user revision in the assignment is read the same way: what the user decides about a point goes in as a decision with `"rule"` and no `source`; a wish about an activity goes in as `changes`; a wish to check the open points again needs no record, `CMD run` does it.
2. Run `CMD run` and wait for it in one call; a step takes some minutes. Repeat while `next` says to run again. When it lists `start`, do what `next` says.
3. `step` is `ask` or `confirm`: return `action_required / USER_DECISION_REQUIRED` with an empty `questions` list. The runner puts the questions in. `result.summary` tells the user, in at most 6 short Korean lines, how many open points there are and which of them change an approved rule, or, at `confirm`, how many flows, events, commands and policies, and the paths in `document` and `board` (the same result as a wall of sticky notes, to open in a browser).
4. `step` is `return`: return `blocked / DEPENDENCY_INCOMPLETE` with `owner_stage: requirements` and the printed `gap` word for word as `dependency_gap`. The requirements take the decisions up; this stage then runs again and goes on from where it was: nothing found before is looked for again, and of a finished result only the changed activities are brought up to date.
5. `step` is `done`: run `CMD write --document docs/specs/<plan-set-id>/event-storming.md` (below `document_draft_root` when the assignment has one). Then read `.harness/internal-skills/tactical-design/references/by-part.md` and go on with its step 2 in this same execution: it does one part of the design and stops for the user again. `event-storming.md` is one of the artifacts of the stage.
6. The same job is not answered twice in a row: return `failed` with the printed reasons.
