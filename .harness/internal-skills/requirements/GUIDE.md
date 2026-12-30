---
model_tier: high_performance
---
<!-- 내부 workflow 전용. 사용자 공개 스킬로 등록하지 않는다. -->

# requirements

실행 배정에 `document_draft_root`가 있으면 완성한 문서를 그 아래의 같은 상대 경로에 직접 쓴다. 실행기가 gate 통과 후 그 바이트를 정본에 반영한다. 결과에는 정본의 상대 경로를 적는다.

## Purpose

Second stage of a new feature, after `discover`. Turn what the user decided into complete requirements: split it into business activities, settle confusing terms, fill what is still open, then decide which bounded context owns each activity and set the document's `상태` to `fixed` automatically. The user's approval follows this stage.

`requirements.md` holds business requirements only. The grouping, the contexts and their relationships live in `CONTEXT-MAP.md`, terms in `CONTEXT.md`, review records in `requirements-review.md`. No event diagram is drawn: `흐름` of each activity says in words what happens. This stage does not model aggregates, entities, modules, persistence or communication mechanisms.

## Inputs

- The user request (`scope` of the execution input), read verbatim.
- `stakeholder-analysis.md`, and `requirements.md` when it exists, by the paths of `context.workspace.documents`. `사용자 결정` and `사용자 의도` of the first are the latest user decisions and outrank an older sentence of the second; never search `.io` for older answers or instructions. A decided `ISS-nn` is what older documents call an adopted `CAND`.
- The repository-root `CONTEXT.md` and `CONTEXT-MAP.md` (not under `docs/specs/`).
- The [requirements.md template](../requirements-fix/references/template.md), which owns the shape, and the [coverage checklist](../requirements-fix/references/coverage.md) with its writer-facing rules for `INV`, `EX` and `AC`.
- For the contexts, from step 13: the boundary rule in [ddd-design](../ddd-design/GUIDE.md), the model lifecycle in [model-continuity](../ddd-design/references/model-continuity.md), and `docs/architecture/domain-model.md` with the ADRs it links, when present.
- 기존 결정과의 충돌을 확인해야 할 때만 관련 `docs/contracts/` 계약을 읽는다.

입력의 `domain_context_pack`이 있으면 필요한 후보부터 확인하고, 상세는 `node .harness/scripts/harness-domain.mjs get <ID>...`로 한 번에 조회한다.

## Prohibited

- Inspecting source or test code, or inferring requirements from the current implementation.
- Asking again about an item settled by the request, a decided issue or a recorded answer; the runner refuses it.
- 사용자가 명시했거나 합의된 완료 조건을 충족하는 데 꼭 필요하지 않은 동작·정책·구성 요소를 더하지 않는다. 선택적 개선은 질문이나 요구사항에 넣지 않는다.
- 수치와 제한은 사용자 표현 그대로 적는다. 단위·인코딩·정규화·정밀도를 임의로 덧붙이지 않는다.
- 추적 가능성: 모든 BIZ·INV·EX·AC는 요청 원문, 첨부(`<path>:<line>`), 결정한 `ISS-nn`, 기록된 답변으로 추적되고 그 출처는 `## 7`·6.1에 둔다. 첨부의 설명·예시는 범위가 아니다. 판정 질문은 "사용자의 말을 글자 그대로 읽으면 이 동작이 나오는가"이다. 답이 아니고 새 행위자 동작, 새 화면·API·권한 또는 지원하지 않는 동작의 변경이면 확정하지 말고 [`### 6.7 사용자가 말하지 않은 추가 동작`](../requirements-fix/references/template.md)에 `제외` 추천으로 적어 함께 묻는다. 사용자가 포함이라 답한 뒤에만 확정한다. 확정 전에 `CONTEXT.md`·`CONTEXT-MAP.md`에서 그 동작이 미지원·제외라고 적힌 곳을 찾고, 충돌하면 충돌 문장을 같은 질문에 넣는다.
- 빈틈에 답하려고 요청하지 않은 기능을 더하지 않는다. 현재 동작을 유지하는 `scope_effect: "within"` 선택지를 추천으로 두고 그 기능은 `scope_effect: "extends"` 선택지로만 제시하거나, 6.1 비목표로 적고 묻지 않는다.
- Writing a context as `implemented` when nothing is built, or overwriting an existing context's recorded facts.

