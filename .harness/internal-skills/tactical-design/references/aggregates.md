<!-- 내부 workflow 전용. 사용자 공개 스킬로 등록하지 않는다. -->

# From the models to aggregates

An aggregate is what is saved as one, so that no rule is ever seen broken. Everything else may be saved on its own and follow. `classes` are the models of one context, `keeps` the rules each operation keeps, `commands` who asks for what, which operations take it and what happens, `after_events` what runs by itself afterwards. `touch_several_aggregates` are commands that now change more than one. Return one object with `job` and what your task asks for. Texts are Korean, one or two short sentences; names are those of the input.

- **Only a true rule joins.** Two things are one aggregate when a rule has to hold between them at every moment, so that saving one without the other, or two people changing them at once, breaks it. Belonging to the same conversation, screen, activity or flow is no reason, nor is being used one after the other.
- **Small is right.** What a rule does not need at the same moment is an aggregate of its own, named by its id. Large ones make people who do different things wait for each other.
- **One command changes one aggregate.** What has to follow in another is started by an event and saved later. Ask whose job it is: what the one who gives the command has to see done belongs to the same save; what the system can put right a moment later does not.
- **An aggregate remembers.** It has an id, lives longer than one command, and a later command is decided by what it holds. What only computes, compares or composes an answer out of what it is given is a service, also when it has a field for its last result. What is made once and never changes is a value, or an entity of the aggregate that keeps it.

## `make`

Go through every model of `classes` that is an aggregate now, then through `touch_several_aggregates`, then look for an aggregate that holds things no rule ties together.

```json
{"job": "", "aggregates": [
  {"name": "Loan", "holds": ["Extension"], "together": [{"rules": ["INV-04.1", "INV-04.2"], "why": "반납과 연장이 따로 저장되면 돌려준 책이 연장된다"}], "at_once": "이용자와 사서가 같은 대출을 동시에 바꿀 수 있다. 먼저 저장된 쪽이 남고 뒤쪽은 다시 읽고 판단한다", "refers": [{"name": "Reader", "why": "연체 여부를 확인한다"}]},
  {"name": "LoanNotice", "korean": "대출 알림", "takes": ["Loan.notices", "Loan.notify"], "together": [{"rules": ["INV-07.1"], "why": "보낸 알림과 횟수가 어긋나면 같은 알림을 또 보낸다"}], "at_once": "한 번에 하나만 보낸다"}],
 "others": [{"name": "LoanPeriodCheck", "becomes": "service", "why": "받은 기간을 비교만 하고 다음 커맨드가 쓸 것을 기억하지 않는다"}],
 "between": [{"from": "Loan.giveBack", "to": "Shelf.receive", "when": "later", "rules": [], "meanwhile": "책장은 잠시 비어 보인다. 실패하면 사서에게 알리고 다시 시도한다"}]}
```

- Every aggregate of now stands once: as `name`, in `holds` of the one it joins, or in `others`. `holds`: models that become part of this one. `takes`: only for a new one, the fields and operations it takes out of others. Services and values that stay as they are, are not listed.
- `together`: rules this aggregate itself keeps (`keeps`), with what would be seen broken. Each aggregate that joins has an entry where a rule of it stands with a rule of the rest.
- `others`: `becomes` is `service`, `value` or `entity` (with `of`). Before you make one a service, look who needs later what it holds: that has to have a home.
- `between`: each command that still changes several aggregates, and what follows by an event where it matters. `same` only when a rule in `rules` asks for both at once; then say in `meanwhile` why they are still two. `later`: what is seen meanwhile and what happens when the second fails, as the rules say; invent none.

## `change`

`decision` is there. Put right what `findings` name, a `wish` of the user first, and leave the rest. Take the smallest remedy that keeps the rule, in this order, and never a larger one because it is surer:

1. The two stay apart, and the one that acts looks at the newest state of the other when it acts, or takes back what came too late: an entry in `between`, `later`. This is enough for a stop, an end, a limit or a notice that others learn of a moment later: what was already under way may finish, unless a rule says that even this must not happen.
2. Only the field and the operation the rule needs move to the other (`takes`), or one of two joined ones goes out again.
3. The two join, when a rule is broken for good in between and nothing puts it right. Only these two: whoever else was with them stays apart.

Return only what changes; an entry you give replaces the one of that name (of `between`: with those two ends), `removed` are names, or `"A.x → B.y"`, of entries that go:

```json
{"job": "", "changed": {"aggregates": [], "others": [], "between": []}, "removed": [], "answers": [{"finding": "F1", "how": ""}]}
```

## `review`

You did not make `decision`. Look for a rule it lets be broken or a boundary no rule asks for, with the case:

- Two aggregates saved one after the other, and between the two saves, or when the second fails, somebody sees or does what a rule forbids.
- Two people, or one twice, change different aggregates at once and a rule between them breaks.
- `later` where a rule wants it at once; `same` or a join where no rule does, so that people who do different things wait for each other.
- Something became a service or a value, and a later command needs what it held: nobody remembers it.

What the models do inside one aggregate was looked at before, and names and style are no finding. Without a rule in `rules` there is no finding. Before you write one down, ask whether the case does harm a rule forbids, or only that somebody learns of it a moment later; the second is no finding. `needs` says what has to hold, not which aggregates to join. All of them now: there is no second search.

```json
{"job": "", "findings": [{"rules": ["INV-04.2"], "at": "Loan, Extension", "case": "", "needs": ""}]}
```

With `findings` in the input you look again: say of each whether its case can still happen, and in `broken` only what the change itself broke.

```json
{"job": "", "findings": [{"id": "F1", "closed": false, "why": ""}], "broken": []}
```
