// The questions about the issues come from the ledger. The facilitator only says which option it recommends and why, so a title, an
// option or a position is never retyped, and the runner puts the questions into the submission itself.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { CLASSES, ROLES, ROLE_IDS, STANCES, classifyIssue, finalPosition, openRounds, opinionsOn, questionPlan } from './discussion.mjs';
import { QUESTION_LINE_LIMIT, questionContextProblems } from '../workflow/questions.mjs';

export const QUESTIONS_FILE = 'issue-questions.json';
const line = (value) => { const text = String(value ?? '').replace(/\s+/g, ' ').trim(); return text.length > QUESTION_LINE_LIMIT ? `${text.slice(0, QUESTION_LINE_LIMIT - 1)}…` : text; };
const list = (value) => (Array.isArray(value) ? value : []);
const issueOf = (ledger, id) => ledger.issues.find((issue) => issue.issue_id === id);

function rulesFor(ledger, issues) {
  const intents = ledger.intent.items.filter((item) => issues.some((issue) => issue.intent_ids.includes(item.id)));
  const rules = list(ledger.ideas).flatMap((idea) => idea.settled).filter((rule) => issues.some((issue) => list(issue.changes).includes(rule.rule)));
  const found = [...rules.map((rule) => `${rule.rule}: ${rule.text}`), ...intents.map((item) => `${item.id}: ${item.text}`)];
  return [...new Set(found)].slice(0, 3).map(line);
}

// Who raised it: the authors of its proposals, else the roles that spoke on its ideas.
function raisedBy(ledger, issues) {
  const authors = new Set(issues.flatMap((issue) => [...issue.proposals.map((id) => id.replace(/-\d+$/, '')), ...(issue.proposals.length ? [] : list(issue.ideas).flatMap((id) => opinionsOn(ledger, id).map((item) => item.role)))]));
  return ROLE_IDS.filter((id) => authors.has(id)).map((id) => `${ROLES[id].name}(${id})`).join(', ') || '요청 해석(에이전트)';
}

const question = (id, title, context, options, recommended, rationale) => ({ question_id: id, title, context, options, recommended_option_id: recommended, rationale: line(rationale), decision_kind: null });

function issueQuestion(ledger, issue, recommend, id) {
  const positions = ROLE_IDS.map((role) => ({ role, position: finalPosition(ledger, role, issue.issue_id) })).filter(({ position }) => position && position.stance !== 'none');
  const options = issue.options.map((option) => {
    const about = positions.filter(({ position }) => position.option_id === option.option_id || position.stance === 'reject' && !position.option_id);
    return {
      id: option.option_id, label: `${option.keeps ? '지금 그대로: ' : ''}${option.label}`,
      consequence: [option.statement, `비용: ${option.cost}`, `위험: ${option.risk}`, ...about.map(({ role, position }) => `${ROLES[role].name} ${STANCES[position.stance]}: ${position.reason}${position.release ? ` (받아들일 조건: ${position.release})` : ''}${position.mandatory ? ` (필수 표준: ${position.mandatory.name} ${position.mandatory.clause} ${position.mandatory.url})` : ''}`)].join('\n'),
      effect: line(option.gain === '-' ? option.statement : option.gain), example: line(option.example), evidence: [], excludes: [], scope_effect: 'within',
    };
  });
  const stood = positions.map(({ role, position }) => `${ROLES[role].name} ${STANCES[position.stance]}${position.option_id ? ` ${position.option_id}` : ''}`).join(', ');
  return question(id, `[제안: ${raisedBy(ledger, [issue])}] ${issue.issue_id} ${issue.name}: ${issue.question}`, { settled_rules: rulesFor(ledger, [issue]), why_now: line(`${CLASSES[classifyIssue(ledger, issue)]}${stood ? ` — ${stood}` : ''}`) }, options, recommend?.option_id, recommend?.why);
}

