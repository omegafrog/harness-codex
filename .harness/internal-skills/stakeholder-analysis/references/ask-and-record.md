# Stakeholder-analysis: ask and record

Used from Process step 6 of the discover GUIDE. What to ask about issues and intent is in [discussion.md](discussion.md); this file holds how to ask and how to record.

## Asking

- One batch per return. The `ask` command writes the issue questions and the runner adds them before yours; the rules below are for your own. Besides them, ask each `미정` row of `미확정 사실`. Merge questions about the same fact into one whose title names every id it settles, never an `ISS-nn`.
- Start each question title with the stakeholders it came from, each by the role and ID of the participant table, then the id: `[제안: 요청 해석(에이전트)] OPEN-01 이용 조건`.
- Use the [question format](../../grilling/GUIDE.md#ask-questions-the-user-can-answer): settled facts as context, and under each option its effect and one example, the same concrete situation for every option. Every question has a recommended option with a one-line `rationale` grounded in the confirmed intent, the request or its source. Say so when the evidence is weak.
- No option leaves the outcome to the implementer. An option that adds a capability the request does not ask for carries `scope_effect: "extends"` and is never recommended.
- For the access question (`이용 조건`) recommend from the request wording and the project's existing access rules. Recommend a login only when `rationale` cites evidence of an existing login; the runner rejects it otherwise.
- Declare `excludes` on options of different questions that cannot hold together, and write the `- 추천 조합 시나리오:` line of the template.
- A question that matters only under one answer of another question is not asked now: record its OPEN row as `보류(후속): <question or option it waits on>` and ask it when the stage resumes.

## Recording

- Record every answer with its source, the `<execution-id>:<n>` question id: issues with `decide`, intent with `start`, OPEN rows as `확정`. A typed answer is recorded in the user's own words. Ask again only when an answer is ambiguous.
- On resume ask every `보류(후속)` row (`대기` while asked). When a recorded answer made it moot, an OPEN row becomes `해당 없음` with 근거 `불필요 — <question id>: <chosen option> 때문에 …`. The runner rejects completion while a row waits (`DEFERRED_QUESTION_PENDING`) and a waiting row settled without an answer (`DEFERRED_QUESTION_DROPPED`).
- Candidate rows (`CAND-nn`) of an earlier format keep their decisions.
