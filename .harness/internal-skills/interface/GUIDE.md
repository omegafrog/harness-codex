---
model_tier: high_performance
---
<!-- 내부 workflow 전용. 사용자 공개 스킬로 등록하지 않는다. -->

# interface

실행 배정에 `document_draft_root`가 있으면 완성한 문서를 그 아래의 같은 상대 경로에 직접 쓴다. 실행기가 gate 통과 후 그 바이트를 정본에 반영한다. 결과에는 정본의 상대 경로를 적는다.

## Purpose

The interface flow (ADR-016 D3c), after tactical-design. It does the work of the former stages tactical-technology, tactical-api and tactical-data, one section each, and fills `docs/implementation/<id>/technology.md`, `api.md`, `data.md` (and `.harness/agents/EXEC.md` where the technology section says so). UI is not decided or designed here: `frontend-design-brief` runs before this stage and owns `ui.md`; how the screens look is decided when their tickets are built. Read `ui.md` (when present) as input: api.md must supply every field it needs, and the cross-document checks keep verifying its fields against API/AS. Never edit it; if it needs something the design cannot supply, return the owner stage (`tactical-design` or `frontend-design-brief`) with `dependency_gap`.

## How this stage runs

You coordinate; fresh `interface_section_writer` helpers write. When the assignment's `Writers:` line asks for one writer with section `update`, start only that one, after the `tactical-technology` or `tactical-data` writer when the line asks for one. Otherwise each section runs in its own helper so no single context holds all three: start one writer per section, in order, each waiting for the previous: `tactical-technology`, `tactical-api`, `tactical-data`. Name the task of the `tactical-technology` writer `technology`: it may run on its own configured model. The prompt carries only `workspace_root`, `execution_id` and the section name (`section: tactical-technology`); Harness injects the section GUIDE, references, target document, feedback (including any change note or delta file), upstream refs and earlier sections' outputs. When the assignment says this is a rerun without any requested change, start no writer. Do not read the section GUIDEs or whole design documents yourself. Documents already written (also by an earlier execution of this stage) are input: the writer continues from them.

Each writer replies with one short JSON ([contract](../interface-section-writer/GUIDE.md)). Findings are corrected once per round, after every reviewer of the round has ended: start one `interface_section_writer` with section `fix` for all open findings of this stage together (Harness injects the review findings and their cited lines; put findings that writers reported about an earlier section in its prompt); do not start a writer per section or rerun later sections. Nonblocking findings are recorded only: never start a writer for them alone. When the gate says a finding is still open after that correction and recheck, stop: return it as `blocked` with its owner stage, or ask the user through this stage's question path if the owner is this stage. When any open finding (review or writer) belongs to an upstream stage, finish the one `fix` pass for your own findings and return `blocked` with all upstream findings at once, without another review; no passed review is needed for that. One naming a tactical-design section is returned as `owner_stage: tactical-design`.

When feedback contains `Upstream documents changed since your previous completion` or `Upstream document scope is incomplete`, the writers handle it from the feedback; pass the feedback path in each prompt.

The writers run the design-freeze check themselves. After the last writer, delegate to `tactical_contract_reviewer` (the writers do not review). Start the one `design_consistency_reviewer` as soon as every contract reviewer has ended without a blocking finding, without submitting first; not earlier: every correction before that makes its result stale, so Harness refuses an earlier start. Do not act on its reply yourself: submit the result, and the gate names the conflicts to fix and their owner. When the owner is an earlier stage, return `blocked` at once and correct nothing downstream first. Review runs per bundle: start one fresh `tactical_contract_reviewer` per range bundle in parallel (the count is in the assignment or the gate message); Harness assigns each its bundle, and when the gate lists missing bundles, rerun only those. Then answer every row of the assignment's `<checklist>` block ([checklist](../tactical-contract-review/references/checklist.md)); nothing outside it sends work back.

All sections' results go in the same single result.

These sections stay at the [design granularity](../tactical-contract-review/references/design-granularity.md). Section GUIDEs, for the writers: [tactical-technology](../tactical-technology/GUIDE.md), [tactical-api](../tactical-api/GUIDE.md), [tactical-data](../tactical-data/GUIDE.md).
