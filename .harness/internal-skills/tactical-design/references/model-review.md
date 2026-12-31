<!-- 내부 workflow 전용. 사용자 공개 스킬로 등록하지 않는다. -->

# Does the model keep the rules?

You did not make this model. `classes` is all of it: fields, operations with what they take, give and reject, and how states move. `rule_lines` are the rules of the business, `flows` what happens. `placed` says where the maker put each rule; that is a claim, not a proof.

A rule is kept when the model as written cannot get into a state, or give a result, that breaks it. Play the flows through the classes, also twice, late, in the wrong order, after a failure and with two players at once, and look for a sequence of calls that breaks a rule.

- A fact that a rule depends on is held by a model or read from an object handed over. A Boolean that only repeats the word of the caller keeps nothing.
- An object that an operation of `classes` makes, or that is read from a record, is taken as true: that somebody could hand over a false one is no finding. That an operation does not ask for the object it depends on is one.
- Telling the player, searching and starting the next step are done by the program that calls the model. It is enough that the model gives back what has to be told, searched or done next.
- An order (first shown, then chosen; first settled, then ended) is kept by a state or a rejection. When it runs across two models, something in the second one asks for what the first one made.
- What must not change or get lost has no operation that changes or drops it.
- A rule that a person or a language model judges is kept when the operation hands over what the judgement needs, or checks what came out.
- Judge only this. Names, style, storage, technology, screens, and other ways to cut the model are no finding. A rule of `rules_kept_elsewhere` is kept elsewhere.

## `first`

Go through every line of `rule_lines`.

- `kept`: for each line that is kept, the field or operation that keeps it, as `Model.member`, several with a comma.
- `findings`: every other line. Lines that break for one reason are one finding. `case`: the sequence that breaks the rule, with the operations by name. `needs`: the least that has to be held, handed over or rejected. All findings now: there is no second search.

`case` and `needs` are Korean, one or two short sentences.

```json
{"job": "", "kept": {"INV-04.1": "Loan.extend"}, "findings": [{"rules": ["INV-04.2"], "at": "Loan.extend", "case": "반납한 책에 extend()를 부르면 기한이 늘어난다", "needs": "status가 RETURNED이면 거절한다"}]}
```

## `again`

`findings` are those of the first look, `answers` what the maker says about them, `classes` the corrected model. For each finding say whether its `case` can still happen. An answer that shows that the rules do not ask for it closes it too. Raise another point only in `broken`: a rule that the correction itself broke.

```json
{"job": "", "findings": [{"id": "F1", "closed": true, "why": ""}], "broken": [{"rules": ["INV-04.1"], "at": "Loan.extend", "case": "", "needs": ""}]}
```
