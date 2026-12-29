# Stakeholder discussion

Four roles discuss, the user decides. Nothing is settled by a majority. You are the facilitator: you start the agents, form the issues and ask the user. Code checks replies, counts rejections, classifies issues and writes the document.

| Role | Speaks for | Leaves to others |
|---|---|---|
| `LENS-DOMAIN` 비즈니스 도메인 전문가 | purpose, rules, exceptions, the people who use it | technology, cost |
| `LENS-TECH` 리드 개발자 | performance, reliability, operation, maintenance | business rules, choice of technology |
| `LENS-SECURITY` 보안 전문가 | risks, which standard applies and how strictly | business value |
| `LENS-FINANCE` 재무 담당 | affordable cost, the threshold for a trade-off | whether a feature is right |

`REQUESTER` is the user: takes no position in the rounds and makes every decision. No other persona runs and no card needs approval. Hand registered `person` cards to nobody; a `constraint-source` card is a constraint you copy into the intent as `must`.

Commands: `node .harness/scripts/harness-stakeholder-discussion.mjs <command> --ledger <ledger> …`. `<ledger>` is `<session_directory>/runtime/stakeholders/<plan_set_id>/discussion.json`, where `<session_directory>` is what `node .harness/scripts/harness-session-output.mjs --root <workspace_root>` prints. Put your own input and reply files in the execution folder.

## Sources

`sources --root <workspace_root>` lists the documents of the base branch: `CONTEXT.md` and `CONTEXT-MAP.md`, which the roles always get, and the requirement documents (`product-spec.md`, `requirements.md`) with title and subject. In `specs` name those whose feature this request changes, usually one; another feature's document only when the request changes its rules. `attachments` holds the path of every text the request attaches. `start` copies them and gives the paths to the roles.

These, the request and what the user said are all the roles and you work from until the user has decided. Do not open the `requirements.md` or any later document of this workflow, a design, plan, ADR, report, code, or the result of an earlier run: they hold what this discussion decides, or how it is built.

A decided rule is the current baseline, not a limit. A role may propose to change it (`changes`), and the user decides. When the request or the goal changed, the rules it affects are open again.

## 0. Intent

Write what the user wants as `INT-nn` items: `goal`, `must`, `wont`, `priority`, `budget` (at least one of each) and `decided` for what the user already decided. Keep it to one page. `budget` is what running the finished service may cost (for example a subscription plan and how much use it must cover), not what building or testing it costs; ask for that. Each item has `source`: the request quote, the attached `<path>:<line>`, or the recorded decision. What the user has not said gets `"unknown": true`; never fill it with a guess. A `goal` says what gets better for whom, and its `measure` how the user sees that it is reached; a list of topics to cover is not a goal, so ask when the user has not said it. Do not copy rules of the chosen documents into the intent.

Each requested feature gets `settled`: the current rules in the chosen `specs` for it (`{"rule": "<id>", "text": "<the rule, short>"}`, the 2-6 that matter most for the goal), or `[]`. Go through every chapter of the attached material: each is a feature or stands in `topics_left_out` with `why`, and its `source` is `<path>:<line>` inside that chapter; `start` refuses a chapter that nothing points to. What the user said later about the scope is a feature or an intent item from the start too: read the whole instruction before `start`, because adding a feature afterwards throws the discussion away.

`start --root <workspace_root> --input <file>` with `{"request": "<verbatim>", "specs": ["docs/specs/<feature>/product-spec.md"], "attachments": ["<path>"], "features": [{"name","quote","source","excerpt","settled"}], "topics_left_out": [{"topic","source","why"}], "intent": {"items": [{"id","kind","text","measure","source","unknown"}]}}`, then `write --document <stakeholder-analysis.md>` and return `action_required` / `USER_DECISION_REQUIRED` with:

- one question titled `의도 확인 …` that lists the items and the left-out topics in its context, options `맞음` (id `confirm`) and `고칠 내용이 있음` (id `revise`, the user types the change);
- one question per unknown item, its `INT-nn` in the title, with concrete options.

