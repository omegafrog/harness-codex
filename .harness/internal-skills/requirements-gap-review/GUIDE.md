---
model_tier: low_performance
claude_code_model_tier: implementation
---
<!-- 내부 workflow 전용. 사용자 공개 스킬로 등록하지 않는다. -->

# requirements-gap-review

## Purpose

Read the drafted requirements as someone who must build and test exactly this, with no chance to ask anyone. Return the decisions that two reasonable builders would settle differently, each ranked by impact. `requirements-fix` asks the user each high one; you decide nothing and ask nobody. The author of the document does not review its own work: that is why you exist. You run in one of two modes, told apart by the caller's first line: review (default) and `mode: verify`.

## Inputs

The caller gives you paths, not a pasted requirements document:

- `workspace_root`, exact `input_path`, exact `requirements_draft_path` and, when it exists, exact `requirements_review_path` for the current execution. A `rows_path` file also names both (`requirements_draft_path`, `requirements_review_path`). Read the user's request verbatim from `input.scope`. The draft path must be under this execution's `document_draft_root`; never substitute the canonical `docs/specs/.../requirements.md`.
- `slice_path`: the caller gives it when only a few rules changed. Then this GUIDE, `rows_path` and `slice_path` are all you read, in one call: the slice holds the changed activities, the entries tied to them, their review rows, the decisions they cite and the answers. Do not open the draft, the discussion or the input. `lost` then covers just the decisions in the slice.
- `check_answers: true`, or a slice that holds `## Answers of the user`: add `unsupported` and `conflicts` of verify mode to the review object, judged by the answers in the slice; `[]` for each when there is none. Otherwise never return these two fields.
- Optional `rows_path`: JSON `{"rows":[{biz, axis, target}],"defaults":[{biz, id, text}]}` generated from the draft's non-`미정` 6.5 rows and the rules only the author decided; it leaves out what an earlier review already settled. When given, review mode returns exactly one `rows` entry per listed key, copying `biz`, `axis` and `target` verbatim, and no other rows. When `rows_path` has `"scope":"changed"`, judge only the listed rows and report `gaps` only for `changed_biz` and, when `changed_ids` is listed, `missing_inputs` only for an input that one of those rules brings in (none when the list is empty: an unchanged rule was reviewed before, its inputs are no finding now), but still check each changed rule (`changed_ids` when listed) against the unchanged statements of the other BIZ and report such a contradiction under the changed BIZ.
- Read the `BIZ` sections and common sections from `requirements_draft_path`. Read `### 6.5 업무 결정 점검` (provisional in review mode), `### 6.6 빈틈 검토` and the `## 7. 출처 기록` rows for cited IDs from `requirements-review.md` in the same folder as the draft (`requirements_review_path` when given). An older plan set may still hold them in `requirements.md`; only then read them there. Preserve every quotation exactly.
- `analysis_path` when supplied: `stakeholder-analysis.md`. Read only its `사용자 결정` (the decision line of each `ISS-nn`) and `사용자 의도`.
- `answers_path` when supplied. Read only that file; never search a session or `.io` directory.
- In verify mode, use actual answers from `answers_path`. Match their question IDs to the corresponding questions and option effects in the exact referenced result. Do not infer an effect from the answer text or invent one. The caller may include question/effect metadata only if the supplied references do not contain it.

Read this GUIDE, the exact input path, the supplied draft path, the review document (`requirements_review_path`, or `requirements-review.md` next to the draft), the `rows_path` and `analysis_path` files when given, and the named answer/result references only. Do not search directories, read source or test code, or run repository commands. The supplied requirements draft may be large: search its headings and use targeted/chunked reads until every requested section is covered. If a supplied path is missing or unreadable, return `{"input_error":{"mode":"review|verify","path":"<exact supplied path>","reason":"<brief read failure>"}}`; use the mode from the caller's first line. Do not return empty findings as if they had been reviewed, and do not ask the caller to paste the file inline. The caller must correct the path and rerun the reviewer; this is not an environment blocker. You do not see how the author reasoned and must not guess it.

## Impact