function bundleQuestion(ledger, issues, why, id) {
  const agreed = issues.map((issue) => ({ issue, option: issue.options.find((o) => o.option_id === ROLE_IDS.map((role) => finalPosition(ledger, role, issue.issue_id)).find((p) => p && p.stance !== 'none')?.option_id) }));
  const names = issues.map((issue) => `${issue.issue_id} ${issue.name}`).join(' · ');
  const common = { evidence: [], excludes: [], scope_effect: 'within' };
  return question(id, `[제안: ${raisedBy(ledger, issues)}] ${names}`, { settled_rules: rulesFor(ledger, issues), why_now: '역할들의 의견이 같은 쟁점입니다. 결정은 요청자가 합니다.' }, [
    { id: 'approve_all', label: '전부 승인', consequence: agreed.map(({ issue, option }) => `${issue.issue_id} ${issue.name}: ${option.label} — ${option.statement}`).join('\n'), effect: `쟁점 ${issues.length}개를 역할들이 합의한 안으로 정합니다.`, example: line(agreed[0].option.example), ...common },
    { id: 'ask_individually', label: '항목별로 다시 묻기', consequence: '승인하지 않고 쟁점마다 선택지를 따로 고릅니다.', effect: '쟁점마다 다른 선택지를 고를 수 있습니다.', example: line(`${issues[0].issue_id}만 다른 안으로 고릅니다.`), ...common },
  ], 'approve_all', why);
}

// `input`: {recommend: [{issue_id, option_id, why}], bundle_why, individually}
export function issueQuestions(ledger, input, executionId) {
  const missing = openRounds(ledger);
  if (missing.length) throw new Error(`The discussion is not finished: ${missing.join('; ')}`);
  const plan = questionPlan(ledger);
  const together = input?.individually === true || plan.bundle.length < 2 ? [] : plan.bundle.map((item) => issueOf(ledger, item.issue_id));
  const alone = ledger.issues.filter((issue) => !issue.decision && !together.includes(issue));
  const problems = [];
  for (const issue of alone) {
    const found = list(input?.recommend).find((item) => item?.issue_id === issue.issue_id);
    if (!issue.options.some((option) => option.option_id === found?.option_id) || !found?.why?.trim()) problems.push(`recommend for ${issue.issue_id}: {"issue_id", "option_id" (${issue.options.map((option) => option.option_id).join(', ')}), "why" from the confirmed intent}`);
  }
  if (together.length && !input?.bundle_why?.trim()) problems.push('bundle_why: why approving the agreed issues together serves the confirmed intent, one line');
  if (problems.length) throw new Error(problems.join('; '));
  let count = 0;
  const id = () => `${executionId}:${count += 1}`;
  return [...(together.length ? [bundleQuestion(ledger, together, input.bundle_why, id())] : []), ...alone.map((issue) => issueQuestion(ledger, issue, input.recommend.find((item) => item.issue_id === issue.issue_id), id()))];
}

// Found while the issues are formed, when an option can still be reworded; after the rounds it could not.
export function issueWordingProblems(ledger) {
  return ledger.issues.flatMap((issue) => {
    const draft = issueQuestion(ledger, issue, { option_id: null, why: '' }, 'draft:1');
    const long = issue.options.flatMap((option) => ['gain', 'example'].filter((field) => option[field].length > QUESTION_LINE_LIMIT).map((field) => `option ${option.option_id} ${field} must be at most ${QUESTION_LINE_LIMIT} characters`));
    return [...long, ...questionContextProblems(draft)].map((problem) => `${issue.issue_id}: ${problem.replaceAll('effect', 'gain')}`);
  });
}

// Puts the questions of `ask` first in the worker's submission. Its own questions (open facts) follow; what it retyped is dropped.
export function withIssueQuestions(text, directory, executionId) {
  let value, own;
  try { own = JSON.parse(readFileSync(join(directory, QUESTIONS_FILE), 'utf8')); } catch (error) { if (error.code === 'ENOENT') return text; throw error; }
  try { value = JSON.parse(text); } catch { return text; }
  // A run that wrote questions waits for the user, whatever it calls itself: refused as unfinished, a new worker would only ask the same again.
  if (value?.skill === 'discover' && value.code === 'OK' && own.length && value.result && typeof value.result === 'object') {
    const waiting = { status: 'action_required', code: 'USER_DECISION_REQUIRED' };
    value = { ...value, ...waiting, result: { ...value.result, ...waiting } };
  }
  if (value?.code !== 'USER_DECISION_REQUIRED' || !value.result || typeof value.result !== 'object' || !own.length) return text;
  const rest = list(value.result.questions).filter((item) => !/ISS-\d+/.test(String(item?.title ?? '')));
  const moved = rest.map((item, index) => ({ ...item, question_id: `${executionId}:${own.length + index + 1}`, ...(Array.isArray(item?.options) ? { options: item.options.map((option) => ({ ...option, ...(Array.isArray(option?.excludes) ? { excludes: option.excludes.map((entry) => ({ ...entry, question: entry.question + own.length })) } : {}) })) } : {}) }));
  return JSON.stringify({ ...value, result: { ...value.result, questions: [...own, ...moved] } });
}
