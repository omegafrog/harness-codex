// The interview before the discussion: what only the user can say. It walks through what the person using the service goes through, from the
// first step to the last, so that a part nobody thought of is seen; the answers become the intent and the parts the roles discuss.
import { INTENT_KINDS, INTENT_QUESTION, MOMENT_STATES, confirmIntent, intentConfirmed, interviewOpen } from './discussion.mjs';
import { QUESTION_LINE_LIMIT, questionContextProblems, stakeholderQuestionProblems } from '../workflow/questions.mjs';

export const INTERVIEW_LIMIT = 3; // questions the user gets at once
const squash = (value) => String(value ?? '').replace(/\s+/g, ' ').trim();
const list = (value) => (Array.isArray(value) ? value : []);
const line = (value) => { const text = squash(value); return text.length > QUESTION_LINE_LIMIT ? `${text.slice(0, QUESTION_LINE_LIMIT - 1)}…` : text; };
const full = (executionId, id) => (id === 'feedback' ? `${executionId}:feedback` : squash(id));

// The first confirmation of an intent, and every new goal, comes out of an interview. An instruction that only adds a condition needs none.
export const interviewOwed = (ledger, changes) => interviewOpen(ledger) ? !ledger.interview.summary
  : !ledger.interview && !intentConfirmed(ledger) && !ledger.confirmed || list(changes).some((item) => item?.kind === 'goal' && !ledger.intent.items.some((known) => known.id === item.id));
export const INTERVIEW_FIRST = 'What only the user can say is asked first: run `interview` (discussion rules, section 0b). It ends with a question that confirms the whole; `confirm` takes the answer to that.';

const wordsOf = (ledger) => [ledger.request, ...list(ledger.intent?.answers).map((item) => item.words), ...list(ledger.interview?.answers).map((item) => item.words)].map(squash);
const itemsNow = (ledger) => { const drafts = ledger.interview.items; return [...ledger.intent.items.filter((item) => !drafts.some((draft) => draft.id === item.id)), ...drafts]; };
// What the interview still has to find out.
export function interviewGaps(ledger) {
  return [...ledger.interview.moments.filter((item) => item.state === 'open').map((item) => ({ about: item.id, name: item.name })), ...itemsNow(ledger).filter((item) => item.unknown).map((item) => ({ about: item.id, name: item.text }))];
}

const momentLine = (item) => `${item.id} ${item.name}: ${MOMENT_STATES[item.state]}${item.text ? ` — ${item.text}` : ''}`;
export const interviewLines = (ledger) => [...ledger.interview.moments.map(momentLine), ...ledger.interview.items.map((item) => `${item.id} ${INTENT_KINDS[item.kind]}: ${item.text}`)];

function asQuestion(ledger, question, id, first) {
  const { moments } = ledger.interview, moment = moments.find((item) => item.id === question.about), at = moments.indexOf(moment);
  const place = moment ? `이야기하는 자리: ${[moments[at - 1]?.name, `[${moment.name}]`, moments[at + 1]?.name].filter(Boolean).join(' → ')}` : `채울 것: ${itemsNow(ledger).find((item) => item.id === question.about)?.text ?? question.about}`;
  return {
    question_id: id, title: squash(question.title), context: { settled_rules: [line(place), ...list(moment?.settled).slice(0, 2).map((rule) => line(`지금 규칙 ${rule.rule}: ${rule.text}`))], why_now: line(`${squash(question.why)}${first ? ' ("그만"이라고 답하면 질문을 끝냅니다)' : ''}`) },
    options: list(question.options).map((option) => ({ id: option?.id, label: option?.label, consequence: option?.effect, effect: option?.effect, example: option?.example, evidence: [], excludes: [], scope_effect: 'within' })),
    recommended_option_id: question.recommended_option_id, rationale: line(question.rationale), decision_kind: null,
  };
}

