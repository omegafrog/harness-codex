<!-- 내부 workflow 전용. 사용자 공개 스킬로 등록하지 않는다. -->

# From the event storming result to a domain model

A model is what keeps rules that have to hold together. It is not a step, an event, an actor, a conversation or a table. `words` are the words of the business this activity uses. Return one object with `job` and what your task asks for.

## `group`

The input has the rule lines and nothing else. Commands and events come after this step, so that the groups follow the rules.

- Put lines together that are decided by the same facts and protect the same thing. The lines of one rule id often belong to different groups: one says what is remembered, another how something sounds.
- `facts`: what has to be known to decide them, at most five. Rules that need other facts are another group.
- `breaks`: what goes wrong in the business when one of them holds and another does not. If nothing does, they are not one group.
- `kept_by`: `fact` when it can be checked by something known (confirmed, public, supported by evidence, already done, whose turn it is, what has to come before what); `judged` when only a person or a language model can tell while speaking or acting (how it sounds, what is fair). Do not mix the two in one group: what may be told to whom is a fact even where the telling is judged.

```json
{"job": "", "groups": [{"about": "대출 기한과 연장", "rules": ["INV-04.1", "INV-04.2"], "facts": ["반납 기한", "연장한 횟수"], "kept_by": "fact", "breaks": "이미 연장한 책이 또 연장된다"}]}
```

## `models`

The input has your groups with their ids, and the flows with commands (`C`), events (`E`) and policies (`P`).

1. **Start with one model for each group of facts.** Join two only when two things happening at once, or one saved without the other, would break a rule; `why` names that case. When somebody, or the system a little later, can put it right, they stay two and an event carries the change over. Belonging to the same conversation, screen or session is no reason. A model takes three groups at most, unless `wish` joins more or `present_model` already has them.
2. **Give a group to the one that knows its facts.** Try the other owner too: the one that would have to be told more is the wrong one. `instead` says what you tried.
3. **Give every fact a place before you write the class.** In `groups`, `facts` has one entry for each fact of the group, in their order: `"Loan.extensions"` when a model holds it, `"Loan.extend(reader) < Reader.check"` when it is handed over, with who made it: a command (`C2`) for what an actor says, the operation that gives it back, or the activity (`BIZ-02`). What the business decided, checked or made earlier never comes from a command, and comes as the object it was made in, with what tells whose and which one it is. Two facts out of one object name the part that tells each: `"Loan.extend(reader.grade) < Reader.check"`. When nobody makes it, or the object has no such part, that is missing: add it.
4. **Write classes.** Each model has fields and operations with types, as somebody would code them. What an aggregate holds is made of objects: a path with its evidence is a `Path` with an `Evidence`, not a String that tells of both. Things that are told apart and change inside the aggregate are entities, the rest values. A state is an enum, and `states` says which operation moves it from where to where; an order the rules ask for is kept by those moves and by `rejects`. A result that can turn out in several ways is a union (`OfferedPaths | Held`) of declared types. What the rules speak of as a thing (a path, a clue, an obstacle, a piece of evidence) is an object with its fields, also when a service makes it.
5. **Keep it small.** An aggregate holds what its rules need and nothing it only shows. What is replaced as a whole and not followed over time is a value. What an actor looks at (`information`) becomes part of a model only when a rule is decided by it.
6. **What fits none.** A rule that needs facts of several models and belongs to none is a service without state. Look twice: a service that decides everything leaves the models empty. A `judged` group goes to the model that hands over what the judgement needs or checks its outcome.
7. **Operations.** One operation is one thing the model decides or changes, in its own words. It takes in `params` what it decides by and the model does not hold, and gives back what the next step needs; `void` is only for an operation that changes fields or moves a state. A service holds nothing, so it always takes and returns something. Where a judgement is left to somebody, the operation hands over what they need or takes what they made and checks it. An operation that rejects in a state does not also move on from it. Commands in several flows that need the same decision take the same operation. A command that only speaks, looks or prepares goes into `actor_steps`. A policy is an event and the operation it calls; it holds no rule of its own.
8. **Name last**, after what is kept, with the word the business uses. A name with Manager, Processor, Data, Session or the name of an actor says the group was not understood.
9. **Go through every flow with the models**, also where it is held up or fails and where the same request comes twice. Whatever a step needs and no model knows is missing. What a rule uses and another activity made (something prepared, approved, measured) is a declared type with its parts, taken by the operation that uses it; its `from` names the flow of `other_flows` that makes it. Where `types_of_other_contexts` has it, use that name in fields and params and declare nothing.

