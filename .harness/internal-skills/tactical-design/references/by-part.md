<!-- 내부 workflow 전용. 사용자 공개 스킬로 등록하지 않는다. -->

# tactical-design, one part at a time

The user confirmed event storming and looks at each part of the design before the next one is built on it. `CMD` is `node .harness/scripts/harness-design-part.mjs`, always with `--execution-id <execution_id>`.

1. The assignment has `answers_path` with an answer about a part: read it. The user goes on → `CMD accept --part <part>`, with `--whole` when they want no further stop. When only some activities have their model, nothing is accepted yet: go on with step 2. They name a change → make it and go to step 4. A user revision in the assignment is such a change too.
   - A wish that changes a rule (what happens, what may or must not happen) belongs to the requirements, also when it was sent to this stage. Compare it with the rules it touches; if they say otherwise or say nothing of it, change no model and return `blocked / DEPENDENCY_INCOMPLETE` with `owner_stage: requirements` and `dependency_gap`: the user's words as they are, and the ids of the rules that have to change. The requirements take it up, event storming follows, and this part goes on from there. It is no reason to return `failed`.
2. Run `CMD next`. It names the part and what to read for it: lines of the tactical-design GUIDE, or for the domain model a method and an input file. Read those and the references they name for a step you do, nothing else. `left_to_the_design` are questions event storming left for the design: decide those that belong to this part.
   - The user asked to see some activities first → `CMD next --biz <BIZ-nn>`, for those alone.
3. Do that part.
   - **Domain model**: for each activity group the rules (`CMD group --biz <BIZ-nn> --input <file>`), read the file it names, and make the models (`CMD model --biz <BIZ-nn> --input <file>`). The replies are files in the execution directory, as the method describes. Correct every problem a command prints and run it again, until it is kept. The tables of the design are written from it by `pause`; never write them by hand. A change goes the same way, with `present_model` as the start.
   - **Later parts**: write them in `docs/specs/<plan-set-id>/tactical-design.md`, from the models, `requirements.md`, `event-storming.md`, `CONTEXT-MAP.md` and `CONTEXT.md`. Rows that still fit the models stay; correct or remove the others. Draw no class diagram: the signatures in the model tables say it.
   - The model comes from these documents. Open no source code and start no `code_researcher` or `invariant_boundary_decider`, whatever a GUIDE step says: implementation compares with present code, and the models already say which rules hold together.
   - What the requirements leave open goes back as the GUIDE says; invent no rule.
4. Run `CMD pause --part <part>`, with `--partly` when the user asked to see some activities first. Fix every error it prints and run it again. Then return `action_required / USER_DECISION_REQUIRED` with an empty `questions` list. `result.summary`: at most 6 short Korean lines with what this part decided, and the path in `document`. No reviewer is started before a stop.
5. When `CMD next` names several parts, no stop is left: do them in order to the end with the checks, reviews and submission the GUIDE describes. `result.rule_coverage` then lists every approved rule.
