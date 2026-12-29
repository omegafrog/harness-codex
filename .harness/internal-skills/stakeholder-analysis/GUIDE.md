---
model_tier: implementation
---
<!-- 내부 workflow 전용. 사용자 공개 스킬로 등록하지 않는다. -->

# stakeholder-analysis

실행 배정에 `document_draft_root`가 있으면 완성한 문서를 그 아래의 같은 상대 경로에 직접 쓴다. 실행기가 gate 통과 후 그 바이트를 정본에 반영한다. 결과에는 정본의 상대 경로를 적는다.

## Purpose

First stage of a new feature: four fixed roles discuss the user's idea, each from its own point of view, and the user decides. It turns the request into confirmed intent, puts the roles' final positions next to the user's decisions in `stakeholder-analysis.md`, and starts the living spec `requirements.md` from what the user decided. This stage is the facilitator: it runs the roles, forms the issues, asks the user and records the result. It does not write the Product Spec; the stages from `subdomain-candidates` to `requirements-fix` continue the requirements.

## Inputs

- The user request (`scope` of the execution input), read verbatim. The requester is a stakeholder (`REQUESTER`) and makes every final decision; every feature the request names is already settled.
- Any attached text reference explicitly named in the request. Read it before defining the requested-feature rows.
- [Discussion rules](references/discussion.md): the four roles, commands, limits and rounds. Read them in full before step 5; they are not included in the assignment prompt.
- [Ask-and-record rules](references/ask-and-record.md), read at step 8. [Output template](references/output-template.md), the [requirements.md template](../requirements-fix/references/template.md) and the [persona contract](../stakeholder-persona/GUIDE.md).
- The terms, the boundaries and the requirement documents of the base branch, chosen with the `sources` command (discussion rules, Sources). Until the user has decided the issues, open no `requirements.md` or later document of this workflow and no result of an earlier run; they are not input of the discussion.

## Prohibited

- Inspecting source or test code, or choosing frameworks, persistence or module structure.
- Starting the roles before the user confirmed the intent, running any other persona, or answering for a role.
- Treating a role's position, or agreement among roles, as a user decision.
- Asking whether something the request itself names is in scope; its content may be asked. What only the attached material offers is taken or left by the user in an issue.
- Treating a broad goal or project label (`RAG 개선`, `검색 고도화`) as the complete feature breakdown when the request cites a source document with concrete capabilities.
- Writing anything the user has not decided into `requirements.md` or `CONTEXT.md`.

## Process

1. Use the active workspace as cwd. Return `blocked` when `context.workspace.preflight.valid` is false; take document paths from `context.workspace.documents`. Use those exact paths to check, read or write either file. Scope discovery under `docs/specs/` to `product-spec.md` candidates for the skip decision.
2. On resume, read the actual answers or the instruction and `plan` of the discussion command; the ledger holds everything else. While the intent is not confirmed, record the answers with `confirm` first; no helper starts before that. Continue at the first step whose output is not recorded; never rerun a role whose reply is recorded. A `--feedback`, recovery or takeover run (the input has `context.previous_result_ref` or an `input_refs` entry of `kind: previous_execution_result`) reuses the recorded discussion. An analysis of an earlier format has no ledger: a user instruction to hold the discussion starts one at step 5, and any other change keeps the document as it is.
3. Skip decision. Skip only when all hold: the request changes behavior inside one use case of an existing approved Product Spec, adds no actor or authority, and conflicts with no existing business rule. When in doubt, run. For a skip, write only `stakeholder-analysis.md` with `판정: 생략`, the reason and the evidence paths, create no `requirements.md`, then return `completed/OK`. The later requirements stages then record the skip without writing and the tactical design stages run as before.
4. Extract requested features before the discussion. If the request says to improve/build something based on an attached reference, read the referenced text and split it into distinct, observable capabilities or user outcomes; do not use the umbrella goal as the only feature. Keep the original request verbatim in section 1 and treat the broad phrase as goal/context. Record each adopted capability as a `REQUESTER` / `확정` row with its exact source phrase and `<absolute path>:<1-based line>`. Do not turn examples, alternatives or explanations into scope unless the request adopts them. If the source contains unresolved alternatives, ask a feature content question rather than choosing one. If an explicitly named attachment is inaccessible, ask the user for an accessible copy and do not invent the breakdown. Without attached material, list the concrete features named in the request as before.
5. Write the intent and ask the user to confirm it (discussion rules, section 0). Write `stakeholder-analysis.md` with `요청과 범위` first, then return `action_required` / `USER_DECISION_REQUIRED`. Record facts that change permission, data, screen behavior or external integration as `OPEN-nn` rows; settle a row from the request (`확정`, 근거 `요청 원문 "<exact substring>"`), a recorded answer or an existing document. Keep one `이용 조건` row.
6. After the confirmation run round 1, in which every role speaks to every part of the idea, and form the issues (discussion rules, section 1). Until step 9 is done, do not read further sections of the stage GUIDE. Use `context.workspace.persona_binding` (model, reasoning effort) of the input; when it is absent, the result of `node .harness/scripts/harness-stage-runtime.mjs binding --root <workspace_root> --skill stakeholder-persona`; on failure return `blocked` / `MODEL_BINDING_UNAVAILABLE`. Start fresh native `stakeholder_persona` subagents (Codex: `spawn_agent` with `fork_turns: "none"` and the `model` and `reasoning_effort` listed for it in the assignment; Claude Code: `Agent` with `subagent_type: stakeholder_persona`).
7. Run rounds 2 and 3 (discussion rules, sections 2 and 3); without issues there is none.
8. Ask the user with `plan` and `ask` (discussion rules, section 4), and the `미정` OPEN rows as your own questions in the same return: `action_required` / `USER_DECISION_REQUIRED`. Without an open issue or row, go on.
9. Record the answers, write the `requirements.md` draft from the decisions only, run the intent check (section 5) and `write`. Then complete.

## Completion

- `stakeholder-analysis.md` holds the user's decisions, each role's final position, the confirmed intent and the intent check, all written by the discussion command and equal to its record, plus `요청과 범위`.
- Every issue has a user decision with its answer id, and every intent item is reflected or its difference was accepted by the user.
- The requested-feature table lists every concrete capability the request asks for, including those extracted from a cited attached source, as `REQUESTER` / `확정` with its exact quote and source. The `미확정 사실` table has an `이용 조건` row and no `미정` row.
- `requirements.md` holds the decided rules in `요구사항 초안` with their sources, and nothing undecided. Rejected options and additions are not reintroduced by later stages without a new user decision.
- The runner commits `docs/specs/<plan-set-id>/` when this stage completes. `subdomain-candidates` continues from both documents.