## Process

After step 12 run `node .harness/scripts/harness-check.mjs --section requirements-fix --execution-id <execution_id>`, after step 17 the same with `--section bounded-context`, and fix every `{code, why, fix}` before going on.

1. Return `blocked` when `context.workspace.preflight.valid` is false. Documents already written are input: continue from them, never start over.
2. A `판정: 생략` in `stakeholder-analysis.md` ends this stage at once: write nothing, put the skip and its evidence path in the result summary, and return `completed/OK`.
3. `context.user_revision`, `context.reopen` 또는 `context.revalidation_mark`가 있으면 지금의 근거와 대조해 영향받는 ID만 고치고 나머지 결정과 ID를 보존한다. 문서를 `draft`로 두고, 사용자 수정은 `## 7. 출처 기록`에 `사용자 수정 지시`로 기록한다. 문서에 이미 있는 사용자 결정이 가장 최신이다: 이번 실행의 답변이나 수정 지시 없이 바꾸거나 지우면 실행기가 `USER_DECISION_CHANGED`로 거절한다. 사용자 수정은 재개가 아니다: 다른 실행의 result·feedback·input 파일은 읽지 않는다.
   - For a `dependency_gap`, check it for every id it names. When the document already settles it and the later stage's own text contradicts it, change nothing, return `completed` / `OK` and name the conflicting document and wording in `summary`; do not return `SPEC_REVISION_REQUIRED` for it. The gap review must still judge every named rule as agreeing.
   - 영향받은 블록만 [섹션 단위 읽기](../domain-model/references/scoped-reading.md)로 읽는다.
4. Only on resume (answers or `context.previous_document_draft_root`), read the previous result and the actual answers. Carry the valid decisions of that exact prior draft into the current draft; never replace the current draft with the older canonical file. Continue at step 9 when answers exist. `node .harness/scripts/harness-requirements.mjs draft --execution-id <execution_id>` creates the draft (an existing one is kept; for a new feature with the header and the request) and prints its paths; do not create or copy draft files yourself.
5. Turn the decisions into business activities: `### BIZ-xx <업무명> (SD-xx)` sections in the template's layout, from `사용자 결정`, `사용자 의도`, `요청 기능`, the settled `미확정 사실` rows and the request's own words. A role's position is no source. When the document already has `BIZ` sections, change only what a decision adds or changes, without a note about the old rule: when an existing rule settles the same thing, edit that rule instead of adding one beside it.
   - Former layout (the BIZ sections list rules as `  - INV-01 …` without `##### INV-01 <이름>` headings): rewrite the whole document in the template's layout first, even when a decision touches one rule. Write one new `requirements.md` in a single pass from the whole old text; do not convert it line by line with a script. Shorten the wording, never the content: who, under which condition, "only when", negation, figure and result on failure all stay. Merge rules that say the same and failures with the same result; keep the id with the main content. A rewrite adds no entry: no new `INV`, `EX` or `AC` id for content that was already there. For every `INV`, `EX` and `AC` that is gone write `<execution directory>/rewrite-map.json`: `{"INV-31": ["INV-105"], "AC-12": ["INV-42"]}`, or `{"INV-90": {"removed": "<why it is no requirement>"}}` for one the user did not decide. Use the new ids in 6.5, 6.6 and section 7 of `requirements-review.md` too. `verify` then lists in `rewrite` what is lost and which figures of a rule are missing where it went: put a missing figure back unless the entry states it otherwise.
   - `wordy` of `verify` names entries with a line that is long or holds several sentences. Split or shorten each as `문장 예` of the template shows, with every condition kept.
   - `overlaps` of `verify` names entries that look alike. Merge a pair that settles the same thing; leave one that only shares words.
   - Every goal the user confirmed in `사용자 의도` stands in `## 목표` with its figure and in the rule that measures it (`시작·진행 각각 95%` is not `95%`).
   - Every `ISS-nn` ends in at least one entry: a rule, exception, completion condition or a non-goal in `6.1`. Its section 7 row cites the `ISS-nn`; completion refuses a missing one. Performance, reliability, security and cost decisions that several activities share go under `### 공통 규칙`.
   - An activity has an actor, a start condition and a completion that can be observed on its own. 다른 활동의 규칙·예외·정책에 묻힌 독립 완료도 드러낸다. 한 번의 완료에 포함되는 단계나 내부 처리는 그 활동 안에 둔다. When a decided part has no content to cut an activity from, return `blocked` / `DEPENDENCY_INCOMPLETE` with `result.owner_stage: stakeholder-analysis` and the part in `result.dependency_gap`.
   - `흐름` says in order who does what, what happens as a result, and what must follow, also when it follows in another activity.
   - Group the activities by business purpose. Extend an area `CONTEXT-MAP.md` already has; add a new group only for a different purpose, a different language or different actors. A small request usually has one. Write this plan set's rows of `## 서브도메인` in `CONTEXT-MAP.md` as the template shows (`상태` `draft`), with the reason in one sentence, and record the unasked `SD-xx` in section 7 as `요청 해석(에이전트 제안)`, so that the approval lists it. Do not ask about the grouping here; a boundary that matters is asked once, at step 14.
   - Settle only terms that can be misread: several words for one thing, one word for several things, or a word easily taken for its neighbour. Reuse the canonical term of `CONTEXT.md`, never a retired one, and add or update the entry there in its own format with the BIZ as provisional scope. A meaning that changes the outcome is asked in step 8. For a rename or a retirement follow the [language lifecycle](../domain-modeling/references/language-lifecycle.md). `requirements.md` has no term table.
