# Tactical checklist

The stage writer and the reviewers use this one list. Harness copies the rows of a stage into the writer's and the reviewer's assignment (4KB per stage at most). Do not add a section or table for it.

## Rules

- Nothing outside these items blocks or sends work back. Items apply at the [design granularity](design-granularity.md): DEFERRED details never block.
- Writer: before returning, answer each row from your documents; fix a gap you own, otherwise return it to the owning stage.
- Tactical contract reviewer: start every finding `summary` with the row ID in brackets, for example `[C-TRACE]`.

## Items

| ID | stages | question | enforced by | not in scope (DEFERRED) |
| --- | --- | --- | --- | --- |
| C-ENTRY | tactical-design, context-boundary, interface, application-service, tactical-ui, tactical-api | Does every outward result a requirement states have a caller (endpoint, event, another AS) that reaches an Application Service? | reviewer | endpoint names, DTO shape |
| C-CALL | tactical-design, application-service, interface, tactical-api | Does every input a caller row passes to this AS or port (names, meaning, and which point in time a value is pinned) match the input and steps this row declares? A mismatch is a gap owned by tactical-design. | reviewer | field types, argument order |
| C-FLOW | tactical-design, context-boundary, interface, domain-model, aggregate-design, application-service, tactical-ui, tactical-api | Does every input the AS uses have a producer and every produced result a consumer, joined by named calls under one owning component, and when a producer is another AS or port, does the design name which AS implements it and avoid two use cases that each wait on the other's unimplemented provider? | reviewer | field names/types, argument order |
| C-STATE | tactical-design, context-boundary, interface, domain-model, aggregate-design, application-service, tactical-data | Does each state change, business branch and kind of stored data in INV/EX/AC have the model method or call that performs it, and when? | reviewer | columns, indexes, migration |
| C-FAIL | tactical-design, context-boundary, interface, application-service, tactical-ui, tactical-api, tactical-data | For every port the AS calls, are the failures the AS branches on named, with what happens to existing state? | reviewer | error code strings, HTTP status |
| C-CONSIST | tactical-design, context-boundary, interface, domain-model, aggregate-design, application-service, tactical-technology, tactical-ui, tactical-api, tactical-data, design-consistency-review | Do documents and diagrams that restate the same result, citation or recorded decision agree (contradiction, wrong_citation, decision_not_propagated)? | design_consistency_reviewer, reviewer | wording differences with the same outcome |
| C-REQCONFLICT | tactical-design, context-boundary, interface, domain-model, aggregate-design, application-service, tactical-technology, tactical-ui, tactical-api, tactical-data | Do requirements, CONTEXT and code declarations conflict, or is behavior unbacked by any of them? Return it to requirements-fix; never design around it. | reviewer | preferences and improvements |
| C-TRACE | tactical-design, context-boundary, interface | For every BIZ requirement, can you trace requirement -> entry/AS -> port and provider -> persisted or delivered result? | reviewer (traces) | per-AC traces |
| C-EXISTING | tactical-design, context-boundary, interface, application-service, tactical-technology, tactical-api, tactical-data | Is every reuse claim true in code (signature, mapping, storage, wiring), and does the existing gateway or controller accept the designed call? Search the code for each named symbol/path and read the match first; needs_verification only if the search finds nothing or contradicts, and list what was searched. | reviewer | absence of code not yet written assignment의 `symbol_facts`에서 `found: []`인 심볼을 기존 코드 재사용으로 주장하면, 새 계약 표시가 없는 한 blocking이다. |
| C-TECH | tactical-technology, interface | Is the concrete engine, library/API, execution method and command chosen for each processing step, and does any reused one exist and support it? | reviewer (interface) | tuning values, numeric limits |
| C-ACTOR | tactical-design, context-boundary, interface, tactical-ui, tactical-api | For each AC that names an actor, do the permission and visibility of the designed entry and reads match that actor, and does the existing identity/session the entry reads expose that actor's role or permission (check the principal in code), or does the design name the stage or contract that adds it? | reviewer (question only, no gate) | role/claim names |
| C-SURFACE | tactical-ui, tactical-api, interface | For each AC that states something a user sees or does, is there a screen or response that carries it (unless UI is deferred for this run)? | reviewer (question only, no gate) | layout, copy, component choice |
| C-FREEZE | tactical-technology, tactical-data, interface | Does the design-freeze check pass: no UNTRACED_ITEM, REQUIREMENT_UNCOVERED or INFRASTRUCTURE_BINDING_*? | design_freeze_check | anything the gate does not report |
