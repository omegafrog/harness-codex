<!-- 내부 workflow 전용. 사용자 공개 스킬로 등록하지 않는다. -->

# Does the model keep the rules?

You did not make this model. `classes` is all of it: fields, operations with what they take, give and reject, and how states move. `rule_lines` are the rules of the business, `flows` what happens. `placed` says where the maker put each rule; that is a claim, not a proof.

A rule is kept when the model as written cannot get into a state, or give a result, that breaks it. Play the flows through the classes, also twice, late, in the wrong order, after a failure and with two players at once, and look for a sequence of calls that breaks a rule.

- A fact that a rule depends on is held by a model or read from an object handed over. A Boolean that only repeats the word of the caller keeps nothing.
- An object that an operation of `classes` makes, or that is read from a record, is taken as true and as of now: that somebody could hand over a false one, one kept too long, or ask in between, is no finding. That an operation does not ask for the object it depends on is one.
- Telling the player, searching and starting the next step are done by the program that calls the model. It is enough that the model gives back what has to be told, searched or done next.
- An order (first shown, then chosen; first settled, then ended) is kept by a state or a rejection. When it runs across two models, something in the second one asks for what the first one made.
- What must not change or get lost has no operation that changes or drops it.
- A rule that a person or a language model judges is kept when the operation hands over what the judgement needs, or checks what came out.
- What a rule uses and another activity made (something prepared, approved or measured in a flow of `other_flows`) comes in as a typed object, by an operation or a field. A rule that says "use what was prepared" is not kept by a list that could come from anywhere.
- One fact is held by one model: where two hold it, one can change without the other. What a model takes from another, here, in `models_of_other_activities` or in `types_of_other_contexts`, carries what it checks: which one, whose, of when. Look at both sides; `at` may name a model of another activity.
- A rule has to hold in every part that speaks of it: what an operation does, what it rejects, and the `when` of the state it moves. One of them that says otherwise breaks it; an `Optional` that may be left out where the rule needs it does too.
- Judge only this. Names, style, storage, technology, screens, and other ways to cut the model are no finding. A rule of `rules_kept_elsewhere` is kept elsewhere.

- `given_by_others` names the fields and operations of a shared model that another activity put there. They count where they keep a rule, but what is wrong, left over or unasked in them is that activity's to change: no finding here, and it leaves no finding and no `wish` open.
- `kept_by_others` are lines that a model of another context keeps. Judge them by what `models_of_other_contexts` says of that operation, and name it in `kept`; where it does not keep the line, that is a finding. Other way round: a fact or a decision that a model of `models_of_other_contexts` holds and a model here holds again is a finding. `others_rely_on` are rules other activities leave to these operations: one that no longer keeps them is a finding, or `broken`.
- `no_model` are lines the maker put into no model, with the reason. That is right only for what this activity does not do while it runs, such as how the product is tested or improved by its makers. Any other line there is not kept. The other way round, a model that only holds such lines is `unasked`.

## `first`

Go through every line of `rule_lines` but those rightly in `no_model`.

- `kept`: for each line that is kept, the field or operation that keeps it, as `Model.member`, several with a comma.
- `findings`: every other line. Lines that break for one reason are one finding. `case`: the sequence that breaks the rule, with the operations by name. `needs`: the least that has to be held, handed over or rejected. All findings now: there is no second search.
- `from_elsewhere`: each thing a line uses that a flow of `other_flows` made: `what`, its `rules`, and in `at` the field or operation that takes it, as `Model.member`. Where nothing takes it, `at` is empty and it is a finding.
- `unasked`: what the model still says though the business does not ask for it, usually left from an earlier decision. Go through the types, fields, `params` and rejections of `classes` and the sentences of `reasons`: each speaks of something that a line of `rule_lines`, `rules_kept_elsewhere` or a step of `flows` speaks of, in whatever words. `at`: every place that does not (`Model.member`, or the model for a reason); `what`: the thing, in Korean, once for all its places. An id, a state, or a part that only makes a rule checkable is asked for, and so is everything that stands in `models_of_other_activities`: the same model serves them too.

`case` and `needs` are Korean, one or two short sentences.

```json
{"job": "", "kept": {"INV-04.1": "Loan.extend"}, "findings": [{"rules": ["INV-04.2"], "at": "Loan.extend", "case": "반납한 책에 extend()를 부르면 기한이 늘어난다", "needs": "status가 RETURNED이면 거절한다"}], "from_elsewhere": [{"rules": ["INV-04.3"], "what": "회원 등급", "at": "Loan.extend"}], "unasked": [{"at": "Loan.extend, Deposit", "what": "보증금"}]}
```

## `again`

`findings` are those still open, `left_last_time` what was missing after the last correction, `answers` what the maker says about them, `classes` the corrected model, `flows` those the findings touch. For each finding say whether its `case` can still happen. One with `wish` is what the user asked for: judge only whether each thing it asks of this `activity` is done, everywhere; what it asks of other activities is done by others and leaves nothing open here. To leave it open, copy into `not_done` the very words of it that are not done, and into `at` the models where. "Keep all rules" and "leave the rest" ask for no better model: they are not done only where the correction lost a rule or changed something else. One without rules and without `wish` is something that had to go. An answer that shows that the rules do not ask for it closes it too. For one that stays open, `why` says in one or two short Korean sentences what can still happen and the least that is missing, so that it can be put right at once. `broken`: a rule that the correction itself broke. `noticed`: any other rule you happen to see broken, that was so before. It is shown to the user and not corrected; do not search for it.

```json
{"job": "", "findings": [{"id": "F1", "closed": true, "why": "", "not_done": "", "at": ""}], "broken": [{"rules": ["INV-04.1"], "at": "Loan.extend", "case": "", "needs": ""}], "noticed": []}
```
