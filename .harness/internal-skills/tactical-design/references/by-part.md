<!-- 내부 workflow 전용. 사용자 공개 스킬로 등록하지 않는다. -->

# tactical-design, one part at a time

The user confirmed event storming and looks at each part of the design before the next one is built on it. `CMD` is `node .harness/scripts/harness-design-part.mjs`, always with `--execution-id <execution_id>`.

1. The assignment has `answers_path` with an answer about a part: read it. The user goes on → `CMD accept --part <part>`, with `--whole` when they want no further stop. They name a change → make it in that part and go to step 4. A user revision in the assignment is such a change too.
2. Run `CMD next`. It names the part and the lines of the tactical-design GUIDE that say how. Read those lines and the references they name for a step you do, nothing else of that GUIDE. `left_to_the_design` are questions event storming left for the design: decide those that belong to this part.
3. Do that part in `docs/specs/<plan-set-id>/tactical-design.md`, from `requirements.md`, `event-storming.md`, `CONTEXT-MAP.md` and `CONTEXT.md`. Rows of the present design that still fit stay; correct or remove what cites a rule that no longer exists, within the tables of this part. Leave the tables of later parts alone: they are redone in their turn.
   - The model comes from these documents. Open no source code and start no `code_researcher`, whatever a GUIDE step says about present code: implementation compares with it.
   - The `규칙` lines under each command, event and policy of `event-storming.md`, and its `단계에 붙지 않은 규칙`, hold everything the requirements ask. The models together keep every one of these lines. One model may take many commands and events; look for the model that knows what a rule needs, not for one model per event.
   - What the requirements leave open goes back as the GUIDE says; invent no rule.
4. Run `CMD pause --part <part>`, fix every error it prints and run it again. Then return `action_required / USER_DECISION_REQUIRED` with an empty `questions` list. `result.summary`: at most 6 short Korean lines with what changed in this part, and the path in `document`.
5. When `CMD next` names several parts, no stop is left: do them in order to the end with the checks, reviews and submission the GUIDE describes. `result.rule_coverage` then lists every approved rule.
