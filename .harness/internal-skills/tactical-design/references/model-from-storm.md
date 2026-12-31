<!-- 내부 workflow 전용. 사용자 공개 스킬로 등록하지 않는다. -->

# From the event storming result to a domain model

One activity at a time, in two steps. A model is what keeps rules that have to hold together. It is not a step, an event, an actor, a conversation or a table. Think each answer through and write it yourself: a script that turns the input into a reply only repeats the flows, and is sent back.

Do not read `event-storming.md`, the requirements or code for it. Read `CONTEXT.md` for the words, and a rule in `requirements.md` only when its line alone is unclear.

## Step 1: group the rules

The input has the rule lines and nothing else. Commands and events come after this step, so that the groups follow the rules.

- Put lines together that are decided by the same facts and protect the same thing. The lines of one rule id often belong to different groups: one says what is remembered, another how something sounds.
- `facts`: what has to be known to decide them, at most five. Rules that need other facts are another group.
- `breaks`: what goes wrong in the business when one of them holds and another does not. If nothing does, they are not one group.
- `kept_by`: `fact` when it can be checked by something known (confirmed, public, supported by evidence, already done, whose turn it is); `judged` when only a person or a language model can tell while speaking or acting (how it sounds, what is fair). Do not mix the two in one group: what may be told to whom is a fact even where the telling is judged.

```json
{"groups": [{"about": "대출 기한과 연장", "rules": ["INV-04.1", "INV-04.2"], "facts": ["반납 기한", "연장한 횟수"], "kept_by": "fact", "breaks": "이미 연장한 책이 또 연장된다"}]}
```

## Step 2: make the models

The input has your groups with their ids, and the flows with commands (`C`), events (`E`) and policies (`P`).

1. **Start with one model for each group of facts.** Join two only when two things happening at once, or one saved without the other, would break a rule; `why` names that case. When somebody, or the system a little later, can put it right, they stay two and an event carries the change over. Belonging to the same conversation, screen or session is no reason. A model takes three groups at most.
2. **Give a group to the one that knows its facts.** Try the other owner too: the one that would have to be told more is the wrong one. `instead` says what you tried.
3. **Keep it small.** An aggregate holds what its rules need and nothing it only shows. What is replaced as a whole and not followed over time is a value. What an actor looks at (`information`) becomes part of a model only when a rule is decided by it.
4. **What fits none.** A rule that needs facts of several models and belongs to none is a service without state. Look twice: a service that decides everything leaves the models empty. A `judged` group goes to the model that hands over what the judgement needs or checks its outcome.
5. **Operations.** One operation is one thing the model decides or changes, in its own words. Commands in several flows that need the same decision take the same operation. A command that only speaks, looks or prepares goes into `actor_steps`. A policy is an event and the operation it calls; it holds no rule of its own.
6. **Name last**, after what is kept, with the word the business uses. A name with Manager, Processor, Data, Session or the name of an actor says the group was not understood.
7. **Go through every flow with the models**, also where it is held up or fails and where the same request comes twice. Whatever a step needs and no model knows is missing.

```json
{"models": [
  {"name": "Loan", "korean": "대출", "kind": "aggregate", "purpose": "한 권을 빌리고 돌려주는 동안의 약속을 지킨다",
   "groups": [{"id": "G1"}, {"id": "G3", "why": "반납과 연장이 동시에 오면 돌려준 책이 연장된다"}],
   "identity": {"name": "loanId", "meaning": "대출 한 건"},
   "together": "연장 횟수와 반납 여부가 어긋나면 돌려준 책이 연장된다", "instead": "책이 맡으면 이용자의 연체를 알려 줘야 해서 규칙이 갈라진다",
   "states": ["빌림 → 연장됨: 연장이 받아들여질 때", "빌림 → 반납됨: 책을 돌려줄 때"],
   "holds": [{"name": "dueDate", "what": "반납 기한", "meaning": "연장과 연체를 판단한다"}],
   "refers": [{"model": "Reader", "why": "연체가 있으면 연장을 거절한다"}],
   "operations": [{"name": "extend", "takes": "연장 요청일", "gives": "늦춰진 기한 또는 거절 이유", "does": "연체와 횟수를 보고 기한을 늦춘다",
     "steps": ["C2", "C7"], "rules": ["INV-04.1", "INV-04.2"], "judged": [{"rules": ["INV-09.1"], "by": "사서", "how": "지난 연장 이유를 넘겨주고 판단 결과를 받는다"}]}]},
  {"name": "LoanPeriod", "korean": "대출 기간", "kind": "value", "purpose": "시작일과 기한의 짝", "part_of": "Loan", "holds": [{"name": "days", "what": "일수", "meaning": "기한을 정한다"}], "operations": []}
 ],
 "reactions": [{"policy": "P1", "calls": "Loan.extend"}],
 "actor_steps": [{"step": "C5", "why": "이용자가 책을 둘러볼 뿐 지킬 규칙이 없다"}]}
```

- `kind`: `aggregate`, `entity` or `value` (with `part_of`; a value that belongs to no aggregate has `used_by`), `service` (with `why`), `outside` (a model of another context this activity asks; only what it asks).
- A line stands in `rules` or in `judged`, never in both. A choice of an actor that a later step depends on is taken by an operation, since a model has to remember it.
- Every group goes to one model, and each of its lines to the operations of that model that need it. Every command is taken by an operation or listed in `actor_steps`. The events of a command belong to the operation that takes it; only when two operations share a command, `events` of each says which it makes.
- A model in `models_of_other_activities` is the same model here: use its `name` and `kind` and give only what this activity adds.
- `present_model` is what was kept before: change what the user asks for, and leave the rest. When the change is about what belongs together, correct `groups` first and send them again as in step 1.
- Values are Korean and short, one fact each; names are English. No field types, storage, calls between services or technology.
