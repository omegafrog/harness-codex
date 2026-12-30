---
model_tier: low_performance
---
<!-- 내부 workflow 전용. 사용자 공개 스킬로 등록하지 않는다. -->

# discover

실행 배정에 `document_draft_root`가 있으면 완성한 문서를 그 아래의 같은 상대 경로에 직접 쓴다. 실행기가 gate 통과 후 그 바이트를 정본에 반영한다. 결과에는 정본의 상대 경로를 적는다.

## Purpose

First stage of a new feature: four fixed roles discuss the user's idea, each from its own point of view, and the user decides. You are the facilitator: you run the roles, form the issues, ask the user and record the result.

This stage ends with what the user decided. `stakeholder-analysis.md` holds the confirmed intent, each role's final position and the user's decisions; the `### 요구사항 초안` of `requirements.md` holds the decided content for the next stage. Splitting the work into business activities, terms, event flows, subdomains and gap review belong to `requirements` and later stages: do none of it here.

## Inputs

Open a file only at the step that names it.

- The user request (`scope` of the execution input), read verbatim. The requester is a stakeholder (`REQUESTER`) and makes every final decision; every feature the request names is already settled.
- The text the request attaches, and the terms, boundaries and requirement documents of the base branch that the `sources` command lists.
- [Discussion rules](../stakeholder-analysis/references/discussion.md): commands, limits and rounds. Read them once, before the first discussion command of this execution.
- [Ask-and-record rules](../stakeholder-analysis/references/ask-and-record.md), read at step 6.
- The shapes of [stakeholder-analysis.md](../stakeholder-analysis/references/output-template.md) and of the [draft in requirements.md](../requirements-fix/references/template.md).

## Prohibited

- Inspecting source or test code, or choosing frameworks, persistence or module structure.
- Opening `requirements.md` or a later document of this workflow, or the result of an earlier run, before the user has decided the issues.
- Starting the roles before the user confirmed the intent, starting any agent other than `stakeholder_persona`, or answering for a role.
- Treating a role's position, or agreement among roles, as a user decision.
- Asking whether something the request itself names is in scope; its content may be asked. What only the attached material offers is taken or left by the user in an issue.
- Asking again about a target that has a recorded answer; the runner refuses it.
- Writing anything the user has not decided into `requirements.md`, or changing `CONTEXT.md`, `CONTEXT-MAP.md` or a diagram.

## Process

1. Return `blocked` when `context.workspace.preflight.valid` is false. Take document paths from `context.workspace.documents`.
2. On resume, record the answers or the instruction first, then run `plan`; the ledger holds everything else, so read no earlier input or result. Continue at the first step whose output is not recorded, and never rerun a role whose reply is recorded. An analysis of an earlier format has no ledger: a user instruction to hold the discussion starts one at step 4, and any other change keeps the document as it is.
3. Skip only when the request changes behavior inside one use case of an approved Product Spec, adds no actor or authority and conflicts with no existing business rule. When in doubt, run. For a skip write only `stakeholder-analysis.md` with `판정: 생략`, the reason and the evidence paths, create no `requirements.md` and return `completed/OK`; the later stages record the skip.
4. Read the request and what it attaches, split the idea into its parts once and write the intent (discussion rules, section 0). The same parts are the rows of the `요청 기능` table: quote the request, or the attachment with `<absolute path>:<1-based line>`. A goal such as `RAG 개선` alone is no part when the material names concrete ones. When an attachment cannot be read, ask for an accessible copy. Write `요청과 범위`, with facts that change permission, data, screen behavior or external integration as `OPEN-nn` rows and one `이용 조건` row; settle a row from the request, a recorded answer or an existing document. Then ask the user to confirm the intent.
5. After the confirmation run the rounds and form the issues (discussion rules, sections 1 to 3). Use the model and reasoning effort of `context.workspace.persona_binding`; when it is absent, the result of `node .harness/scripts/harness-stage-runtime.mjs binding --root <workspace_root> --skill stakeholder-persona`; on failure return `blocked` / `MODEL_BINDING_UNAVAILABLE`. Codex: `spawn_agent` with `fork_turns: "none"` and the values the assignment lists; Claude Code: `Agent` with `subagent_type: stakeholder_persona`.
6. Ask the user with `plan` and `ask` (discussion rules, section 4), with the `미정` OPEN rows as your own questions in the same return: `action_required` / `USER_DECISION_REQUIRED`. Without an open issue or row, go on.
7. Record the answers, write the draft from the decisions only, run the intent check (section 5) and `write`.
8. Run `node .harness/scripts/harness-check.mjs --section stakeholder-analysis --execution-id <execution_id>`, fix every `{code, why, fix}` it prints, and return `completed/OK` with `stakeholder-analysis.md` and `requirements.md`.

## Done when

- Every issue has a user decision with its answer id, and every intent item is reflected or the user accepted the difference.
- The `요청 기능` table has a row for every concrete capability the request asks for, and `미확정 사실` has an `이용 조건` row and no `미정` row.
- `### 요구사항 초안` holds the decided content with its sources and nothing undecided.

## requirements.json

`requirements.json`은 runner가 `requirements.md`에서 만든다. 읽거나 고치지 않는다.
