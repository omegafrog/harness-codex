---
model_tier: low_performance
---
<!-- 내부 workflow 전용. 사용자 공개 스킬로 등록하지 않는다. -->

# discover

실행 배정에 `document_draft_root`가 있으면 완성한 문서를 그 아래의 같은 상대 경로에 직접 쓴다. 실행기가 gate 통과 후 그 바이트를 정본에 반영한다. 결과에는 정본의 상대 경로를 적는다.

## Purpose

First stage of the requirements flow (ADR-016 D3). It does the work of the former stages stakeholder-analysis, subdomain-candidates, ubiquitous-language, event-storming and subdomain-classification, one section each, and leaves `stakeholder-analysis.md`, the draft `requirements.md`, `CONTEXT.md` terms and the event diagrams ready for `requirements`.

## How this stage runs

Run the sections below in order in one execution: `stakeholder-analysis`, `subdomain-candidates`, `ubiquitous-language`, `event-storming`, `subdomain-classification`. Each section names the old stage whose work it does; read "the next stage" in a section as the next section. Documents already written (also by an earlier execution of this stage) are input: continue from them, never start over.

After each section, run `node .harness/scripts/harness-check.mjs --section <section-id> --execution-id <execution_id>` using the execution ID in your assignment, so the current draft is checked and fix every `{code, why, fix}` it prints before going on. The finish runs every section's checks again.

Any section may return `action_required` / `USER_DECISION_REQUIRED` with its questions. Stop there. After the user replies, this same stage runs again with the answers as input. Never ask again about a target that already has a recorded answer; the runner refuses it.

## Section 1: stakeholder-analysis

### Purpose

First stage of a new feature: extract candidate requirements for the user's request from independent persona agents, and let the user adopt them one by one. Only adopted candidates enter the requirements. A candidate is a decision the request leaves open, never a restatement of the request. This stage is the facilitator: it selects personas, runs them, checks their output, finds conflicts, asks the user and records the result. The persona record stays in `stakeholder-analysis.md`; the requirements the user settled go into the living spec `requirements.md`, which this stage creates. It does not write the Product Spec; the stages from `subdomain-candidates` to `requirements-fix` continue the requirements.

### Inputs

- The user request (`scope` of the execution input), read verbatim. It is the only subject of discussion. The requester is a stakeholder (`REQUESTER`): every feature the request names is the requester's settled requirement.
- Any attached text reference explicitly named in the request (for example `첨부 파일: /path/to/requirements.md`). Read it before defining the requested-feature rows. It supplies the concrete capability anchors when the request gives only a broad goal.
- Default expert lenses: [domain expert](../stakeholder-analysis/references/lenses/domain.md), [security expert](../stakeholder-analysis/references/lenses/security.md).
- Registered stakeholder cards: `node .harness/scripts/harness-stakeholder.mjs list --json` in the active workspace. Cards are project-owned; create or edit one only from a proposal the user approved, never remove one. A card under `problems` is malformed and is not run.
- The repository-root `<workspace_root>/CONTEXT.md` (not under `docs/specs/`), and an approved `docs/specs/*/product-spec.md` only for the skip decision.
- [Ask-and-record rules](../stakeholder-analysis/references/ask-and-record.md) (steps 9 and 10, read when you reach them), [Output template](../stakeholder-analysis/references/output-template.md), the [requirements.md template](../requirements-fix/references/template.md) and the [persona contract](../stakeholder-persona/GUIDE.md).

### Prohibited

- Inspecting source or test code, or choosing frameworks, persistence or module structure.
- Running a persona for a role the user has not approved as a card, giving two participants the same interest, letting a lens vote, or computing an agreement class yourself ([discussion rules](../stakeholder-analysis/references/discussion.md)).
- Treating a persona statement, or agreement among personas, as a user decision.
- Asking whether a feature the request names is in scope, or offering to reject, hold or defer it. Its content may be asked; its inclusion is settled.
- Treating a broad goal or project label (`RAG 개선`, `검색 고도화`, `서비스 구축`) as the complete feature breakdown when the request cites a source document with concrete capabilities.
- Excluding an anchored candidate for any reason other than its anchor (see step 6).
- Writing requirements the user has not adopted into the Product Spec or `CONTEXT.md`.

### Process