function summary(ledger, id) {
  const said = [...itemsNow(ledger).map((item) => `${INTENT_KINDS[item.kind]}: ${item.text}${item.measure ? ` (확인: ${item.measure})` : ''}`), ...ledger.interview.moments.map((item) => `${item.name}: ${MOMENT_STATES[item.state]}${item.text ? ` — ${item.text}` : ''}`)];
  const common = { evidence: [], excludes: [], scope_effect: 'within' }, changed = ledger.interview.moments.filter((item) => item.state === 'change');
  return { question_id: id, title: `${INTENT_QUESTION}: 인터뷰에서 정리한 내용이 맞나요?`, context: { settled_rules: changed.slice(0, 3).map((item) => line(`${item.name}: ${item.text}`)).concat(changed.length ? [] : ['바꾸기로 한 자리가 없습니다.']), why_now: '맞다고 하시면 네 역할이 이 내용으로 방법을 토의합니다.' }, options: [
    { id: 'confirm', label: '맞음', consequence: said.join('\n'), effect: '네 역할의 토의를 시작합니다.', example: `"${changed[0]?.name ?? itemsNow(ledger)[0].text}"부터 방법을 토의합니다.`, ...common },
    { id: 'revise', label: '고칠 내용이 있음', consequence: '토의를 시작하지 않고 말씀하신 곳을 고칩니다.', effect: '고친 뒤에 토의를 시작합니다.', example: '빠진 자리나 틀린 문장을 적습니다.', ...common },
  ], recommended_option_id: 'confirm', rationale: '말씀하신 내용만 적었습니다.', decision_kind: null };
}

