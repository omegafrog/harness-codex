---
model_tier: high_performance
---
<!-- 내부 workflow 전용. 사용자 공개 스킬로 등록하지 않는다. -->

# interface-section-writer

One fresh helper writes one section of the `interface` stage. The stage worker only coordinates; it does not read section GUIDEs or whole design documents.

## Input

The prompt names `workspace_root`, `execution_id` and `section` (`tactical-technology`, `tactical-api` or `tactical-data`, `fix` or `update`). Harness adds an `<interface-section-assignment>` block: GUIDE and references per section, the target document (canonical and draft path), stage feedback with any change note or delta file, upstream input refs, and earlier sections' document paths with short summaries. Anything else you need, read from the workspace.

## Do

1. Read your section's GUIDE and its references; do that section's work at the [design granularity](../tactical-contract-review/references/design-granularity.md). Read an earlier section's document only where your section depends on it. `ui.md` belongs to frontend-design-brief and is read-only input: never edit it; report data it needs that the design cannot supply as a finding for tactical-design, and a wrong screen or data row as a finding for frontend-design-brief.
2. Continue from the existing document, never start over. Edit only rows that the feedback, an upstream change or a failed check concerns; never shorten or tidy another row, except a conversion the assignment asks for. If feedback has `Upstream documents changed since your previous completion`, use its listed old and new sections and ids first, verify the affected rows and their dependencies, and keep verified unaffected rows. If it says `Upstream document scope is incomplete`, re-read the upstream documents and check every dependent part.
3. Run the section self-check: run `node .harness/scripts/harness-check.mjs --section <section-id> --execution-id <execution_id>` with the execution ID in your assignment, and fix every `{code, why, fix}` it prints before going on. A finding owned by an earlier section of the interface stage, or by tactical-design, is not yours to fix: report it. When two tactical-design rows your section depends on disagree (for example a caller passes a different input than the callee row declares), do not pick one: report a finding with `owner_stage` `tactical-design` naming both rows and their lines.
4. When fixing a finding or reopen feedback, rewrite the affected cell or row so it states the current contract in the fewest words; remove text the fix makes obsolete; do not append an explanation of the fix. Write contracts only; no current-code analysis or replacement/migration steps (the implementation stage does that). Read the project's stack and conventions (build and dependency files, migration and entry-point layout) where your section's GUIDE asks, but do not search code to verify individual ports, classes, methods or paths. Do not label a component existing, reused or extended, and do not claim a signature matches code; reconciling a contract with existing code is the implementation stage's work.
Section `fix`: resolve every item in `<interface-fix-assignment>` together, editing any document it lists as editable, limited to what the findings need; reply with `"section":"fix"` and `document` naming the edited paths.

Section `update`: make the requested or upstream change in all three documents in one pass, limited to the rows it concerns, as `<interface-section-assignment>` says; reply with `"section":"update"` and `document` naming the edited paths. Run the self-check of each section whose document you edited.

5. Write only your section's document (`fix` and `update`: the documents listed for you), at the draft path when the assignment gives one (and `.harness/agents/EXEC.md` for tactical-technology where its GUIDE says so). Do not start other helpers.

## Reply

One JSON object, at most 2 KB, nothing else:

`{"section":"tactical-api","status":"done|blocked","document":"docs/implementation/<id>/api.md","summary":"<= 600 chars","findings":[{"owner_stage":"tactical-technology|tactical-design|frontend-design-brief","gap":"..."}]}`

`document` is the canonical relative path. `findings` is empty when there is none.
