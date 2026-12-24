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
| C-CALL | tactical-design, application-service, interface, tactical-api | For each caller_locations label of this id, compare its passed inputs (names, meaning, time) with this row. Record `calls: [{at: "<label>", match: "yes"}]` per label (`"n/a: <why>"` if no call); `"no: <diff>"` needs a blocking `[C-CALL]` finding (tactical-design). | Harness | field types, argument order |
| C-FLOW | tactical-design, context-boundary, interface, domain-model, aggregate-design, application-service, tactical-ui, tactical-api | For each AS row list every value its steps use or return with its producer: `flow: [{value, from}]`; from = `input`, `step <n>`, `<path>:<line>`, or `none` (then gap plus blocking `[C-FLOW]` finding naming the id). A producer that is another AS/port names its implementing AS; no two use cases wait on each other. | Harness | field names/types, argument order |
| C-STATE | tactical-design, context-boundary, interface, domain-model, aggregate-design, application-service, tactical-data | Per AS row: `state: [{change, by}]` for each state change, branch, stored data its INV/EX/AC require; by = `Model.method`, `step <n>`, `<path>:<line>` or `none` (gap + blocking `[C-STATE]` finding). `[]` = none. | Harness | columns, indexes, migration |
| C-FAIL | tactical-design, context-boundary, interface, application-service, tactical-ui, tactical-api, tactical-data | Per AS row: `failures: [{port, handled}]`, one per port/repository/external call; handled = named failure + effect on existing state, `<path>:<line>`, or `none` (gap + blocking `[C-FAIL]` finding). `[]` = no port. | Harness | error code strings, HTTP status |
| C-CONSIST | tactical-design, context-boundary, interface, domain-model, aggregate-design, application-service, tactical-technology, tactical-ui, tactical-api, tactical-data, design-consistency-review | Do documents and diagrams that restate the same result, citation or recorded decision agree (contradiction, wrong_citation, decision_not_propagated)? | design_consistency_reviewer, reviewer | wording differences with the same outcome |
| C-REQCONFLICT | tactical-design, context-boundary, interface, domain-model, aggregate-design, application-service, tactical-technology, tactical-ui, tactical-api, tactical-data | Do requirements, CONTEXT and code declarations conflict, or is behavior unbacked by any of them? Return it to requirements-fix; never design around it. | reviewer | preferences and improvements |
| C-TRACE | tactical-design, context-boundary, interface | For every BIZ requirement, can you trace requirement -> entry/AS -> port and provider -> persisted or delivered result? | reviewer (traces) | per-AC traces |
| C-EXISTING | tactical-design, context-boundary, interface, application-service, tactical-technology, tactical-api, tactical-data | Per id with symbol_facts and per reuse claim: `existing: [{symbol, found}]`; found = opened `<path>:<line>` (invalid for a `found: []` symbol), `new` (design marks a new contract) or `missing` (gap + blocking `[C-EXISTING]` finding). Check signature and wiring. | Harness | absence of code not yet written |
| C-TECH | tactical-technology, interface | Is the concrete engine, library/API, execution method and command chosen for each processing step, and does any reused one exist and support it? | reviewer (interface) | tuning values, numeric limits |
| C-ACTOR | tactical-design, context-boundary, interface, tactical-ui, tactical-api | For each AC that names an actor, do the permission and visibility of the designed entry and reads match that actor, and does the existing identity/session the entry reads expose that actor's role or permission (check the principal in code), or does the design name the stage or contract that adds it? | reviewer (question only, no gate) | role/claim names |
| C-SURFACE | tactical-ui, tactical-api, interface | For each AC that states something a user sees or does, is there a screen or response that carries it (unless UI is deferred for this run)? | reviewer (question only, no gate) | layout, copy, component choice |
| C-FREEZE | tactical-technology, tactical-data, interface | Does the design-freeze check pass: no UNTRACED_ITEM, REQUIREMENT_UNCOVERED or INFRASTRUCTURE_BINDING_*? | design_freeze_check | anything the gate does not report |