// `input`: {moments, items, handled, questions, stopped}. `inputs`: the user's words this execution received, [{input, words}].
// Everything wrong is said at once. Returns the changed ledger and the questions for the user.
export function takeInterview(before, input, { executionId, inputs = [], sources = [], rules = null }) {
  const ledger = structuredClone(before), problems = [];
  // A finished interview stays as it was; what the user brings later starts the next one from the moments already known.
  if (!interviewOpen(ledger)) ledger.interview = { moments: list(ledger.interview?.moments), items: [], answers: [], asked: [], rounds: 0 };
  const talk = ledger.interview, first = !talk.moments.length;
  const fresh = inputs.map((item) => ({ input: full(executionId, item.input), words: item.words })).filter((item) => !talk.answers.some((known) => known.input === item.input && known.words === item.words));
  const handled = list(input?.handled).map((item) => ({ ...item, input: full(executionId, item?.input) }));
  // What the interview wrote down wrongly goes when the user says so; what they confirmed before is changed with `withdrawn` only.
  const removed = list(input?.remove);
  for (const id of removed) if (!talk.items.some((item) => item.id === id) && !talk.moments.some((item) => item.id === id)) problems.push(`remove ${id}: only items and moments this interview wrote can be removed: ${[...talk.items, ...talk.moments].map((item) => item.id).join(', ')}`);
  if (removed.length && !fresh.length) problems.push('remove needs an answer or instruction of the user in this execution');
  talk.items = talk.items.filter((item) => !removed.includes(item.id)); talk.moments = talk.moments.filter((item) => !removed.includes(item.id));
  const touched = new Set([...removed, ...[...list(input?.moments), ...list(input?.items)].map((item) => item?.id)]);
  // An answer the user says they never gave is not kept: the roles would read it as the user's words.
  const wrong = handled.filter((item) => item.wrong === true).map((item) => item.input);
  if (wrong.length && !fresh.some((item) => !wrong.includes(item.input))) problems.push('wrong marks an answer that the user took back, so another answer or instruction of this execution must say so');
  talk.answers = talk.answers.filter((item) => !wrong.includes(item.input));
  for (const { input: id, words } of fresh.filter((item) => !wrong.includes(item.input))) {
    const entry = handled.find((item) => item.input === id), into = list(entry?.into);
    if (!into.length && !squash(entry?.why)) problems.push(`handled needs {"input": "${id}", "into": [ids of the moments and items it went into]}, or "why" when it changes nothing. The user said: ${words}`);
    else if (into.some((item) => !touched.has(item))) problems.push(`handled ${id}: ${into.filter((item) => !touched.has(item)).join(', ')} is not among the moments and items of this input`);
    talk.answers = [...talk.answers.filter((item) => item.input !== id), { input: id, asked: talk.asked.find((item) => item.question_id === id)?.title ?? null, words, into: into.length ? into : squash(entry?.why) }];
  }
  const said = wordsOf(ledger), known = new Set(['request', ...talk.answers.map((item) => item.input), ...sources.map((id) => full(executionId, id)), ...list(ledger.intent.answers).map((item) => item.input)]);
  for (const item of list(input?.moments)) {
    const old = talk.moments.find((entry) => entry.id === item?.id), next = { ...old, ...item, source: item?.source ? full(executionId, item.source) : old?.source ?? null };
    if (!/^M-\d{2}$/.test(next.id ?? '') || !squash(next.name)) { problems.push(`moment ${item?.id}: id M-nn and a name are required`); continue; }
    if (!MOMENT_STATES[next.state]) problems.push(`${next.id}: state must be one of ${Object.keys(MOMENT_STATES).join(', ')}`);
    if (next.state !== 'open' && !squash(next.text)) problems.push(`${next.id}: text says ${next.state === 'change' ? 'what the user wants there' : next.state === 'keep' ? 'how it works today' : 'why it is left out'}`);
    const rule = list(next.settled).some((entry) => squash(entry?.rule) && squash(entry?.text));
    if (['change', 'out'].includes(next.state) && !known.has(next.source)) problems.push(`${next.id}: only the user says that something changes or is left out. source must be where they said it: ${[...known].join(', ')}; otherwise the state is open and you ask`);
    if (next.state === 'keep' && !rule && !known.has(next.source)) problems.push(`${next.id}: keep needs a rule in settled that says how it works, or source: where the user said it stays`);
    if (old) Object.assign(old, next); else talk.moments.push(next);
  }
  // What the documents say about a moment is part of asking about it: the user hears where their wish and the present rule differ.
  if (rules) for (const item of talk.moments.filter((entry) => ['open', 'change'].includes(entry.state))) {
    const lost = list(item.settled).filter((entry) => !rules.some((text) => text.includes(squash(entry?.rule)) && squash(entry?.rule)));
    if (lost.length) problems.push(`${item.id}: settled names ${lost.map((entry) => entry?.rule).join(', ')}, which is in none of the chosen documents`);
    if (!list(item.settled).length && !squash(item.no_rule)) problems.push(`${item.id} ${item.name}: settled needs the goals or rules of the chosen documents that say how it works today, or no_rule: what you looked for and did not find (\`interview\` with only {"specs": []} prints them)`);
  }
  const order = list(input?.order);
  if (order.length && talk.moments.some((item) => !order.includes(item.id))) problems.push(`order names every moment: ${talk.moments.map((item) => item.id).join(', ')}`);
  else if (order.length) talk.moments.sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id));
  if (first && talk.moments.length < 3) problems.push('moments: walk through what the person using the service goes through, from the first step to the last, at least 3, also the ones the request says nothing about');
  for (const item of list(input?.items)) {
    const old = itemsNow(ledger).find((entry) => entry.id === item?.id), next = { ...item, kind: item?.kind ?? old?.kind, source: item?.source ? full(executionId, item.source) : null };
    if (!/^INT-\d{2,}$/.test(next.id ?? '') || !INTENT_KINDS[next.kind] || !squash(next.text)) { problems.push(`item ${item?.id}: id INT-nn, kind (${Object.keys(INTENT_KINDS).join(', ')}) and text are required`); continue; }
    if (!next.unknown && !known.has(next.source)) problems.push(`${next.id}: source must be where the user said it: ${[...known].join(', ')}`);
    if (next.kind === 'goal' && !next.unknown && !(squash(next.measure) && [next.measure_quote, next.measure].some((quote) => squash(quote) && said.some((words) => words.includes(squash(quote)))))) problems.push(`${next.id}: measure says how the user sees that the goal is reached, and measure_quote copies the words they said it in; until they said it, "unknown": true and ask`);
    const agreed = list(ledger.confirmed?.items ?? (intentConfirmed(ledger) ? ledger.intent.items : [])).find((entry) => entry.id === next.id && !entry.unknown);
    if (agreed && squash(agreed.text) !== squash(next.text) && !squash(next.withdrawn)) problems.push(`${next.id} is confirmed: "${agreed.text}". Something new is a new item; change this one only with "withdrawn": the words in which the user took it back`);
    talk.items = [...talk.items.filter((entry) => entry.id !== next.id), next];
  }
  const stopped = squash(input?.stopped);
  if (stopped && !fresh.some((item) => squash(item.words).includes(stopped))) problems.push('stopped copies the words of this execution in which the user ended the questions');
  if (stopped) talk.stopped = stopped;
  const questions = list(input?.questions), gaps = interviewGaps(ledger), goal = gaps.filter(({ about }) => itemsNow(ledger).some((item) => item.id === about));
  const asked = new Set();
  // How the user sees that it worked depends on no other answer: kept for last, it costs them a round of its own.
  const unasked = goal.filter(({ about }) => itemsNow(ledger).find((item) => item.id === about)?.kind === 'goal' && !questions.some((question) => question?.about === about));
  if (questions.length && unasked.length && questions.some((question) => !goal.some(({ about }) => about === question?.about))) problems.push(`ask in this batch how the user would see that the goal is reached (about ${unasked.map(({ about }) => about).join(', ')}): it depends on no other answer. When that makes more than ${INTERVIEW_LIMIT}, the least weighty moment waits`);
  const goals = itemsNow(ledger).filter((item) => item.kind === 'goal').map((item) => item.id), aimless = talk.asked.length ? [] : talk.moments.filter((item) => questions.some((question) => question?.about === item.id) && !goals.includes(item.goal));
  if (aimless.length) problems.push(`${aimless.map((item) => item.id).join(', ')}: goal names the goal it serves${goals.length ? ` (${goals.join(', ')})` : ''}. When the request brings a new one, write it as an item now, "unknown": true until the user said how they see it is reached`);
  if (questions.length > INTERVIEW_LIMIT) problems.push(`at most ${INTERVIEW_LIMIT} questions at once: those whose answers do not change each other`);
  for (const question of questions) {
    if (!gaps.some((gap) => gap.about === question?.about) || asked.has(question.about)) problems.push(`question "${question?.title}": about names one open moment or unknown item, each once: ${gaps.map((gap) => gap.about).join(', ') || 'none is open'}`);
    asked.add(question?.about);
    if (talk.asked.some((item) => squash(item.title) === squash(question?.title))) problems.push(`question "${question?.title}" was asked before; go on from the answer`);
    if (!squash(question?.why)) problems.push(`question "${question?.title}": why says what depends on the answer`);
    if (list(question?.options).length < 2 || list(question?.options).length > 4 || !list(question?.options).some((option) => option?.id === question.recommended_option_id)) problems.push(`question "${question?.title}": 2 to 4 options (id, label, effect, example) that show the user what an answer can be, and recommended_option_id with rationale`);
  }
  if (!questions.length && !stopped && gaps.length) problems.push(`still open: ${gaps.map((gap) => `${gap.about} ${gap.name}`).join('; ')}. Ask about them, or record what the user or a rule already says`);
  if (!questions.length && stopped && goal.length) problems.push(`the user ended the questions, but the discussion cannot start without ${goal.map((gap) => `${gap.about} ${gap.name}`).join('; ')}: ask only this, once. For anything but a goal, write instead that the user sets none, with the answer that ended the questions as source`);
  const made = questions.length ? questions.map((question, index) => asQuestion(ledger, question, `${executionId}:${index + 1}`, index === 0)) : problems.length ? [] : [summary(ledger, `${executionId}:1`)];
  if (questions.length) for (const question of made) problems.push(...[...questionContextProblems(question), ...stakeholderQuestionProblems(question)].map((problem) => `question "${question.title}": ${problem}`));
  if (problems.length) throw new Error(problems.join('\n'));
  talk.rounds += 1;
  talk.asked.push(...made.map((question, index) => ({ question_id: question.question_id, title: question.title, about: questions[index]?.about ?? null })));
  if (questions.length) delete talk.summary; else talk.summary = made[0].question_id;
  return { ledger, questions: made, output: { asked: made.map((item) => item.title), rounds: talk.rounds, open: gaps, next: 'return action_required / USER_DECISION_REQUIRED with an empty `questions` list; the runner adds these questions' } };
}