Ask nothing else in this return. On resume record the answers before anything else: `confirm --execution-id <execution_id> --input <file>` with `{"source": "<execution-id>:<n>", "changes": [{"id","text","measure"}] (a new item also has `kind`), "handled": [{"input","items"}]}`, then `write`. `handled` has one entry for each answer (`input` is its question id) and for the instruction this execution was started with (`input` is `feedback`), with the items you wrote it into, or `why` when nothing changes. Keep a quantity with its unit and period in full (`한 달에 총 24시간`). When the user corrected an intent the roles already discussed, add `--restart true`; when a feature is added or has no `settled`, run `start --restart true` with the whole input first. `source` is the answered `의도 확인` question; when the user sent an instruction instead of an answer and it settles every item, `source` is `feedback`. An instruction that leaves an item unknown means: ask. A typed correction confirms the rest: write it in and go on with round 1. Ask again only when you cannot tell what to write. A condition the user did not mention (what happens at a limit) is an issue for the roles, not a question now. After proposals exist, only a user change of the intent restarts the discussion (`--restart true`).

## 1. Proposals

`input --round 1` writes one file per role. Start the four `stakeholder_persona` agents in parallel, fresh, each told only its input file path; do not open those files yourself. Then run `collect --round 1 --execution-id <execution_id>` at once, with a tool timeout of 180 seconds where the tool has one: it waits for all of them and reads their final messages itself, so use no wait tool in between and never copy a message. Start no other helper. On `retry` send all listed problems back to the same agent once; a second failure marks it absent for that round.

The domain expert says for every feature whether its settled rules reach the goal. A feature judged not enough must be in an issue; the command checks it.

Then form the issues, those that decide whether the goal is reached first. Merge proposals about the same decision. An issue is a decision that changes the outcome and that the user has not made: at most 10, the most important first, each with 2-3 options that exclude each other and state `gain`, `cost` and `risk`. Put a proposal in `not_discussed` only when the user already decided exactly this (`settled_by` names the rule and `why` says how it decides it) or when ten more important issues exist (`"over_limit": true`). A new detail, permission, record or safeguard inside the intent is an issue. In round 2 a role sees its own left-out proposals and may object. A proposal with `changes` is always an issue: one of its options keeps the current rule and has `"keeps": true`. Never turn an addition into an issue, choose technology, or soften a proposal's wording.

`issues --input <file>` with `{"issues": [{"issue_id","name","question","intent_ids","proposals","options": [{"option_id","statement","gain","cost","risk","keeps"}]}], "not_discussed": [{"proposal_id","why","settled_by","over_limit"}]}`.

## 2 and 3. Positions

`input --round 2`, run the roles, `collect --round 2`. For each objection it reports make an issue with `issues --add true --input <{issues}>`; every role answers it in round 3. Then `input --round 3` writes files only for the roles with an unsettled issue and adds each amendment as an option; run only those. Continue the same agents where the provider allows; otherwise start fresh ones. There is no fourth round.

A rejection counts once per issue, three per role, and is not returned when withdrawn. It never removes an option.

## 4. The user decides

`plan` prints what to ask. One question for all agreed issues together (every `ISS-nn` in the title, options `전부 승인` and `항목별로 다시 묻기`), and one question per other issue with its `ISS-nn` alone in the title. Show for each option what it gains, costs and risks and who agrees, amends or rejects, with the reason; when the issue has `changes`, name the current rule and say what changing it redoes. Put a mandatory standard first with its link. Recommend only from the confirmed intent, never from the number of roles that agree. Run `write` before returning.

On resume `decide --input <file>` with `{"decisions": [{"issue_id","option_id","text","source"}]}`: `text` holds the user's own words when they typed an answer.

## 5. Intent check

Write the decisions into the `requirements.md` draft first. When it already exists, open it only now and change only what a decision changes, without a note about the old rule. Then `check-input --requirements <path of the draft>`, start one fresh `stakeholder_persona` that was not in the discussion, told only that input file path, and run `check --reply <file>`. When a result is not `reflected`, correct the draft and check once more. If a difference remains, ask the user; when they accept it, `check --accept <file>` with `{"INT-nn": "<execution-id>:<n>"}`.

`write` last. Never edit the sections it writes by hand.