```json
{"job": "", "models": [
  {"name": "Loan", "korean": "대출", "kind": "aggregate", "purpose": "한 권을 빌리고 돌려주는 동안의 약속을 지킨다",
   "groups": [{"id": "G1", "facts": ["Loan.period", "Loan.extensions"]}, {"id": "G3", "facts": ["Loan.status", "Loan.extend(askedAt) < C2"], "why": "반납과 연장이 동시에 오면 돌려준 책이 연장된다"}],
   "identity": {"name": "loanId", "meaning": "대출 한 건"},
   "together": "연장 횟수와 반납 여부가 어긋나면 돌려준 책이 연장된다", "instead": "책이 맡으면 이용자의 연체를 알려 줘야 해서 규칙이 갈라진다",
   "fields": [{"name": "bookId", "type": "BookId", "means": "빌린 책"}, {"name": "period", "type": "LoanPeriod", "means": "시작일과 기한"}, {"name": "extensions", "type": "List<Extension>", "means": "받아들인 연장"}, {"name": "status", "type": "LoanStatus", "means": "대출의 현재 상태"}],
   "states": [{"from": "NEW", "to": "LENT", "by": "lend", "when": "책을 내줄 때"}, {"from": "LENT", "to": "RETURNED", "by": "giveBack", "when": "책을 돌려줄 때"}],
   "refers": [{"model": "Reader", "why": "연체가 있으면 연장을 거절한다"}],
   "operations": [{"name": "extend", "params": [{"name": "days", "type": "Integer"}, {"name": "askedAt", "type": "Instant"}], "returns": "LoanPeriod", "does": "연체와 횟수를 보고 기한을 늦춘다",
     "rejects": [{"when": "이미 한 번 연장했다", "error": "AlreadyExtended", "by": ["extensions"]}, {"when": "RETURNED 상태다", "error": "LoanClosed", "by": ["status"]}],
     "steps": ["C2", "C7"], "rules": ["INV-04.1", "INV-04.2"], "judged": [{"rules": ["INV-09.1"], "by": "사서", "how": "지난 연장 이유를 넘겨주고 판단 결과를 받는다"}]}]},
  {"name": "LoanPeriod", "korean": "대출 기간", "kind": "value", "purpose": "시작일과 기한의 짝", "part_of": "Loan", "fields": [{"name": "start", "type": "Instant", "means": "빌린 때"}, {"name": "due", "type": "Instant", "means": "반납 기한"}], "operations": []},
  {"name": "Extension", "korean": "연장", "kind": "value", "purpose": "받아들인 연장 하나", "part_of": "Loan", "fields": [{"name": "days", "type": "Integer", "means": "늦춘 날수"}, {"name": "reason", "type": "String", "means": "연장한 이유"}], "operations": []},
  {"name": "LoanStatus", "korean": "대출 상태", "kind": "enum", "purpose": "대출이 어디까지 왔는지", "part_of": "Loan", "values": [{"name": "LENT", "means": "빌려 간 상태"}, {"name": "RETURNED", "means": "돌려준 상태"}]}
 ],
 "reactions": [{"policy": "P1", "calls": "Loan.extend"}],
 "actor_steps": [{"step": "C5", "why": "이용자가 책을 둘러볼 뿐 지킬 규칙이 없다"}],
 "no_model": [{"rules": ["INV-90.1"], "why": "출시 전 시험을 누가 하는지 정할 뿐, 대출에서 일어나는 일이 아니다"}]}
```