6. Check every row of the coverage checklist. `stakeholder-analysis.md`의 `미확정 사실` 표에 `미정` 행이 있으면 질문 묶음에 넣고, 답을 받으면 그 행을 `확정`과 `<execution-id>:<n>`으로 고친다. `확정` 행은 영향받는 BIZ의 INV·EX·AC나 주체 하나가 OPEN ID를 인용해 반영한다. 출처는 `## 7`에 한 번 적는다.
7. Independent gap review, after the draft is otherwise complete and before any question is returned.
   - Write a provisional `6.5` first (template): a row you cannot settle yet is `미정`, which completion refuses. Then run `node .harness/scripts/harness-requirements.mjs verify --execution-id <execution_id>` once instead of separate `render`, `gap-rows` and `harness-check.mjs` calls (a `bounded-context` error is expected here). Its `gap_rows.out` is the `rows_path`. Start a reviewer only when `gap_rows.reviewer_needed` is true.
   - Start one fresh native `requirements_gap_reviewer` with the model and effort of `context.workspace.gap_reviewer_binding` (Codex: `spawn_agent` with `fork_turns: "none"` and the values the assignment lists; Claude Code: `Agent` with `subagent_type: requirements_gap_reviewer`, foreground). Without a binding run `node .harness/scripts/harness-stage-runtime.mjs binding --root <workspace_root> --skill requirements-gap-review`; if that fails return `blocked` / `MODEL_BINDING_UNAVAILABLE`.
   - The prompt holds paths only. First line `mode: review`, then `workspace_root`, the exact current `input_path`, the exact current `requirements_draft_path`, `requirements_review_path` when it exists, `analysis_path` (`stakeholder-analysis.md`), `previous_document_draft_root` and `answers_path` when supplied, `rows_path`, and on a re-review `changed_ids` when the rows file does not list them. Never paste the document into the prompt; the reviewer reads the draft in targeted chunks.
   - Run it once per execution attempt chain unless the runner refused or a new answer requires it. Never rerun it to look for more findings.
   - Its answer is `{"rows":[…],"gaps":[…],"missing_inputs":[…],"defaults":[{id, kind, covered_by}]}`. `defaults` classifies every `INV`/`EX` that only you decided: `scoring`, `retention`, `automatic`, `exclusion` are the user's (ask, with the present text as one option); `design` leaves the document; `duplicate` is merged into `covered_by` or a common rule; `failure`, `follows`, `display` stay your decision.
   - `lost` names what the user decided or confirmed and the draft weakens, contradicts or leaves out. Correct the draft to the decision; never ask about it.
   - Every gap gets one `GAP-nn` row in `6.6`. A `high` finding is asked in step 8, with `gap_ref: {"biz", "gap": <1-based position in gaps>}` on the question, and settled only by an id whose source record cites a question id of this chain (or `사용자 수정 지시`), or by `해당 없음` with a business reason; you cannot downgrade it. A `low` one becomes a `기본값`: the decision in one sentence in `근거`, no rule. Only when a test must check exactly that result write an `INV`/`EX` recorded in section 7 as `요청 해석(에이전트 제안)`. A gap an earlier decision answers is `확정` citing it. A gap with `scope: extends` adds no rule: record an `NG-xx` in 6.1 and answer its row `해당 없음` citing it, or ask one scope question.
