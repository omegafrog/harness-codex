---
model_tier: high_performance
---
<!-- 내부 workflow 전용. 사용자 공개 스킬로 등록하지 않는다. -->

# interface

실행 배정에 `document_draft_root`가 있으면 완성한 문서를 그 아래의 같은 상대 경로에 직접 쓴다. 실행기가 gate 통과 후 그 바이트를 정본에 반영한다. 결과에는 정본의 상대 경로를 적는다.

## Purpose

The interface flow (ADR-016 D3c), after tactical-design. It does the work of the former stages tactical-technology, tactical-ui, tactical-api and tactical-data, one section each, and fills `docs/implementation/<id>/technology.md`, `ui.md`, `api.md`, `data.md` (and `.harness/agents/EXEC.md` where the technology section says so).

## How this stage runs

Run the sections below in order in one execution: `tactical-technology`, `tactical-ui`, `tactical-api`, `tactical-data`. Each section names the old stage whose work it does; read "this stage" in a section as that section and "the next stage" as the next section. Documents already written (also by an earlier execution of this stage) are input: continue from them, never start over.

After each section, follow the [section self-check rule](../discover/GUIDE.md#how-this-stage-runs). A finding whose `owner_stage` names an earlier section of this stage is yours to fix now; one naming a tactical-design section is returned as `owner_stage: tactical-design`. The finish runs the design-freeze check and every section's checks again on the whole document set, then delegates to `tactical_contract_reviewer` and `design_consistency_reviewer` as the `tactical-data` section says.

When feedback contains `Upstream documents changed since your previous completion`, start from the existing four documents. Use the listed old and new sections (including deletions) and ids to find affected rows and verify their dependencies. Preserve verified unaffected rows. If feedback says `Upstream document scope is incomplete`, or the hint does not establish the full impact, re-read the relevant upstream documents and check every dependent section before editing. Finish still checks the whole set.

Before returning, run the reuse check for every section: collect each port, class, method or path the four documents call existing/reused/extended, search the code for each once (`rg`) and read the match. A name that is absent or has a different signature is rewritten as new (which AS or ticket creates it, and where); a match is checked against the designed call. List the names checked and the result in the summary, one line each.

All sections' results go in the same single result.

## Section `tactical-technology`

Do the work of [tactical-technology](../tactical-technology/GUIDE.md) with its [references](../tactical-technology/references/).

## Section `tactical-ui`

Do the work of [tactical-ui](../tactical-ui/GUIDE.md) with its [references](../tactical-ui/references/). A frontend handoff it records stays the input of the later sections.

## Section `tactical-api`

Do the work of [tactical-api](../tactical-api/GUIDE.md) with its [references](../tactical-api/references/).

## Section `tactical-data`

Do the work of [tactical-data](../tactical-data/GUIDE.md) with its [references](../tactical-data/references/), including the reviews it requests before completion.

These sections stay at the [design granularity](../tactical-contract-review/references/design-granularity.md).

Before returning, answer every row of the assignment's `<checklist>` block ([checklist](../tactical-contract-review/references/checklist.md)) across all three sections; nothing outside it sends work back.