- `kind`: `aggregate`; `entity`, `value` or `enum` (with `part_of`, the aggregate it belongs to; a value or enum of several models has none), `service` (with `why`), `outside` (a model of another context this activity asks; only what it asks).
- A line stands in `rules` or in `judged`, never in both. A choice of an actor that a later step depends on is taken by an operation, since a model has to remember it.
- `by` of `rejects` names the fields and params that decide it; a Boolean handed over is only the word of the caller.
- What a later step depends on (the matter is settled, something was shown first, a fact is confirmed) is held by an aggregate and set by its operation, not returned and handed over again. What must not change later is told apart by type from what may.
- Every group goes to one model, and each of its lines to the operations of that model that need it. Every command is taken by an operation or listed in `actor_steps`. The events of a command belong to the operation that takes it; only when two operations share a command, `events` of each says which it makes.
- `no_model`: rule lines that are about something other than what this activity does while it runs, each with `why`: how the product is tested before release, how its makers decide to improve it. A model for them would be a checklist with fields. A rule that is only hard to keep, or judged by somebody, does not go here, and where the activity itself is measuring or testing, its rules have models. The commands of such a rule go to `actor_steps`.
- `kept_by_others`: rule lines of this activity that a model of another context keeps, since it holds the fact: `[{"rules": ["INV-04.3"], "by": "BIZ-02 Reader.block"}]`, out of `models_of_other_contexts`. Before you give a fact a home, look there: what one of them holds (a current value, its history) and does (apply, restore) is not held or done here a second time. This activity makes what that operation takes, and no model of its own for the rest. The commands of these rules go with them (one without a rule: `"steps": ["C4"]` beside `by`), a policy may call the operation by that name, and nothing is declared for that model.
- `others_rely_on`: rules other activities leave to these operations. They stay and keep them.
- A model in `models_of_other_activities` is the same model here: use its `name` and `kind` and give only what this activity adds. An operation that is there keeps its signature. When yours has to ask for more, let it take the object an earlier step made after checking, and set `"whole": true`: its `params` are then all it takes.
- Checked by code, and sent back when it is missing: an aggregate has an operation, and a field that is an entity or a value of its own; an entity has `identity`, `fields` and an operation; a `void` operation whose command has several events tells each ending by `states` or `rejects`; `rules` name lines (`INV-04.1`), not whole rules (`INV-04`).
- `from` (only what another activity makes): `"BIZ-02: <name of the flow>"`.
- `present_model` was kept before the rules or flows changed; its ids of groups, commands and policies are old. Keep what still fits. `wish`, when there is one, is what the user wants changed: do it. Where it joins models, all they kept goes into the one it names, with no new model beside it for a part of that.
- One fact is kept by one model. What one model hands to another carries what that one checks (whose, which one, of when), also across activities: look into `models_of_other_activities` and `types_of_other_contexts` for what yours takes and gives.
- Values are Korean and short, one fact each; names are English.
- A type is a declared model that is no aggregate, the id of a model, also of one elsewhere (`LoanId`, `BookId`), `String`, `Integer`, `Decimal`, `Boolean`, `Instant`, `Duration`, or `List<A>`, `Set<A>`, `Map<A, B>`, `Optional<A>`, `A | B` of these; `void` when nothing is returned. The id of the model itself is a field already. No table columns, storage, calls between services or technology.

## `change`

The model is there (`present_model`, its ids are those of this input). Return only what changes, in the forms above:

```json
{"job": "", "changed": [], "removed": [], "answers": [{"finding": "F1", "how": ""}]}
```

- `wish`: what the user wants changed. Where it speaks of several activities, do the part about yours; others do the rest. `still_open`, `findings`: where the model lets a rule be broken; `still` says what the last correction left. Put all of them right at once. `answers`: one for each of `findings`, with what you changed or the rule that speaks against it; `[]` without `findings`.
- A `wish` that wants something else to happen than a rule says changes no model: return only `{"job": "", "against": [{"rules": ["INV-04.2"], "why": ""}]}`, `why` in Korean with what the rule says and what the wish wants. How the model is cut, named or typed is never against a rule.
- `changed`: of a model that is there its `name` and only what changes: in `fields`, `values` and `operations` those that change or are new, each of them whole; `drop`: names of those that go (`["extend"]`); any other key you give (`states`, `groups`, `refers`, a reason) replaces the old one. A new model is given whole. What you leave out stays. `removed`: names of those that go. `reactions`, `actor_steps`, `no_model` or `kept_by_others` only when they change, then the whole list.
- With `findings`, `present_model` holds the models they speak of, `classes` all of the activity.
- Give a correction to the model that holds the facts it needs. A new model only for facts none of them has: never the same fact in two.
- It goes into everything that speaks of it: `does`, `rejects`, the `when` of `states`, the reasons. What neither a rule nor a flow speaks of any more goes, with every type, param and sentence that names it. The rest stays as it is.