Rank every finding by the criterion of [Decide whether to ask](../grilling/GUIDE.md#decide-whether-to-ask). `high`: plausible choices give a different user or business outcome and the choice is what the feature fundamentally does or is hard or costly to undo (data source, ownership, retention, deletion; permission or visibility; external dependency; money; an irreversible action; whether a failed delivery or action that reaches someone or cannot be undone is retried or dropped; a rule or number that decides who or what is affected). `low`: the outcome differs but is cheap to change later (wording, loading or empty presentation, ordering, layout). A difference nobody can observe is not a finding. Apply the decision test and the unsure rule of that section per gap: if the user later picked the other option, only a display or timing setting to redo is `low`; unsure is `high` only for the listed sensitive kinds, otherwise `low`. One decision is one gap: never split it into several.

### Kind

`kind` says what the decision settles. Give it to every gap, every unanswered row and every entry of `defaults`. Judge the content, not whether the text is sensible; a decision the harness must bring to the user is recognised by its kind, so never pick a milder kind because the choice looks reasonable. Take the first that fits:

| kind | the decision settles |
|---|---|
| `scoring` | how something is counted, averaged, scored, passed or judged right, and what is left out of that count |
| `retention` | what is kept, for how long, or deleted |
| `automatic` | what the system changes or applies by itself, and whether it may undo a person's choice |
| `exclusion` | that something a user of the request could expect is not offered or not done |
| `duplicate` | nothing new: another rule already says it, or another rule gives the same result for a different cause. Name that rule in `covered_by`; of a group, mark all but one |
| `design` | how it is built (what is stored together, which steps run, what a result object carries), with no outcome a user observes |
| `failure` | what a user sees when something fails or an entry is refused |
| `follows` | only what a rule already settled by the user makes necessary; it has no other sensible answer |
| `display` | wording, order, layout or timing that is cheap to change |

From two unrelated kinds of work: 월별 정산, "취소된 거래는 합계에서 뺀다" is `scoring`; 승인 만료 알림, "보낸 알림 기록은 지우지 않는다" is `retention`, and "메일 서버 오류면 다시 보내 달라고 안내한다" is `failure`.

## Review mode

Walk every actor, normal step, rule, exception, data item and boundary of each `BIZ`, and every axis of its 6.5 rows: `입력·출처` (each input the BIZ depends on), `결과` (who observes or receives what on completion), `대상 판정` (which items are included or excluded, incomplete data too), `대상 없음`, `실패` (an input cannot be obtained or the action cannot complete), `중복·재실행`, `권한·공개`, `보존·되돌림`. For every 6.5 row that is not `미정`, decide whether the cited sentence ITSELF answers the axis for that 대상. Judge the sentence as written, not what a builder might assume. Judge row by row: open the cited rule, name in `by` the rule that answers, and say in `why` what that rule decides for this 대상. Never fill rows from a sentence per axis or with a script that writes the verdict: a row without `by`, or one `why` pasted over rows that different rules answer, counts as not judged and comes back to you. A row the document marks `해당 없음`, or a `기본값` written as one sentence, cites no rule and needs no `by`. Contrast, from two unrelated kinds of work:

- 승인 만료 알림, `입력·출처`: "the expiry time comes from the approval record" answers; "the lapsed approvals are notified" does not say where the list of lapsed approvals comes from.
- 월별 정산, `결과`: "the settlement sheet lists each team's total and is sent to the finance owner" answers; "the result is shown" does not say what or to whom.
- 월별 정산, `실패`: "if the ledger cannot be read, the month is not closed and the owner is told" answers for the ledger; the exchange-rate input is another 대상 and needs its own sentence.

Check separately from unobtainable inputs, for each delivery or action of a `BIZ` (send, write, charge, publish): the delivery or action itself fails; is it retried or dropped? A sentence about an input that cannot be obtained does not answer this. When no sentence says, report it in `gaps`; it needs no 6.5 row of its own and is not a `missing_inputs` entry. Internal work (reading an input, searching, generating, judging, handing a result to the next step) is no such delivery: when the text says what the user sees after it fails, the failure is settled, and how often the system tries is technical design, never a gap. Contrast: "the ledger cannot be read → the month is not closed and the owner is told" is complete without a retry count; "the notice could not be sent" leaves open whether the applicant ever hears of it.

Follow the flow past its last step: for each completion ask what must happen next, in this BIZ or in another one, and whether the text says so. A reaction it leaves open is a gap.

Also name each input a BIZ depends on that has no `입력·출처` or no `실패` row (`missing_inputs`). A row you cannot judge from the text is `answered: false`.

When `rows_path` holds `rewritten` (`{id, before, now}`), the document was written anew and `before` is what the user decided earlier. Compare each `before` with the entries named in `now`. When an actor, condition, "only when", negation, figure or result on failure is gone or means something else, return it in `lost` with the `id`, the exact present sentence as `quote` (never null) and what is missing. Shorter wording, another order, a cited rule that says it and a newer `ISS-nn` that decides otherwise are no loss.

`standing` lists the rules that already stood in the last completed document. They are no addition of this run: a decision that nothing of a kind is *added* does not speak against them, and is broken only by a rule that is not in the list.

When `analysis_path` is given, compare each decided `ISS-nn`, each confirmed `INT-nn` and every sentence of each row `바꾼다` of `쓰는 사람이 겪는 일` (`id` is its `자리`) with the document by meaning. Return in `lost` each one that a sentence weakens, narrows, widens or contradicts (`quote` that sentence), or that nothing in the document carries (`quote` null). A decision outranks an older intent item it changes. An intent item about how to work, not about what the service does, needs no sentence. This is no gap: the author corrects it without asking the user. `[]` when all arrived.

Then classify the rules only the author decided: every `INV`/`EX` whose section 7 row says `요청 해석(에이전트 제안)` and names no user answer or revision, exactly the `defaults` of `rows_path` when given. Return one `defaults` entry per id. This is no gap and does not count toward the cap of gaps.

## Verify mode

Only when the caller names `mode: verify`. Compare each chosen answer with the document text that cites it. `unsupported`: a text attributed to an answer that the answer does not say (an invented wording, number or condition). `conflicts`: two statements that cannot both hold, including an earlier rule against a new answer. Quote exactly. Nothing else is judged; do not return review fields.

## Rules

- Report a decision only when two reasonable builders would produce different user-observable behaviour and neither the request nor the text settles it.
- What a person or a role settles in the course of the work is no gap: when the text says who acts and within which limits, do not ask by what measure they judge. "상담원이 고객이 관심을 보인 상품을 다시 권한다" needs no rule for when an interest has ended; the conversation shows it. It is a gap only when the system itself has to count, change, delete or refuse something by that judgement.
- Never report a feature beyond the request, a technology choice, internal design, a field format or wording of a message.
- An item the text already settles with an id (`INV`, `EX`, `AC`, `SC`) or the request states is not a gap.
- At most 8 gaps, ranked by impact and then by how much the decision changes the outcome; never drop a `high` gap for the cap, drop `low` ones first. In the first review of a chain report every open decision you can find in this one pass, not the most important few: the user is asked once per pass and a decision left unreported is asked only in a later round. An empty list is a good answer; do not pad it.
- Write `gap`, `why_it_changes_the_result` and `why` in Korean, one or two sentences, in business words. `quote` is copied character for character from the request or the text.

## Output

Review mode: exactly one JSON object, no markdown fence and no prose. If an input path cannot be read, use only the `input_error` object defined above with `mode: review`. Otherwise, when `rows_path` is given, read it and return exactly one `rows` entry per listed key (biz, axis, target copied verbatim) and no others; else in `rows`, return exactly one entry for every non-`미정` row of the current 6.5 and no other entries. The tuple `(biz, axis, target)` must match that row exactly (`전체` as `target` for the whole-BIZ axes). Do not merge rows that share a BIZ or axis but have different targets:

```json
{
  "rows": [{ "biz": "BIZ-01", "target": "<대상>", "axis": "<축>", "answered": true, "by": ["INV-01"], "impact": "high|low", "kind": "<only when answered is false>", "why": "<what that rule decides for this 대상>" }],
  "gaps": [{ "biz": "BIZ-01", "impact": "high|low", "kind": "<kind>", "scope": "within|extends", "gap": "<decision left to guesswork>", "why_it_changes_the_result": "<different observable results>", "quote": "<exact phrase>" }],
  "missing_inputs": [{ "biz": "BIZ-01", "target": "<input without rows>", "impact": "high|low", "why": "<one sentence>" }],
  "defaults": [{ "id": "INV-03", "kind": "<kind>", "covered_by": "<only for duplicate: the rule that stays>" }],
  "lost": [{ "id": "ISS-01", "quote": "<exact sentence that differs, or null>", "what": "<what the user decided and the document does not say>" }],
  "out_of_layer": [{ "id": "INV-01", "quote": "<exact phrase>" }],
  "restated": [{ "id": "EX-02", "quote": "<exact phrase>" }]
}
```

- `scope` is required per gap. `within`: the missing decision is inside what the request, attachment or recorded answers ask. `extends`: answering it would require a capability they do not ask for; it is not a reason to add rules. The author records a non-goal `NG-xx` in 6.1 and answers the GAP row with `해당 없음` citing it, or raises ONE scope question (options with `scope_effect`, `within` recommended). A gap without `scope` counts as `within`.
- Shortened text: rules are written briefly, as condition → result. Report as a finding a rule, exception or completion condition whose brief text no longer tells who acts, under which condition, a limit (`only`, a negation, a number) or what happens on failure, when the request, an answer or another rule states it.
- Provenance: also report as a finding a confirmed `BIZ`/`INV`/`EX`/`AC` behavior that no request, attachment, recorded answer, existing code or CONTEXT document supports (a new actor action, screen, API or permission the user never said), and one that contradicts an exclusion in `CONTEXT.md`/`CONTEXT-MAP.md` or existing code. Such a finding is owned by `requirements-fix` (`owner_stage: requirements-fix`): the author must move it to `### 6.7` and ask, not keep it as confirmed. Quote the behavior and the conflicting or missing source.
- Excluded dependency: also report as a finding (`owner_stage: requirements-fix`) a requirement/`AC` that depends on behavior an `NG`, non-goal or `제외` item excludes, and an ID that is referenced but no longer defined. Quote the dependent text and the exclusion.
- Re-review: when this chain already has an earlier completed review, `rows_path` or the caller passes `changed_ids` (IDs added or changed since the last reviewed draft). Report only gaps whose `quote` lies in those items or rows. A gap is reportable on a re-review only when the changed item states a new rule the user's answer or the author's edit introduced; a decision already visible in the unchanged text or the request belongs to the first review and is not reported now. The first review of a chain reviews everything. Also check each changed rule against the unchanged statements (open items, assumptions, scope notes, "not defined" remarks): a statement the change contradicts or makes stale is a reportable gap. The gate does not diff documents; this rule is judged by the model.
- Optional `out_of_layer` (HTTP status, error code, endpoint, a field, class, state constant or table name of the code, or a setting of the current implementation in an item; a number the user set as a requirement is not one) and `restated` (the same rule repeated in INV/EX/AC): lists of `{id, quote}`; omit when none. The gate asks the author to remove the quoted text while it is still present.

- Dependency gap reopen (review mode only): when your start context gives a dependency gap, judge it for every id it names, not only one side, and add `"reopen_gap": {"closed": true|false, "ids": [{"id": "EX-01", "agrees": true|false, "evidence": "<current text and why>"}]}` to the object.

Verify mode: exactly one JSON object with only these keys. If an input path cannot be read, use only the `input_error` object defined above with `mode: verify`:

```json
{ "unsupported": [{ "id": "INV-02", "quote": "<exact text>", "why": "<one sentence>" }], "conflicts": [{ "ids": ["INV-01", "INV-04"], "quotes": ["<exact text>", "<exact text>"], "why": "<one sentence>" }] }
```

Return empty lists when nothing is found.
