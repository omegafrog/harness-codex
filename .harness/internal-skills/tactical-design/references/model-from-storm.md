<!-- 내부 workflow 전용. 사용자 공개 스킬로 등록하지 않는다. -->

# From the event storming result to a domain model

One activity at a time. The input file holds all there is to place: `rule_lines` (each with an id), and the flows with their commands (`C`), events (`E`) and policies (`P`). Do not read `event-storming.md`, the requirements or code for it; read `CONTEXT.md` for the words, and a rule in `requirements.md` only when its line alone is unclear.

A model is what keeps rules that have to hold together. It is not a step, an event, an actor or a table. Work in this order, and give names only at step 6.

1. **Group the rules.** Take the rule lines, not the steps. Put lines that need the same facts to be decided next to each other. The same line stands at many steps; it is one line.
2. **Ask of every group what must be true at the same moment.** If two rules can be broken by two things happening at once, or by one being saved without the other, they belong to one aggregate. If somebody else, or the system a little later, can put it right, they are two, and an event carries the change over.
3. **Give a rule to the one that knows what it needs.** Look at the group that already holds the facts of the rule. Try the other owner too: which of the two would have to be told more? That one is the wrong owner; `instead` says what you tried.
4. **Keep it small.** An aggregate holds what its rules need to be decided and nothing it only shows. What can be replaced as a whole and is not followed over time is a value. What the actor looks at (`information`) is something to read; it becomes part of a model only when a rule is decided by it.
5. **Sort what is left.**
   - A rule that needs facts of several models and belongs to none is a service without state. Look twice: a service that decides everything leaves the models empty.
   - A rule nothing can enforce, because a person or a language model judges it while speaking or acting (how a description sounds, what is fair), is `judged`: it stays at the operation that hands over what the judgement needs, or checks its outcome, and `how` says which. Whatever can be checked by facts is not `judged`: whether something is confirmed, public, supported by evidence or already done is a fact.
   - A policy is an event and the operation it calls. It holds no rule of its own.
   - A command no model has to know of (somebody only says or looks at something) goes into `actor_steps`. If a rule decides whether it may happen, a model takes it.
6. **Name.** Now name each group after what it keeps, with the word the business uses. A name with Manager, Processor, Data or the name of an actor says the group was not understood.
7. **Go through one flow with the models**, from the first command to the last event, also where it is held up or fails and where the same request comes twice. Whatever a step needs and no model knows is missing.

## The reply

```json
{"models": [
  {"name": "Loan", "korean": "대출", "kind": "aggregate", "purpose": "한 권을 빌리고 돌려주는 동안의 약속을 지킨다",
   "identity": {"name": "loanId", "meaning": "대출 한 건"},
   "together": "연장 횟수와 반납 여부가 어긋나면 돌려준 책이 연장된다", "instead": "책이 맡으면 이용자의 연체를 알려 줘야 해서 규칙이 갈라진다",
   "states": ["빌림 → 연장됨: 연장이 받아들여질 때", "빌림 → 반납됨: 책을 돌려줄 때"],
   "holds": [{"name": "dueDate", "what": "반납 기한", "meaning": "연장과 연체를 판단한다"}],
   "refers": [{"model": "Reader", "why": "연체가 있으면 연장을 거절한다"}],
   "operations": [{"name": "extend", "takes": "연장 요청일", "gives": "연장됨 또는 거절 이유", "does": "반납 기한을 늦춘다",
     "steps": ["C2"], "rules": ["INV-04.1", "INV-04.2"], "judged": [{"rules": ["INV-09.1"], "by": "사서", "how": "연장 이유를 넘겨주고 판단 결과를 받는다"}]}]},
  {"name": "LoanPeriod", "korean": "대출 기간", "kind": "value", "purpose": "시작일과 기한의 짝", "part_of": "Loan", "holds": [{"name": "days", "what": "일수", "meaning": "기한을 정한다"}], "operations": []}
 ],
 "reactions": [{"policy": "P1", "calls": "Loan.extend"}],
 "actor_steps": [{"step": "C5", "why": "이용자가 책을 둘러볼 뿐 지킬 규칙이 없다"}]}
```

- `kind`: `aggregate`, `entity` or `value` (with `part_of`; a value that belongs to no aggregate has `used_by`), `service` (with `why`), `outside` (a model of another context this activity asks; only what it asks).
- Every rule line is kept by exactly one model, in as many of its operations as need it. Every command is taken by an operation or listed in `actor_steps`. The events of a command belong to the operation that takes it; only when two operations share a command, `events` of each says which it makes.
- A model in `models_of_other_activities` is the same model here: use its `name` and `kind` and give only what this activity adds.
- `present_model` is what was kept before: change what the user or the input asks for, and leave the rest.
- Values are Korean and short, one fact each; names are English. No field types, storage, calls between services or technology.