// The user confirmed the summary: what the interview found becomes the intent, and every moment that changes a part the roles discuss.
export function confirmInterview(ledger, input, { inputs = [], sources = null, restart = false } = {}) {
  if (!interviewOpen(ledger)) return confirmIntent(ledger, input, { inputs, sources, restart });
  const talk = ledger.interview, words = talk.answers.map(({ input: id, words: text }) => ({ input: id, words: text }));
  if (input?.source !== talk.summary) throw new Error(`source is the question that confirms the interview: ${talk.summary}. When the user said something else instead, record it with \`interview\``);
  const own = list(input?.changes), changes = [...talk.items.filter((item) => !own.some((change) => change?.id === item.id)), ...own];
  const goal = [...itemsNow(ledger), ...own].filter((item) => item.kind === 'goal').at(-1).id;
  const parts = talk.moments.filter((item) => item.state === 'change' && !ledger.ideas.some((idea) => idea.moment === item.id && idea.quote === item.text))
    .map((item) => ({ name: item.name, quote: item.text, source: item.source, excerpt: item.text, offered: false, settled: list(item.settled), goal: list(item.goal ? [item.goal] : [goal])[0], moment: item.id }));
  const base = { ...ledger, intent: { ...ledger.intent, answers: [...list(ledger.intent.answers), ...words] } };
  const done = confirmIntent(base, { ...input, changes, ideas: [...parts, ...list(input?.ideas)], ...(parts.length ? {} : { no_new_part: input?.no_new_part ?? 'the user changes no part' }) }, { inputs, sources, restart: true });
  const kept = list(done.intent.answers);
  return { ...done, interview_specs: undefined, interview_rules_shown: undefined, intent: { ...done.intent, answers: [...words.filter((item) => !kept.some((entry) => entry.input === item.input)), ...kept] }, ...(intentConfirmed(done) ? { interview: { ...talk, confirmed_by: input.source } } : {}) };
}