8. Ask in one batch: every open `6.7` row (recommend `제외`), every BIZ row still `PARTIAL` or `UNRESOLVED`, every open `6.5` row, every open term, and every `high` finding of step 7 that no existing source settles. Everything `low` is a `기본값`, never a question. Include every open decision you can already see in the draft; a later review may add a question only when it follows from an answer. Apply the [asking criterion](../grilling/GUIDE.md#decide-whether-to-ask) and the [question format](../grilling/GUIDE.md#ask-questions-the-user-can-answer), in Korean. A `입력·출처` question asks who prepares or supplies the data, with no product name unless the user said it. A question needed only under one option names the condition in its title and offers `해당 없음`. Return `action_required` / `USER_DECISION_REQUIRED`; without a question go to step 10.
9. Classify each answer as `ACCEPTED`, `REJECTED`, `QUESTION_OR_CHALLENGE` or `ALTERNATIVE_PROPOSAL`. Answer a question or challenge first, then ask only what is still open. Record a settled answer where it belongs and add one `## 7` row for its ID with the `question_id`.
10. Write what remains: an `AC` for every normal scenario, `INV` and `EX`, and the common sections `6.1`–`6.6`, as the template's writing rules say.
    - Every answer or decided issue that sets behaviour is stated in exactly one `INV` or `EX`. A failure result that several BIZ share is one rule under `### 공통 규칙`, never one `EX` per cause.
    - An `EX` has its condition and an observable failure or refusal; "not offered" is no exception (`없음 — <business reason>`).
    - Section 7 gets one row per id only for an agent default, a user revision, a user answer or a decided `ISS-nn`, with a short pointer in `참조`.
11. Verify the answers, once per answer batch, when this chain has user answers: start the same `requirements_gap_reviewer` with first line `mode: verify` and the same paths as step 7. It returns `{"unsupported":[{id, quote, why}],"conflicts":[{ids, quotes, why}]}`. Text attributed to an answer that the answer does not say becomes a separate `기본값` sourced `요청 해석(에이전트 제안)` or is removed. Of two statements that cannot both hold, rewrite the agent-proposed one; when both are the user's, ask in a new batch and verify again. The runner requires the run recorded after the latest answer and every finding gone.
12. Reread the current `requirements.md` against the checklist's `작성기 검증 규칙` and `확정 조건`, except its bounded-context row. For an open row go back to step 8 for the failing rows.
    - 규칙·답변 변경 일괄 반영: 새 문장과 모순되거나 낡아진 서술을 문서 전체에서 찾아 같은 실행에서 고친다.
    - 범위 축소 일괄 반영: 제외·비목표·유예·삭제가 생기면 그 항목의 ID와 핵심 명사로 문서 전체를 검색해 기대는 ID를 모두 지우거나 유지 범위로 좁힌다. 참조만 남고 정의가 없는 ID를 두지 않는다. 결과 요약에 `removed_ids`/`narrowed_ids` 배열을 넣는다.
13. Decide the contexts from the completed requirements. For each group and its BIZ, first test whether an existing context already owns the language, rules and data. 재개했으면 마지막 확정 이후 바뀐 요구사항 전체를 관계와 한 번에 대조한다. Existing contexts come only from the documents; when none exist, record `기존 모델 문서 없음`. Never infer a context from a feature name, a single group, an aggregate or the size of the work.
14. For what no existing context can hold, compare the plausible combined and separate options with the ddd-design criteria: the vocabulary, the rules each BIZ owns, what one activity triggers in another, and the actors. Settle by evidence what the evidence settles. Ask, in one batch, only where the options that remain change responsibility or rules, or where a term keeps two material meanings; return `action_required` / `USER_DECISION_REQUIRED`. A boundary that needs a rule the document lacks sends that BIZ back to step 7, not to another stage.
15. Record the decision in `CONTEXT-MAP.md`, keeping existing contexts, ids and records.
    - `## 서브도메인`: group the BIZ of `포함 업무` by owning context (`community(BIZ-01, BIZ-02), moderation(BIZ-03)`). Every BIZ is in exactly one context; the runner reads the ownership there.
    - `## 2. 경계`: one row per context with `경계 이유` in one sentence, status `accepted-target` (never `implemented` for a new one) and source `docs/specs/<plan-set-id>/requirements.md`.
    - `## 3. 관계`: one row per evidenced relationship with upstream, downstream, each context's responsibility, the communication contract at business level, `전달 방식` (`동기 조회`, `비동기 이벤트`, `없음` or `미정`) and the `판단 소유자`: the context whose rules decide when the two could disagree. Write `미정` with the reason when the evidence does not say. An existing table that has no `판단 소유자` column gets the column added before the status column. Name isolated contexts rather than inventing connections.
    - `## 7. 출처 기록`: one `BC:<slug>` row for a user answer or an agent default. Compared options go into the question or `result.summary`, never into a document.
16. Give the provisional terms in `CONTEXT.md` their final context without changing settled meanings. Homonyms stay separate entries per context.
17. Check the whole `확정 조건`, the bounded-context row included, set `상태: fixed` in the header and `fixed` in this plan set's rows of `## 서브도메인`.
    - 공통 정의 JSON 제안은 `runtime/executions/<execution_id>/domain-sync-proposal.json`에 항상 직접 저장한다. 바꿀 공통 정의가 없으면 마지막 단계의 `--no-domain-change`가 빈 제안을 대신 저장한다. 미리 확인하려면 `HARNESS_STAGE_EXECUTION_ID=<execution_id> node .harness/scripts/harness-domain.mjs sync plan <plan-set-id> <제안 경로>`를 이 stage가 직접 실행하며, 호출자에게 부탁하지 않는다.
18. Run `node .harness/scripts/harness-requirements.mjs verify --execution-id <execution_id> --final` (add `--no-domain-change` when no common definition changes) and submit only when it prints `ready: true`. Return `completed/OK` with `requirements.md`, `requirements-review.md`, `CONTEXT-MAP.md` and, when changed, `CONTEXT.md`. `result.summary`는 사용자 승인 요약으로 쓴다(12줄 이하, 줄마다 BIZ나 Context 하나의 규칙·예외·완료 조건 수와 핵심, 경계마다 고른 이유 한 줄, 마지막 줄에 문서 경로). 이 stage는 승인 질문을 하지 않는다: orchestrator가 이 요약과 실행기의 `defaults_ko`("묻지 않고 정한 것")를 그대로 보여 준다.

## 예전 문서

- `requirements.md`에 `## 1`·`### 1.x`·`## 3. 용어`·`## 4`·`## 5` 절이나 BIZ의 `이벤트 흐름` 표가 있으면 손으로 지우지 않는다. 문서가 바뀐 실행이 끝날 때 실행기가 경계를 `CONTEXT-MAP.md`로 옮기고 이 절들을 지운다. 이벤트 표에만 있는 업무 규칙이나 뒤따르는 동작은 그 전에 해당 BIZ의 `흐름`·`INV`·`EX`에 적는다. 용어마다 `CONTEXT.md`에 항목이 있어야 한다.
- `### 요구사항 초안` 블록이 있으면 그 줄을 해당 BIZ로 옮기고 블록을 지운다.
- 이미 있는 `diagrams/events/`는 근거로 쓰지도, 고치지도 않는다.
- 업무는 `requirements.md`에만 쓰고 `requirements.json`은 읽거나 고치지 않는다. 규칙이 제목이 아니라 목록인 예전 문서만 그 모양을 유지하고, 컨텍스트·주체·예외·완료 조건은 `requirements.json`에서 고친 뒤 `node .harness/scripts/harness-requirements.mjs render --plan-set-id <id>`를 실행한다.
