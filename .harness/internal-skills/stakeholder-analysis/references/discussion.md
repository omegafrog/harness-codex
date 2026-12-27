# Stakeholder discussion

Read this before selecting participants. The facilitator relays everything; agents never message each other. Code, not the facilitator, validates replies, computes classes and writes the tables:

```
node .harness/scripts/harness-stakeholder-discussion.mjs participants --ledger <discussion.json> --input <proposals-and-decisions.json> [--root <workspace_root>]
node .harness/scripts/harness-stakeholder-discussion.mjs input --ledger <ledger> --round 2|3 --persona <SH-id>
node .harness/scripts/harness-stakeholder-discussion.mjs reply --ledger <ledger> --round 2|3 --persona <SH-id> --reply <file>
node .harness/scripts/harness-stakeholder-discussion.mjs report --ledger <ledger>
node .harness/scripts/harness-stakeholder-discussion.mjs reflection --persona <SH-id> --issues ISS-01,ISS-02 --reply <file>
```

`<ledger>` is `<session_directory>/runtime/stakeholders/<plan_set_id>/discussion.json`, where `<session_directory>` is what `node .harness/scripts/harness-session-output.mjs --root <workspace_root>` prints (not the folder holding your `input.json`; the gate reads no other place); one per plan set. A later revision appends new `ISS` numbers to it; `input --round 2` then returns only issues without a `decision`, so set each recorded user decision as the issue's `decision` first. Raw replies and reply files stay in the execution folder.

## Participants

1. Derive the real stakeholders, normally 3-5 people or roles with a distinct interest in the outcome, from the request, its adopted source and existing project documents (`CONTEXT.md`, product specs, registered cards). Reuse registered cards first. Never give two participants the same interest.
2. Each proposed card uses the existing card fields. Every goal, pain point and authority carries its evidence (a quote or `path:line`) in the notes; an unknown field is `UNKNOWN`, never invented.
3. When a needed role is not registered, ask before saving anything: one question per proposal (the card and evidence), record them as participant rows `PROP-nn` (구분 `stakeholder`, 선택 근거 with evidence, 승인 `대기`), put the ID in each question title (options `승인`/`제외`, each with `scope_effect: "within"`; never an `수정` option, which the runner rejects: say the user may instead type the changes, which become an `edit` decision), then return `action_required`/`USER_DECISION_REQUIRED`. Only request, requested features and participants are checked on that return.
4. On resume run `participants` with `{"proposals":[{"key","card","notes"}],"decisions":{"<key>":{"action":"approve|edit|remove","card"}}}`. It saves only approved or edited cards under `docs/domain/stakeholders/`. Replace each `PROP` row with the returned `SH` id and the approving answer id in `승인`. The runner commits these cards with the stage documents; do not return `commit_request`.
5. When the user removes every proposal and no card is registered, record that in `stakeholder-analysis.md` and write `- 토론 생략: 참여자 제안 전부 제외 (<question id>)` and continue with the lenses only (no ledger; round 2 is then the `CONF` conflict round). With anchored candidates and no such recorded answer the runner rejects a skipped discussion: having no registered card is a reason to propose participants, not to skip.

Approved `person` cards are the voters. Expert lenses are advisers: they raise issues and state facts or constraints and have no vote. `constraint-source` cards are constraints, not voters.

In the participant table a voter's 구분 is exactly `stakeholder`, its `승인` cell holds `기존 등록` or the approving answer source, and a reply that failed twice appears as a `불참` position row for that round's issues (the gate reads only those rows).

## What may be discussed

An issue `ISS-nn` exists only when all hold: it quotes an anchor in the request or adopted source; it is `high` by the [asking criterion](../../grilling/GUIDE.md#decide-whether-to-ask); and its `topic_kind` is one of `access` (who may do or see), `rule` (business rule, included items), `result` (result or state after completion), `failure` (failure and exception outcome), `retention` (retention, deletion, undo), `completion` (completion condition). Never discuss whether a requested feature is in scope, new features, priority, technology or structure, wording or layout, or anything settled by the request, a user answer, an approved document or a constraint source. Low decisions stay defaults. Each issue has 2-3 mutually exclusive, observable options with their proposers. Before voting, give an option that contradicts a constraint source, the request or a settled decision a `removed_reason`.

## Rounds

- Round 1: independent candidates, as in the GUIDE. Build the ledger from the anchored candidates: `{"participants":[{"persona_id","card"}],"issues":[{"issue_id","topic_kind","anchor","question","options":[{"option_id","statement","proposers":[],"reasons":[]}]}],"replies":[]}`.
- Round 2: every voter gets the `input` output only (same issue list, no other documents) and answers each issue once.
- Round 3, final: only for issues `report` shows unsettled. Add any amended option to the ledger with `"amends_round": 2` first; it must stay within the same issue. No further rounds.
- Continue the same agent for rounds 2 and 3 where the provider allows, else start a fresh one; the input carries its earlier positions.
- Give every reply to `reply`. On `retry`, return all listed problems once to the same agent; a second failure marks the participant `absent` for that round's issues only. Round 3 is required for every unsettled issue.
- Reflection check: give each voter only the draft requirement lines of its issues. Validate with `reflection`; fix `missing` or `distorted` recording. It never reopens a decision.

## Recording and asking

Paste the `report` tables (`### 쟁점`, `### 입장`) into `stakeholder-analysis.md`. Its `### 질문 계획` gives the classes and questions; never reclassify.

| 판정 | 질문 방식 |
|---|---|
| 전원 합의 | one bundled approval listing every item, each individually changeable |
| 조건부 합의 | ask with and without the condition |
| 일부 합의 | recommend the majority option, show dissent and reason, name absentees |
| 대립 | each side with its reasons; recommend only from request evidence |
| 단독 의견 | name who said it and that others had no position |
| 판단 불가 | ask as an OPEN fact; imply no majority |
| 제약 위반 | ask the user; no permitted option remains |
| 권한자 반대 | name the authority holder; recommend nothing from the majority |

Agreement among personas is not a user decision until the user approves it. The user's decision always wins; record it and its source in the `사용자 결정` and `결정 출처` cells, keeping the dissent. Question titles carry the `ISS` ids: one question per `개별 질문` issue, one for all `전원 합의` issues together; `결정 출처` cites that answer id. `requirements.md` cites `ISS-nn` or `CAND-nn` as source; positions stay in `stakeholder-analysis.md`.