1. Use the active workspace as cwd. Return `blocked` when `context.workspace.preflight.valid` is false; take document paths from `context.workspace.documents`. Use those exact paths to check, read or write either file. Scope discovery under `docs/specs/` to `product-spec.md` candidates for the skip decision.
2. On resume, read the previous result, the existing `stakeholder-analysis.md`, `requirements.md` and the actual answers. Answers to participant proposals continue at participant selection (step 5); otherwise continue at step 10 when answers exist, otherwise at the first step whose output is not recorded. Never rerun personas whose output is already recorded unless the user revision changes the requested-feature inventory or explicitly asks to re-evaluate candidates against the request/source; then rerun each selected persona once with the current inventory and replace only candidate proposals, preserving decisions that still apply. A `--feedback`, recovery or takeover run (the input has `context.previous_result_ref` or an `input_refs` entry of `kind: previous_execution_result`) whose `stakeholder-analysis.md` holds a candidate table normally spawns no persona: reuse those rows and prior result refs. Spawn only a selected persona with no recorded candidates, one whose candidate output is stale under the exception above, or round 2 for a `CONF` the new input opens.
3. Skip decision. Skip only when all hold: the request changes behavior inside one use case of an existing approved Product Spec, adds no actor or authority, and conflicts with no existing business rule. When in doubt, run. For a skip, write only `stakeholder-analysis.md` with `판정: 생략`, the reason and the evidence paths, create no `requirements.md`, then return `completed/OK`. The later requirements stages then record the skip without writing and the tactical design stages run as before.
4. Extract requested features before persona selection or execution. If the request says to improve/build something based on an attached reference, read the referenced text and split it into distinct, observable capabilities or user outcomes; do not use the umbrella goal as the only feature. Keep the original request verbatim in section 1 and treat the broad phrase as goal/context. Record each adopted capability as a `REQUESTER` / `확정` row with its exact source phrase and `<absolute path>:<1-based line>`. Do not turn examples, alternatives or explanations into scope unless the request adopts them. If the source contains unresolved alternatives, ask a feature content question rather than choosing one. If an explicitly named attachment is inaccessible, ask the user for an accessible copy and do not invent the breakdown. Without attached material, list the concrete features named in the request as before.
5. Select participants by the [discussion rules](../stakeholder-analysis/references/discussion.md) (read them in full here; not included in the assignment prompt): both default lenses always. The requester is always a participant (`REQUESTER`, 구분 `요청자`, 실행 `요청 원문`) and is never run as a persona. Voting stakeholders are the roles with a distinct interest in the outcome (normally 3-5): registered `person` cards first, then proposed cards that the user approves before they are saved or run (`action_required`/`USER_DECISION_REQUIRED`). Record each selection reason with its evidence. A `constraint-source` card is not run; pass its constraints to every persona as context and list it as a participant. Record any unselected or malformed card with the reason.
6. Round 1. Use `context.workspace.persona_binding` (model, reasoning effort) of the input. If it is absent, use the result of `node .harness/scripts/harness-stage-runtime.mjs binding --root <workspace_root> --skill stakeholder-persona`; on failure return `blocked` / `MODEL_BINDING_UNAVAILABLE`. Start one fresh native `stakeholder_persona` subagent per persona in parallel (Codex: `spawn_agent` with `fork_turns: "none"` and the `model` and `reasoning_effort` listed for it in the assignment, or with no assignment those of `.harness/harness.yaml` `agents.codex.<tier>_model` and `_reasoning_effort` (`<tier>`: the persona GUIDE's tier); Claude Code: `Agent` with `subagent_type: stakeholder_persona`). Send each only its card text, constraint-source context, original request verbatim, and the settled requested-feature inventory. For every attached-source feature include its exact quoted phrase, absolute path and line, plus only the surrounding excerpt needed to understand the capability. Tell personas that the listed features are already in scope: do not ask which feature to prioritize or whether to include it; find only unresolved decisions that materially change how a listed feature works. Personas must not see each other's output. Wait for all of them.
7. Check every candidate:
   - A candidate anchor must exactly quote either the request or a phrase in the attached-source feature inventory. For an attached-source anchor, keep its absolute path and 1-based line in the candidate rationale/evidence. If it quotes neither, move it to `요청 범위 밖 관찰` with the anchor (reference only, never asked or adopted). This is the only reason a candidate leaves the candidate table: a decision about how a requested feature works stays a candidate; a candidate that merely repeats the feature itself is omitted because that scope is already settled. The runner rejects an observation anchored in the request or an adopted source feature.
   - An unknown a persona reports (target users, login, who may see or change, data, screen behavior, external integration) is an `OPEN-nn` row of the `미확정 사실` table when it changes permission, data, screen behavior or external integration, never an out-of-scope observation. An unknown that changes no behavior stays an observation. An OPEN row is not a feature: never use it to add scope. Keep one `이용 조건` row (who may use or see the feature): it matters only for a feature people use directly, so mark it `해당 없음` with a reason when nobody operates it directly (a scheduled job, an automatic notice, a batch). Ask it as who may use or see the feature, never as a login choice. Settle a row from the request (`확정`, 근거 `요청 원문 "<exact substring>"`), a recorded answer or an existing document before asking it; the rest are `미정`.
   - Drop a candidate that only restates the request's explicit scope, meaning it adds no decision beyond the request's words. It gets no `CAND` and no question; step 10 records that scope.
   - Merge candidates that state the same requirement; keep every proposer.
   - Assign `CAND-01…` in proposal order and keep the persona's rationale. Keep the persona's statement only when it is a complete rule or an open choice with concrete `options` (see the persona contract). A candidate whose statement only defers (ends in 정한다, 결정한다, 명확히 한다, 확인한다, 구체화한다 or the like) is a deferring candidate: rewrite it yourself into 2-3 concrete, mutually exclusive options from the request's wording (one observable outcome each, none that leaves the outcome to the implementer), keep its proposers, and record the persona wording as `원문: …` in the 근거 or 비고 cell when the table has room. A deferring candidate is never asked as adopt/reject/hold.
   - An observation about personal data, location or who can see data is an OPEN row even when the persona did not phrase it as unknown.
8. Discussion. With voting stakeholders, turn the anchored `high` candidates into issues and run rounds 2 and 3 and the reflection check by the [discussion rules](../stakeholder-analysis/references/discussion.md); contradicting candidates become options of one issue. Only without any voting stakeholder, when two anchored candidates on the same anchor contradict each other: give each involved persona the opposing candidate with a `CONF-nn` ID and ask for `keep`, `concede` or `revise` (a fresh subagent gets its card, the request and its own round-1 candidates). Agents never message each other; no free group discussion.
9. Write `stakeholder-analysis.md` and the `requirements.md` draft, with the issue and position tables when there was a discussion, then ask all open decisions in one batch (Korean, recommended option plus rationale per question) and return `action_required`/`USER_DECISION_REQUIRED`; return `completed`/`OK` when no question exists. Read [ask-and-record.md](../stakeholder-analysis/references/ask-and-record.md) in full when you reach this step; it is not included in the assignment prompt and holds the complete rules of steps 9 and 10.
10. Record the answers and write the `requirements.md` draft from adopted candidates and answers only. Ask every `보류(후속)` row on resume (the runner rejects `DEFERRED_QUESTION_PENDING` and `DEFERRED_QUESTION_DROPPED`), then return `completed`/`OK` with both artifacts. Read [ask-and-record.md](../stakeholder-analysis/references/ask-and-record.md) in full when you reach this step; it is not included in the assignment prompt and holds the complete rules of steps 9 and 10.

### Section check

Run `node .harness/scripts/harness-check.mjs --section stakeholder-analysis` and resolve every error. What the old stage required at completion still holds for this section's documents:
- `stakeholder-analysis.md` exists at the resolved path, lists every participant and selection reason, and every anchored candidate has a user decision with its source. It holds no requirement draft.
- The requested-feature table lists every concrete capability the request asks for, including capabilities extracted from any cited attached source, as `REQUESTER` / `확정`; its exact quote and source path are recorded. A broad goal alone does not satisfy a multi-capability reference. The participant table lists `REQUESTER`. The runner checks these citations, the `미확정 사실` table (an `이용 조건` row, sources, no `미정` row at completion, no access unknown filed as an observation) and that no observation anchored in the request was moved out of scope.
- `requirements.md` exists with `상태: draft`, and its `요구사항 초안` has one purpose line per extracted feature and cites only adopted candidates (`CAND-xx`), content answers, confirmed actors, the request text or attached source line, with a draft scenario for every requested feature.
- Rejected and held candidates stay in the candidate table and are not reintroduced by later stages without a new user decision.
- The runner commits `docs/specs/<plan-set-id>/` when this stage completes. `subdomain-candidates` continues from both documents.

## Section 2: subdomain-candidates

### Purpose

Second step of the requirements flow, after `stakeholder-analysis` and before `ubiquitous-language`. Group the business of the request into subdomain candidates (`SD-xx`) and cut it into business activities (`BIZ-xx`), then write the candidates into the `## 서브도메인` table of `CONTEXT-MAP.md` and the activities into `requirements.md`. A candidate is a hypothesis about how the work splits; `subdomain-classification` later checks it against the event flows and has the user confirm it. The rows stay `draft` until then, and nothing is decided about bounded contexts, modules or technology. No persona runs and the user is not asked, except for the case under Questions.

### Inputs

- The user request (`scope` of the execution input), read verbatim.
- Earlier stages' results: the `context.upstream` refs of the input. What the user decided there is in their documents, which hold the latest decision; never search `.io` for older answers or instructions.
- `docs/specs/<plan-set-id>/requirements.md` with its `### 요구사항 초안`, and `stakeholder-analysis.md` with its candidate table and decisions.
- Existing areas, only when present, at the repository root (not under `docs/specs/`): `CONTEXT-MAP.md`, `docs/architecture/domain-model.md` and `CONTEXT.md`.
- The [requirements.md template](../requirements-fix/references/template.md), which owns the shape of the subdomain table and the `BIZ` sections.

### Prohibited

- Inspecting source or test code, naming bounded contexts, modules, packages, persistence or frameworks.
- Writing to `CONTEXT.md` or `docs/architecture/`, or changing anything in `CONTEXT-MAP.md` except this plan set's rows of `## 서브도메인`. Existing areas are only referred to by name.
- Adding a requirement, rule or scenario that no adopted candidate, request phrase or draft line supports. Moving an item keeps its wording and its source.
- Reintroducing a rejected or held candidate, or a `요청 범위 밖 관찰`.
- Asking whether a feature of the requested-feature table (`REQUESTER`) is in scope, or leaving it without a `BIZ`. The requester already settled it.

### Process

1. Work in the active workspace. Return `blocked` when `context.workspace.preflight.valid` is false; take document paths from `context.workspace.documents`.
2. Read `stakeholder-analysis.md`. When it says `판정: 생략`, write nothing, record the skip and its evidence path in the result summary and return `completed/OK`.
3. 재개할 때 이전 결과와 `requirements.md`, 실제 답변, 수정 지시를 읽는다. 표가 있어도 누락 지적과 수정 지시를 현행 근거와 대조한다. 영향을 받는 행만 보완하고 유효한 결정과 ID를 보존한다. 이미 확정된 문서를 보완하는 실행이면 문서 상태를 `draft`로 바꾸고 수정 근거를 남긴다.
4. 행위자·시작 조건·독립적으로 관찰할 수 있는 완료 결과가 있는 활동을 각각 `BIZ`로 적는다. 요청 원문, 채택 후보, 사용자 답변, 시나리오뿐 아니라 다른 활동의 규칙·예외·정책·상태 전이에 묻힌 동작도 확인한다. 예를 들어 로그인 뒤 사용자가 별도로 세션을 조회하거나 종료할 수 있다면 근거가 있는 두 활동을 각각 드러낸다. 한 번의 완료에 포함되는 단계나 내부 처리는 그 활동 안에 둔다. 명시적으로 수정한 항목을 제외한 기존 요청과 채택 범위를 보존하고 각 활동에 근거를 붙인다. 확인된 요청 기능에 활동을 만들 콘텐츠가 없으면 `blocked` / `DEPENDENCY_INCOMPLETE`를 반환하고 `result.owner_stage: stakeholder-analysis`와 빠진 기능을 `result.dependency_gap`에 적는다.
5. Place every adopted `CAND` in exactly one `BIZ` by its kind: `goal` in `목적`, `actor` in `주체`, `rule` in `핵심 규칙`, `exception` in `예외`, `completion` in `완료 조건`. A candidate that no single activity owns goes to the document's `6.1 범위·비목표` or `6.2` with the source `CAND-xx 채택`.
6. Group the `BIZ` into subdomain candidates. Map to existing areas first: when `CONTEXT-MAP.md` or `docs/architecture/domain-model.md` already holds the activity's business, extend that area and start `근거` with `기존 영역 확장: <이름>`. Propose a `새 후보` only when no existing area can hold the work, and name which difference makes it separate. Split only by a different business purpose, a different language (the same word meaning different things) or a different set of actors. Never make one subdomain per candidate; a small request usually has one subdomain.
7. Write the subdomains into `CONTEXT-MAP.md`: in `## 서브도메인` one row per SD with `요구사항` naming `docs/specs/<plan-set-id>/requirements.md`, `업무 범위`, the BIZ ids in `포함 업무`, `분류` `미정`, one sentence in `근거` on why it is separate or extends an area, and `상태` `draft`. Create the section (before `## 3. 관계`) or the file when it is missing; keep the rows of other requirements documents. Then write `requirements.md`: a `### BIZ-xx <업무명> (SD-xx)` section per activity in the template's layout: `목적`, `주체`, `흐름` and `예외` moved from the draft, and the line `없음 — 후속 stage가 채운다` in the sections that later stages own. Delete the `### 요구사항 초안` block after every line of it has moved.
8. 모든 `BIZ`가 SD 하나에 속하는지, 모든 SD에 BIZ가 있는지 확인한다. 모든 요청 기능과 채택 `CAND`를 활동이나 그 활동의 규칙·예외·조건에서 출처로 역추적한다. 다른 활동에 숨은 독립 완료를 확인하고, 기존 자료에서 확인한 실제 공백만 수정한다. `requirements.md`를 첨부해 `completed/OK`를 반환한다.

### Questions

Ask only when two plausible groupings of the same request change which work is in scope, not merely how it is arranged. A feature the request names is never such a choice: its inclusion is settled by the requester. Write the questions in Korean in one batch, show what each option includes and excludes, give each a recommended option with a rationale from the request, add the [question format](../grilling/GUIDE.md#ask-questions-the-user-can-answer) (settled scope as context; per option its effect and one concrete work item landing under it as an example), and return `action_required` / `USER_DECISION_REQUIRED`. Record the answer with the source `사용자 결정`. A grouping preference alone is never a question.

### Section check

Run `node .harness/scripts/harness-check.mjs --section subdomain-candidates` and resolve every error. What the old stage required at completion still holds for this section's documents:
- `CONTEXT-MAP.md` has a row for every SD of this plan set, and `requirements.md` has a `BIZ` section for every activity and no draft block or subdomain table.
- Every item keeps its original source; rejected, held and out-of-scope items are absent.
- The runner commits `docs/specs/<plan-set-id>/` when this stage completes. `ubiquitous-language` reads the `BIZ` sections. List `CONTEXT-MAP.md` in the artifacts so that it is committed too.

## Section 3: ubiquitous-language

### Purpose

Step of the requirements flow after `subdomain-candidates` and before `event-storming`. Settle confusing business terms from the request and candidate activities before event diagrams are written. Record them in the project glossary `CONTEXT.md`, the only place for terms; `requirements.md` has no term table. Candidate subdomains are not bounded contexts: scope new terms to their BIZ or existing proven context, and mark the scope provisional until `bounded-context` assigns it. No persona runs. Ask only when a meaning changes the outcome.

### Inputs

- The user request (`scope` of the execution input), read verbatim.
- Earlier stages' results: the `context.upstream` refs of the input. What the user decided there is in their documents, which hold the latest decision; never search `.io` for older answers or instructions.
- `docs/specs/<plan-set-id>/requirements.md`. Its draft `BIZ` text is the source; event flows, classifications and new bounded contexts do not exist yet.
- `stakeholder-analysis.md` for adopted candidates.
- The existing repository-root `<workspace_root>/CONTEXT.md` and `<workspace_root>/CONTEXT-MAP.md` (not under `docs/specs/`) for canonical and retired terms and any already established context names.
- [Language lifecycle](../domain-modeling/references/language-lifecycle.md) and the [requirements.md template](../requirements-fix/references/template.md).

### Prohibited

- Inspecting source or test code, or taking identifiers from the current implementation as business terms.
- Adding a requirement, rule or scenario while rewording. Wording changes keep the meaning and the source of every item.
- Asking about a word whose meaning does not change what gets built, or one that an adopted candidate or earlier answer already settles.
- Defining a retired term as a current term or alias, or replacing a current canonical term on suspicion alone.

### Process

1. Work in the active workspace. Return `blocked` when `context.workspace.preflight.valid` is false; take document paths from `context.workspace.documents`.
2. On `판정: 생략` in `stakeholder-analysis.md`, return `completed/OK` without writing, naming the skip and its evidence path in the summary.
3. 재개할 때 이전 결과, `requirements.md`, `CONTEXT.md`와 실제 답변을 읽는다. 앞 단계 변경을 검토하는 실행이면 추가·수정된 BIZ의 용어만 4단계부터 검토하고 나머지 용어와 유효한 답변을 보존한다. 대기한 질문을 이어가는 실행에서 답변을 받았으면 6단계로 간다.
4. Collect the words the document uses for business concepts, actors, states, rules and events. Group the variants. Keep only the words that are used in more than one form for the same thing, or that one word uses for different things, or that are easily confused with a neighboring term. Plain words that nobody can misread get no row.
5. Compare with `CONTEXT.md` using the [language lifecycle](../domain-modeling/references/language-lifecycle.md), per existing context or provisional BIZ scope. Reuse the current canonical term of that scope when the meaning matches; never use a retired term. A different meaning for an existing term is a definition update or a rename, and it is a question when the choice changes the outcome. Draft the table as `용어 | 뜻 | 쓰지 않을 말`. Apply the [asking criterion](../grilling/GUIDE.md#decide-whether-to-ask): a term whose competing meanings give a `high` difference is a question; a `low` one (a label, a wording) is settled by you with the row's `뜻` ending in `(요청 해석(에이전트 제안))`, and a term with no observable difference is settled silently. Ask the `high` terms in one batch in Korean with concrete options and what each changes, a recommended option (the smallest that serves the request's purpose) and its reason, and return `action_required` / `USER_DECISION_REQUIRED`. With no such term go to step 6.
6. With the answers, settle the table. A meaning decided by an answer ends with `(사용자 결정)`. The table is a working draft: it goes into `CONTEXT.md` in step 8, never into `requirements.md`.
7. Update only draft expressions whose ambiguity or conflict with a settled term changes their meaning; preserve request quotations and sources. Do not rewrite every sentence for stylistic uniformity. Later stages use the terms when writing new content.
8. Update `CONTEXT.md` in the consumer's own table format. For each term of the draft table: add the entry with its established context or provisional BIZ scope, update the definition, or record the replacement in the retired-term table, with `docs/specs/<plan-set-id>/requirements.md` as the source. Put `쓰지 않을 말` into the forbidden terms of the entry. A term whose scope is one BIZ is still an entry here, with that scope. Leave UI copy and code identifiers out. Keep the existing table, order and lifecycle records.
9. Check before returning: no materially ambiguous or conflicting use remains in the existing draft; each affected term is classified as kept, definition updated, replaced or unresolved, and the `CONTEXT.md` diff matches that classification; no term is unresolved. Return `completed/OK` with `requirements.md` and `CONTEXT.md`.

### Scope before bounded contexts

Reuse established context ownership where evidence exists. Otherwise mark each new scoped entry with its BIZ or candidate SD and `범위 미확정`; these provisional groups are not context decisions. Distinct meanings may have separate entries with their BIZ scopes. Do not assert that candidate SDs are bounded contexts. `bounded-context` later maps these scopes to the selected contexts, reconciles the glossary and asks when a material meaning conflict cannot be resolved from existing evidence.

### Section check

Run `node .harness/scripts/harness-check.mjs --section ubiquitous-language` and resolve every error. What the old stage required at completion still holds for this section's documents:
- `CONTEXT.md` has an entry for every confusable term with its meaning and forbidden words, and user-decided meanings end with `(사용자 결정)`.
- `requirements.md` has no materially ambiguous or conflicting use, and no item gained or lost meaning or source.
- `CONTEXT.md` carries the settled terms and any replacement records.
- The runner commits `docs/specs/<plan-set-id>/` and `CONTEXT.md` when this stage completes. `event-storming` uses the terms, and `bounded-context` reconciles their final scope.

## Section 4: event-storming

### Purpose

Step of the requirements flow after `ubiquitous-language` and before `subdomain-classification`. Map the flow of each business activity (`BIZ-xx`) into actors, commands, domain events, policies, external systems and hotspots, at business level only, and record it as PlantUML diagrams under `diagrams/events/`, which are its only record. `requirements.md` gets the rules and exceptions the answers settle, never an event table. This stage is the facilitator: it runs the domain lens as a fresh persona, validates what it returns, asks the user about the hotspots and records the answers. The domain model that the tactical design flow builds later starts from this result; this stage does not model aggregates, bounded contexts, modules or persistence.

### Inputs

- The user request (`scope` of the execution input), read verbatim.
- Earlier stages' results: the `context.upstream` refs of the input. What the user decided there is in their documents, which hold the latest decision; never search `.io` for older answers or instructions.
- On a resume, read the current input's `context.previous_result_ref` and saved answer refs; read the prior execution's input only when it matters and `input_refs` lists it.
- `docs/specs/<plan-set-id>/requirements.md` (`BIZ` sections), this plan set's `## 서브도메인` rows of `CONTEXT-MAP.md`, and `stakeholder-analysis.md` (adopted `CAND`s), and `CONTEXT.md` for settled vocabulary.
- The repository-root `<workspace_root>/CONTEXT.md` (not under `docs/specs/`) for settled vocabulary.
- The [domain lens card](../stakeholder-analysis/references/lenses/domain.md) and the events mode of the [persona contract](../stakeholder-persona/GUIDE.md).
- The [event diagram reference](../event-storming/references/diagrams.md) and the [requirements.md template](../requirements-fix/references/template.md).

### Prohibited

- Inspecting source or test code, or choosing frameworks, persistence or module structure.
- Modeling aggregates, entities or bounded contexts, or recording technical events such as clicks, saves or API calls.
- Recording events for a `BIZ` that is not in `requirements.md`, or adding a feature, policy or step that no scenario line, adopted candidate or request phrase supports.
- Rerunning the persona after the user answered or on a feedback/recovery run that finds the event diagrams recorded, or treating a persona statement as a user decision.

### Process

1. Work in the active workspace. Return `blocked` when `context.workspace.preflight.valid` is false; take document paths from `context.workspace.documents`.
2. When `stakeholder-analysis.md` has `판정: 생략`, write nothing, record the skip with its evidence path in the result summary and return `completed/OK`.
3. 재개할 때 현재 입력의 `context.previous_result_ref`, 답변 refs, `requirements.md`, `stakeholder-analysis.md`를 읽는다. 이전 입력은 맥락에 필요하고 현재 입력 `input_refs`가 가리킬 때만 연다. 앞 단계 변경을 검토하는 실행이면 바뀐 업무와 연결된 이벤트·정책·hotspot부터 점검하고 해당 다이어그램만 갱신한다. 유효한 ID와 답변, 이미 기록된 persona 결과는 보존한다. `--feedback`·복구·인계로 재개한 실행(입력에 `context.previous_result_ref`나 `kind: previous_execution_result`인 `input_refs`가 있음)은 `diagrams/events/`의 그림에 BIZ마다 흐름이나 `이벤트 없음 — 이유`가 있으면 그 그림과 `## 5`에 남은 열린 질문이 persona 결과다. 예전 `requirements.md`에 `이벤트 흐름` 표가 있으면 그 표도 같은 결과다. 이때 4·5단계를 건너뛰고 기록된 그림과 이전 결과의 refs를 재사용하며 persona를 시작하지 않는다. 흐름이 없는 BIZ가 남았을 때만 그 BIZ의 skeleton만 보내 4단계를 실행한다. 질문에 답변을 받았으면 7단계로, 다이어그램만 남았으면 8단계로, 그 외에는 아직 기록되지 않은 단계로 간다.
4. Use `context.workspace.persona_binding` (model, reasoning effort) of the input. If it is absent, use the result of `node .harness/scripts/harness-stage-runtime.mjs binding --root <workspace_root> --skill stakeholder-persona`; on failure return `blocked` / `MODEL_BINDING_UNAVAILABLE`. Start one fresh native `stakeholder_persona` subagent (Codex: `spawn_agent` with `fork_turns: "none"` and the `model` and `reasoning_effort` listed for it in the assignment, or with no assignment those of `.harness/harness.yaml` `agents.codex.<model_tier>_model` and `_reasoning_effort`; Claude Code: `Agent` with `subagent_type: stakeholder_persona`) with `mode: events`. Send it only the domain lens card text, the request verbatim, the adopted candidates with their statements, the subdomain rows, the `BIZ` skeletons and the settled `## 3` term table. Give it the path `.harness/internal-skills/stakeholder-persona/GUIDE.md` as its contract to read; do not read that file yourself. Wait for its JSON.
5. Validate every step and hotspot before it enters the document:
   - `biz_id` is a `BIZ` in `requirements.md`. A `BIZ` the persona skipped is noted in its diagram as `이벤트 없음 — 이유`.
   - `basis` is a scenario line of that `BIZ`, an adopted `CAND`, or an exact substring of the request. Otherwise the step is a `요청 범위 밖 관찰`.
   - `event` is a business fact in Korean past tense and names no technical occurrence. Fix the wording of a valid step; drop an event that has no business meaning.
   - `policy` and `external_system` must come from the same basis. A reaction that would add a feature, such as a notification no scenario mentions, is a `요청 범위 밖 관찰`.
   - Merge hotspots that ask the same thing. A hotspot that an adopted `CAND` or an earlier answer already settles is not recorded or asked. Judge each remaining hotspot by the [asking criterion](../grilling/GUIDE.md#decide-whether-to-ask): a `low` one is not asked and becomes no rule (`requirements-fix` settles it as a one-sentence default listed for the approval), and a hotspot with no observable difference is dropped.
6. Use settled terms in events and diagrams. When a new event introduces a distinct concept, record it in `CONTEXT.md` with its source and provisional BIZ scope; never invent an already settled meaning. Draw the flow of each `BIZ` and the events whose reaction lies in another subdomain as step 8 describes, and list the open hotspots in `## 5` of `requirements.md` as `HS-01…` with `상태: 대기`. A cross-subdomain event needs a reaction that a step, policy or candidate supports; when none does, make it a hotspot. Append the out-of-scope observations to the `요청 범위 밖 관찰` table of `stakeholder-analysis.md` with the proposer `LENS-DOMAIN (event-storming)`.
7. Ask every open `high` hotspot in one batch, in Korean: one question per hotspot titled with its `BIZ` and `HS` ID, concrete options (each names the values it commits to: which things, which fields, which condition; never a `직접 입력` or `기타` option, the user may always answer in their own words) with their consequences, a recommended option (per the criterion, the smallest option that serves the request's purpose) and a rationale grounded in the request. Follow the [question format](../grilling/GUIDE.md#ask-questions-the-user-can-answer): the settled `INV`/`EX` rules of that `BIZ` as context, and under each option its effect and the same scenario played out as an example. Return `action_required` / `USER_DECISION_REQUIRED`. With no open hotspot go to step 8. For each settled answer, record only the user's confirmed decision as `업무 규칙` (`INV-xx`) or `예외 시나리오` (`EX-xx`) of its `BIZ` with the source `answers.json` and the `question_id`, then delete the hotspot row; delete `## 5` with its last row. Preserve the wording of confirmed free-text decisions and their conditions. Keep explanations and follow-up questions out of rules and exceptions. If an answer still leaves a decision open, keep its hotspot `대기`, return a focused question for that decision and preserve the other settled answers. Change an event of a diagram only when the answer itself names the resulting business fact. Trace every question to the request, an attachment line, an adopted `CAND` or a recorded answer; a capability the request does not ask for appears only as a `scope_effect: "extends"` option, and a `within` option is the recommended one.
8. Write the diagrams as the [event diagram reference](../event-storming/references/diagrams.md) describes: one `SD-xx.events.puml` per subdomain candidate and `cross-subdomain.events.puml`, each syntax-checked with the local renderer. Never link or commit the `.svg` the renderer writes; delete it or leave it untracked. A render failure blocks completion.
9. Check before returning: every `BIZ` has a flow or an `이벤트 없음` reason in a diagram; every event traces to a basis; no hotspot row is left; every `.puml` renders without error (no `.svg` is linked or committed). Return `completed/OK` with `requirements.md`, `stakeholder-analysis.md` when it changed, and the `diagrams/events` directory.

### Section check

Run `node .harness/scripts/harness-check.mjs --section event-storming` and resolve every error. What the old stage required at completion still holds for this section's documents:
- `requirements.md` holds every settled hotspot decision as an `INV` or `EX`, and no event table, hotspot row or diagram link.
- Every hotspot answer is recorded as confirmed with the source `사용자 결정`; no persona ran after the answers.
- `docs/specs/<plan-set-id>/diagrams/events/` holds the `.puml` files with the flow of every `BIZ` and the cross-subdomain events.
- The runner commits `docs/specs/<plan-set-id>/` when this stage completes. `subdomain-classification` validates the subdomain boundaries with these diagrams, `ddd-design` and the tactical design stages read the same diagrams instead of running this stage again.

## Section 5: subdomain-classification

### Purpose

Step of the requirements flow after `event-storming` and before `requirements-fix`. Check the boundaries of the subdomain candidates against the event flows, classify each subdomain as core, supporting or generic with a rationale, and settle the set and the classification: ask only where competing groupings remain plausible and differ in business responsibility, otherwise record them as the agent's interpretation for the requirements approval. This is where the candidates stop being hypotheses. No persona runs. Only the business grouping is judged here; bounded contexts, modules and technology are not.

### Inputs

- The user request (`scope` of the execution input), read verbatim.
- Earlier stages' results: the `context.upstream` refs of the input. What the user decided there is in their documents, which hold the latest decision; never search `.io` for older answers or instructions.
- `docs/specs/<plan-set-id>/requirements.md` with its `BIZ` sections, this plan set's `## 서브도메인` rows of `CONTEXT-MAP.md`, the event diagrams under `diagrams/events/`, and `stakeholder-analysis.md`.
- The rest of `CONTEXT-MAP.md` and `docs/architecture/domain-model.md`, read-only and only when present, for a classification an existing area already carries.
- The [requirements.md template](../requirements-fix/references/template.md), which owns the subdomain table columns, and the [event diagram reference](../event-storming/references/diagrams.md) for the diagrams a changed set needs.

### Prohibited

- Inspecting source or test code, or naming bounded contexts, modules or technology.
- Writing to `CONTEXT.md` or `docs/architecture/`, or changing anything in `CONTEXT-MAP.md` except this plan set's rows of `## 서브도메인`.
- Changing a requirement, rule, event or scenario. Moving a `BIZ` to another subdomain keeps its text and its sources.
- Classifying by technical complexity, size or effort. The classes describe the business, not the work.
- Asking again about a classification the user already gave, or presenting a recommendation as the user's decision (an unasked one is sourced `요청 해석(에이전트 제안)`).

### Process

1. Work in the active workspace. Return `blocked` when `context.workspace.preflight.valid` is false; take document paths from `context.workspace.documents`.
2. If `stakeholder-analysis.md` says `판정: 생략`, there is nothing to classify: write no file, record the skip and the evidence path in the summary and return `completed/OK`.
3. 재개할 때 이전 결과와 `requirements.md`, 실제 답변, 수정 지시를 읽는다. 그대로 유효한 분류와 경계 결정을 보존한다. 수정 지시로 영향을 받은 묶음은 근거를 다시 비교한다. 독립적으로 완료할 업무가 다른 `BIZ`의 규칙이나 정책에 묻혀 있다면 분류로 덮지 않고 `blocked` / `DEPENDENCY_INCOMPLETE`를 반환한다. `result.owner_stage`에 `subdomain-candidates`, `result.dependency_gap`에 원래 근거와 빠진 업무를 적는다.
4. 업무 목적, 행위자, 용어의 의미, 규칙의 책임, 이벤트의 발생과 반응을 기준으로 현재 묶음과 실질적으로 가능한 합치기·나누기·이동 대안을 같은 기준에서 비교한다. 각 대안에 포함될 `SD`·`BIZ`, 바뀌는 업무 책임, 유리하거나 불리한 근거를 기록한다. 현재 묶음을 유지하는 안도 근거를 비교한다. 대안이 성립하지 않는 경우 그 근거를 남긴다. 이 비교는 질문과 결과 요약에만 쓰고 문서에는 고른 이유만 적는다. 범위와 BIZ ID를 보존하고, 분리로 생긴 새 SD에는 새 번호를 배정한다.
5. Classify every subdomain from `requirements.md`, not from general knowledge: `core` is what differentiates this request, `generic` is a commodity business such as authentication that any product needs in the same way, `supporting` is needed but does not differentiate. Write a rationale that names the `BIZ`, actors or events it rests on. Reuse a classification that `CONTEXT-MAP.md` already gives an existing area unless this request changes that area's role.
6. [asking criterion](../grilling/GUIDE.md#decide-whether-to-ask)로 묻는다: 경쟁하는 묶음이 실질적으로 남아 있고 그 묶음들이 업무 책임·범위에서 서로 다를 때만 한 묶음의 한국어 `[서브도메인 경계]` 질문으로 사용자 결정을 받는다. 각 묶음·분리 대안과 권장 근거(요청의 목적에 맞는 가장 작은 안)를 보여 준다. 모든 질문은 [질문 형식](../grilling/GUIDE.md#ask-questions-the-user-can-answer)에 따라 확정된 범위와 지금 정해야 하는 이유(`context`), 대안마다 `effect`와 같은 업무 사례를 적용한 `example`을 갖는다. 한 가지 경계만 타당하거나 대안이 업무 책임을 바꾸지 않으면 묻지 않고 경계를 `요청 해석(에이전트 제안)`으로 기록한다. 분류(`core`·`supporting`·`generic`)도 같다: 근거가 둘 이상으로 갈려 결과가 달라질 때만 별도 `[서브도메인 분류]` 질문으로 묻고, 아니면 근거와 함께 `요청 해석(에이전트 제안)`으로 기록한다. 묻지 않고 정한 경계와 분류는 요구사항 승인 요청의 "묻지 않고 정한 것"에 올라가 사용자가 바꿀 수 있다. 분류 답변을 경계 승인으로 쓰지 않는다. 묶음에 따라 분류 대상이 달라지면 경계 답변을 받은 뒤 영향을 받은 분류만 확인한다. 질문이 남아 있으면 `action_required` / `USER_DECISION_REQUIRED`를 반환한다.
7. `CONTEXT-MAP.md`의 `## 서브도메인`에서 이 요구사항의 행에 분류, 고른 묶음과 분류의 이유(`근거`, 한 문장), `confirmed`를 적는다. 비교한 대안은 적지 않는다. 표에는 출처 꼬리표를 붙이지 않는다. 경계와 분류 각각에 물었으면 `## 7. 출처 기록`의 `SD-xx` 행에 해당 `question_id`를, 묻지 않았으면 `요청 해석(에이전트 제안)`을 적는다. 이미 승인된 동일 경계는 그 근거를 유지한다. 이동한 `BIZ`의 제목과 표의 `포함 업무`를 확정된 묶음에 맞춘다. 확정 문서를 수정했다면 문서는 `draft`로 둔다.
   - `## 7. 출처 기록`의 행은 같은 폴더의 `requirements-review.md`에 둔다.
8. When the set changed, rewrite the affected `SD-xx.events.puml` files and `cross-subdomain.events.puml` for the final set, remove the diagrams of retired subdomains, render each with the local renderer as the [event diagram reference](../event-storming/references/diagrams.md) describes. A render failure blocks completion.
9. Check before returning: every `BIZ` belongs to exactly one subdomain, every subdomain is `confirmed` with a class and a sourced rationale, the diagrams match the final set, and no text of any `BIZ` changed. Return `completed/OK` with `requirements.md`, `CONTEXT-MAP.md` and, when diagrams changed, the `diagrams/events` directory.

### Section check

Run `node .harness/scripts/harness-check.mjs --section subdomain-classification` and resolve every error. What the old stage required at completion still holds for this section's documents:
- Every row of this plan set in `## 서브도메인` of `CONTEXT-MAP.md` has `분류` of `core`, `supporting` or `generic`, a `근거` and `상태: confirmed`; the set was confirmed by the user's answers or recorded as `요청 해석(에이전트 제안)` and listed for the approval.
- Any change to the set is backed by event evidence, and the diagrams agree with it.
- The runner commits `docs/specs/<plan-set-id>/` when this stage completes. `requirements-fix` and then `bounded-context` read the confirmed subdomains and their classes.

## 공통 도메인 조회

입력의 `domain_context_pack`이 있으면 필요한 후보부터 확인한다. 상세는 `node .harness/scripts/harness-domain.mjs get <ID>...`로 일괄 조회하고 후보가 부족하면 `discover` 또는 `search`로 범위를 넓힌다. 기존 Actor·권한·규칙과 같은 결정을 다시 묻기 전에 정본을 비교한다. persona 입력 계약은 유지한다.

## requirements.json

- 업무는 `requirements.md`에만 쓴다. `requirements.json`은 runner가 그 문서에서 만들므로 읽거나 고치지 않는다.
- 예전 Harness가 만든 문서(규칙이 제목이 아니라 목록인 문서)를 이어서 고칠 때만 예외다. 그 모양을 유지하고, 컨텍스트·업무 주체·예외 시나리오·완료 조건은 `requirements.json`에서 고친 뒤 `node .harness/scripts/harness-requirements.mjs render --plan-set-id <id>`를 실행한다. 사용자가 문서 모양을 바꾸라고 했으면 template의 모양으로 모든 업무를 옮긴다.
