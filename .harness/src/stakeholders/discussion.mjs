// Bounded stakeholder discussion: reply contract, round inputs, outcome classes and their tables.
// Stances and basis fields are declared by the persona; nothing here reads meaning out of free text.
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { STAKEHOLDER_DIRECTORY, nextCardId, readRegistry, writeCard } from './cards.mjs';
import { parseTables } from '../workflow/structure-model.mjs';

export const TOPIC_KINDS = Object.freeze(['access', 'rule', 'result', 'failure', 'retention', 'completion']);
export const STANCES = Object.freeze(['support', 'accept', 'oppose', 'abstain']);
export const BASIS_FIELDS = Object.freeze(['goals', 'pain_points', 'constraints', 'authority', 'vocabulary', 'knowledge_boundary']);
export const CHECK_RESULTS = Object.freeze(['reflected', 'missing', 'distorted']);
export const CLASSES = Object.freeze({
  unanimous: '전원 합의', conditional: '조건부 합의', partial: '일부 합의', split: '대립', single: '단독 의견',
  unjudged: '판단 불가', constraint: '제약 위반', authority: '권한자 반대',
});
export const BUNDLE = '묶음 승인';
export const INDIVIDUAL = '개별 질문';

const squash = (value) => String(value ?? '').replace(/\s+/g, ' ').trim();
const cell = (value) => squash(value).replace(/\|/g, '/') || '-';
const optional = (value) => { const text = squash(value); return text && text !== '-' ? text : null; };
const votersOf = (ledger) => ledger.participants.filter((p) => (p.card?.kind ?? 'person') === 'person').map((p) => p.persona_id);
const openOptions = (issue) => issue.options.filter((option) => !option.removed_reason);

export function validateLedger(ledger) {
  const problems = [];
  const seen = new Set();
  for (const issue of ledger.issues || []) {
    const id = issue.issue_id;
    if (!/^ISS-\d{2,}$/.test(id || '') || seen.has(id)) problems.push(`${id}: issue_id must be a unique ISS-nn`);
    seen.add(id);
    if (!TOPIC_KINDS.includes(issue.topic_kind)) problems.push(`${id}: topic_kind must be one of ${TOPIC_KINDS.join(', ')}`);
    if (!squash(issue.anchor)) problems.push(`${id}: anchor quoting the request or adopted source is required`);
    const count = issue.options?.length || 0;
    // Round 3 may add amended options; the 2-3 limit applies to the options the issue opened with.
    const original = (issue.options || []).filter((option) => !option.amends_round).length;
    if (original < 2 || original > 3 || new Set(issue.options.map((o) => o.option_id)).size !== count) problems.push(`${id}: needs 2-3 options with distinct option_id`);
  }
  return problems;
}

export function latestPositions(ledger, issueId) {
  const latest = new Map();
  for (const reply of [...(ledger.replies || [])].sort((a, b) => a.round - b.round)) {
    for (const position of reply.positions) if (position.issue_id === issueId) latest.set(reply.persona_id, { ...position, round: reply.round });
  }
  return latest;
}

// positions: the last position of each present voter. options: how many options survived the constraint check.
export function classify({ positions, absent = [], options = 2 }) {
  const voted = positions.filter((p) => p.stance !== 'abstain');
  const authority = voted.filter((p) => p.stance === 'oppose' && p.basis?.field === 'authority').map((p) => p.persona_id);
  const counts = new Map();
  for (const p of voted) if (p.stance !== 'oppose' && p.option_id) counts.set(p.option_id, (counts.get(p.option_id) || 0) + 1);
  const [top, count] = [...counts].sort((a, b) => b[1] - a[1])[0] || [null, 0];
  const majority = count * 2 > voted.length ? top : null;
  const conditions = voted.filter((p) => optional(p.condition)).map((p) => ({ persona_id: p.persona_id, condition: squash(p.condition) }));
  const result = (key) => ({ key, label: CLASSES[key], option_id: key === 'authority' ? null : majority, authority, conditions, absent });
  if (!options) return result('constraint');
  if (authority.length) return result('authority');
  if (!voted.length) return result('unjudged');
  if (voted.length === 1) return result('single');
  if (count === voted.length) return result(absent.length ? 'partial' : conditions.length ? 'conditional' : 'unanimous');
  return result(majority ? 'partial' : 'split');
}

// An absence is per persona and round, and covers only the issues asked in that round. A later answer supersedes it.
const absentFor = (ledger, issueId) => [...new Set((ledger.absent || []).filter((entry) => entry.issues.includes(issueId)
  && !(ledger.replies || []).some((r) => r.persona_id === entry.persona_id && r.round >= entry.round && r.positions.some((p) => p.issue_id === issueId)))
  .map((entry) => entry.persona_id))];

export function classifyIssue(ledger, issue) {
  const voters = votersOf(ledger);
  const absent = absentFor(ledger, issue.issue_id).filter((id) => voters.includes(id));
  // A voter absent in round 3 keeps the round-2 position; the issue still cannot be unanimous.
  const positions = [...latestPositions(ledger, issue.issue_id)].filter(([id]) => voters.includes(id))
    .map(([persona_id, position]) => ({ ...position, persona_id }));
  return classify({ positions, absent, options: openOptions(issue).length });
}

const beforeRound3 = (ledger) => ({ ...ledger, replies: (ledger.replies || []).filter((r) => r.round < 3), absent: (ledger.absent || []).filter((a) => a.round < 3) });

// Issues round 3 still has to decide, judged on round 2 alone: not unanimous, or an amended option was proposed.
export function unsettledIssues(ledger) {
  const earlier = beforeRound3(ledger);
  return ledger.issues.filter((issue) => {
    const { key } = classifyIssue(earlier, issue);
    if (key === 'constraint' || key === 'unjudged') return false;
    return key !== 'unanimous' || [...latestPositions(earlier, issue.issue_id).values()].some((p) => p.amended_statement);
  });
}

export function roundInput(ledger, personaId, round) {
  if (round !== 2 && round !== 3) throw new Error('Only rounds 2 and 3 exist');
  const participant = ledger.participants.find((p) => p.persona_id === personaId);
  if (!participant || !votersOf(ledger).includes(personaId)) throw new Error(`${personaId} is not a voting participant`);
  const issues = (round === 2 ? ledger.issues.filter((issue) => openOptions(issue).length && !issue.decision) : unsettledIssues(ledger)).map((issue) => ({
    issue_id: issue.issue_id, topic_kind: issue.topic_kind, anchor: issue.anchor, question: issue.question,
    options: openOptions(issue).map(({ option_id, statement, proposers, reasons }) => ({ option_id, statement, proposers, reasons })),
  }));
  const prior = round === 3 ? issues.flatMap((issue) => [...latestPositions(beforeRound3(ledger), issue.issue_id)]
    .map(([persona_id, { issue_id, stance, option_id, reason, condition }]) => ({ persona_id, issue_id, stance, option_id, reason, condition }))) : undefined;
  return { round, persona_id: personaId, persona_card: participant.card, issues, ...(prior ? { prior_positions: prior } : {}) };
}

export function parseReply(raw) {
  if (typeof raw !== 'string') return raw;
  const text = raw.slice(raw.indexOf('{'), raw.lastIndexOf('}') + 1);
  try { return JSON.parse(text); } catch { return null; }
}

const quoted = (card, basis) => {
  const value = card?.[basis.field];
  const source = squash(Array.isArray(value) ? value.join(' / ') : value);
  const quote = squash(basis.quote).replace(/^["'“”]+|["'“”]+$/g, '');
  return quote && quote !== 'UNKNOWN' && source.includes(quote);
};

// Returns every problem at once. Slips with one possible meaning are corrected instead of reported.
export function validateReply(input, raw) {
  const reply = parseReply(raw);
  if (!reply || !Array.isArray(reply.positions)) return { ok: false, problems: ['reply must be one JSON object with a positions array'] };
  const problems = [];
  const lower = (value) => squash(value).toLowerCase();
  if (reply.persona_id && squash(reply.persona_id) !== input.persona_id) problems.push(`persona_id must be ${input.persona_id}`);
  if (reply.round != null && Number(reply.round) !== input.round) problems.push(`round must be ${input.round}`);
  const positions = [];
  const seen = new Set();
  for (const item of reply.positions) {
    const issue = input.issues.find((i) => lower(i.issue_id) === lower(item?.issue_id));
    if (!issue) { problems.push(`unknown issue_id ${item?.issue_id}`); continue; }
    const id = issue.issue_id;
    if (seen.has(id)) { problems.push(`${id}: exactly one position per issue`); continue; }
    seen.add(id);
    const stance = lower(item.stance);
    if (!STANCES.includes(stance)) { problems.push(`${id}: stance must be one of ${STANCES.join(', ')}`); continue; }
    const option = issue.options.find((o) => lower(o.option_id) === lower(item.option_id));
    if (stance !== 'abstain' && optional(item.option_id) && !option) problems.push(`${id}: unknown option_id ${item.option_id}`);
    if (['support', 'accept'].includes(stance) && !optional(item.option_id)) problems.push(`${id}: ${stance} needs an option_id`);
    const reason = optional(item.reason);
    if (!reason) problems.push(`${id}: reason is required`);
    const condition = stance === 'abstain' ? null : optional(item.condition);
    const amended = stance === 'abstain' || input.round === 3 ? null : optional(item.amended_statement);
    const field = lower(item.basis?.field);
    let basis = BASIS_FIELDS.includes(field) ? { field, quote: squash(item.basis.quote) } : null;
    if (basis && !quoted(input.persona_card, basis)) basis = null;
    if (stance === 'abstain' && basis && !['knowledge_boundary', 'goals'].includes(basis.field)) problems.push(`${id}: abstain is only for outside knowledge_boundary or no interest`);
    if ((stance === 'oppose' || condition) && !basis) problems.push(`${id}: ${stance === 'oppose' ? 'oppose' : 'a condition'} needs a basis {field, quote} quoted verbatim from the card`);
    positions.push({ issue_id: id, stance, option_id: stance === 'abstain' ? null : option?.option_id ?? null, reason, basis, condition, amended_statement: amended });
  }
  for (const issue of input.issues) if (!seen.has(issue.issue_id)) problems.push(`${issue.issue_id}: position is missing`);
  return problems.length ? { ok: false, problems } : { ok: true, problems, reply: { persona_id: input.persona_id, round: input.round, positions } };
}

export function validateReflection(personaId, issueIds, raw) {
  const reply = parseReply(raw);
  if (!reply || !Array.isArray(reply.checks)) return { ok: false, problems: ['reply must be one JSON object with a checks array'] };
  const problems = [];
  if (reply.persona_id && reply.persona_id !== personaId) problems.push(`persona_id must be ${personaId}`);
  const checks = reply.checks.map((check) => ({ issue_id: squash(check?.issue_id).toUpperCase(), result: squash(check?.result).toLowerCase(), what: optional(check?.what) }));
  for (const check of checks) {
    if (!issueIds.includes(check.issue_id)) problems.push(`unknown issue_id ${check.issue_id}`);
    else if (!CHECK_RESULTS.includes(check.result)) problems.push(`${check.issue_id}: result must be one of ${CHECK_RESULTS.join(', ')}`);
    else if (check.result !== 'reflected' && !check.what) problems.push(`${check.issue_id}: what is required`);
  }
  for (const id of issueIds) if (checks.filter((c) => c.issue_id === id).length !== 1) problems.push(`${id}: exactly one check is required`);
  return problems.length ? { ok: false, problems } : { ok: true, problems, reply: { persona_id: personaId, checks } };
}

// First failure: return the problems to the same agent. Second failure: the participant is absent.
export function recordReply(ledger, input, raw) {
  const result = validateReply(input, raw);
  const id = input.persona_id;
  const asked = input.issues.map((issue) => issue.issue_id);
  if (result.ok) {
    // A later revision asks only new issues: positions already recorded for other issues stay.
    const kept = (ledger.replies || []).find((r) => r.persona_id === id && r.round === input.round)?.positions.filter((p) => !asked.includes(p.issue_id)) ?? [];
    ledger.replies = [...(ledger.replies || []).filter((r) => r.persona_id !== id || r.round !== input.round), { ...result.reply, positions: [...kept, ...result.reply.positions] }];
    return { status: 'recorded' };
  }
  const key = `${id}:${input.round}:${asked.join(',')}`;
  ledger.failures = { ...ledger.failures, [key]: (ledger.failures?.[key] || 0) + 1 };
  if (ledger.failures[key] < 2) return { status: 'retry', problems: result.problems };
  ledger.absent = [...(ledger.absent || []), { persona_id: id, round: input.round, issues: asked }];
  return { status: 'absent', problems: result.problems };
}

export const handlingFor = (key) => (key === 'unanimous' ? BUNDLE : INDIVIDUAL);

const plain = (value) => String(value ?? '').replace(/;/g, '；');
const optionText = (option) => `${option.option_id}${option.removed_reason ? `(제거: ${plain(option.removed_reason)})` : ''}: ${plain(option.statement)}`;

export function renderTables(ledger) {
  const issues = ['| ISS | 유형 | 요청 앵커 | 쟁점 | 선택지 | 판정 | 처리 | 사용자 결정 | 결정 출처 |', '| --- | --- | --- | --- | --- | --- | --- | --- | --- |'];
  const positions = ['| ISS | 라운드 | 참여자 | 입장 | 선택 | 조건 | 근거 필드 | 근거 인용 | 이유 |', '| --- | --- | --- | --- | --- | --- | --- | --- | --- |'];
  const replies = [...(ledger.replies || [])].sort((a, b) => a.round - b.round);
  for (const issue of ledger.issues) {
    const outcome = classifyIssue(ledger, issue);
    issues.push(`| ${[issue.issue_id, issue.topic_kind, issue.anchor, issue.question, issue.options.map(optionText).join(' ; '),
      outcome.label, handlingFor(outcome.key), issue.decision, issue.decision_source].map(cell).join(' | ')} |`);
    for (const reply of replies) {
      const p = reply.positions.find((item) => item.issue_id === issue.issue_id);
      if (p) positions.push(`| ${[p.issue_id, reply.round, reply.persona_id, p.stance, p.option_id, p.condition, p.basis?.field, p.basis?.quote, p.reason].map(cell).join(' | ')} |`);
    }
    for (const entry of ledger.absent || []) {
      if (entry.issues.includes(issue.issue_id)) positions.push(`| ${[issue.issue_id, entry.round, entry.persona_id, '불참', '', '', '', '', '두 번 검증 실패'].map(cell).join(' | ')} |`);
    }
  }
  return `### 쟁점\n\n${issues.join('\n')}\n\n### 입장\n\n${positions.join('\n')}\n`;
}

// Facts each user question must show. The facilitator writes the Korean wording around them.
export function questionPlan(ledger) {
  const bundle = [];
  const individual = [];
  for (const issue of ledger.issues) {
    const outcome = classifyIssue(ledger, issue);
    const latest = [...latestPositions(ledger, issue.issue_id)];
    const who = (filter) => latest.filter(([, p]) => filter(p)).map(([id]) => id);
    const item = {
      issue_id: issue.issue_id, question: issue.question, class: outcome.label,
      options: openOptions(issue).map((o) => ({ option_id: o.option_id, statement: o.statement, chosen_by: who((p) => p.option_id === o.option_id && p.stance !== 'oppose') })),
      recommended: ['unanimous', 'conditional', 'partial'].includes(outcome.key) ? outcome.option_id : null,
      dissent: latest.filter(([, p]) => p.stance === 'oppose' || (outcome.option_id && p.option_id && p.option_id !== outcome.option_id))
        .map(([persona_id, p]) => ({ persona_id, stance: p.stance, option_id: p.option_id, reason: p.reason })),
      conditions: outcome.conditions, authority: outcome.authority, absent: outcome.absent,
      removed: issue.options.filter((o) => o.removed_reason).map((o) => ({ statement: o.statement, reason: o.removed_reason })),
    };
    (outcome.key === 'unanimous' ? bundle : individual).push(item);
  }
  return { bundle, individual };
}

// proposals: [{key, card, notes}]. decisions: {key: {action: 'approve'|'edit'|'remove', card?}}. No decision means not approved.
// `record`: file that remembers the content of each card this call writes, so the stage commit takes only those.
export async function saveApprovedCards(root, proposals, decisions, { record = null } = {}) {
  const written = record ? await readCardRecord(record) : {};
  const saved = [];
  const removed = [];
  for (const proposal of proposals) {
    const decision = decisions?.[proposal.key];
    if (!['approve', 'edit'].includes(decision?.action)) { removed.push(proposal.key); continue; }
    const card = { ...proposal.card, ...(decision.action === 'edit' ? decision.card : {}) };
    const { cards } = await readRegistry(root);
    const same = cards.find((entry) => entry.card.role === card.role);
    const id = same?.card.id ?? await nextCardId(root);
    if (!same) {
      const path = await writeCard(root, { ...card, id }, proposal.notes || '', { create: true });
      written[path] = digest(await readFile(join(root, path)));
    }
    saved.push({ key: proposal.key, id, path: `${STAKEHOLDER_DIRECTORY}/${id}.md` });
  }
  if (record) {
    await mkdir(dirname(record), { recursive: true });
    await writeFile(record, `${JSON.stringify(written, null, 2)}\n`);
  }
  return { saved, removed, declined_all: proposals.length > 0 && !saved.length };
}

const digest = (contents) => createHash('sha256').update(contents).digest('hex');
const readCardRecord = async (path) => JSON.parse(await readFile(path, 'utf8').catch((error) => { if (error.code === 'ENOENT') return '{}'; throw error; }));

// Of the approved cards, those this plan set's flow wrote and nobody has changed since.
export async function committableCardPaths(root, analysis, record) {
  const written = await readCardRecord(record);
  const paths = [];
  for (const path of approvedCardPaths(analysis)) {
    const contents = await readFile(join(root, path)).catch(() => null);
    if (contents && written[path] === digest(contents)) paths.push(path);
  }
  return paths;
}

// Cards saved for this analysis (approval cell is an answer, not an earlier registration).
export const approvedCardPaths = (analysis) => parseTables(analysis).filter((t) => t.header.includes('ID') && t.header.includes('승인')).flatMap((t) => t.rows)
  .filter((row) => squash(row['구분']) === 'stakeholder' && optional(row['승인']) && !['대기', '기존 등록'].includes(squash(row['승인'])) && /^SH-\d+$/.test(squash(row.ID)))
  .map((row) => `${STAKEHOLDER_DIRECTORY}/${squash(row.ID)}.md`);

// Gate over the recorded tables. Analyses without them (and no ledger) are the earlier format and pass.
export const SKIP_LINE = /^\s*[-*]\s*토론 생략\s*:[ \t]*(\S.*)$/m;
const QUESTION_REF = /[A-Za-z][A-Za-z0-9_-]*:\d+/g;
const ISSUE_REF = /ISS-\d+/g;
const titleOf = (question) => String(question?.title ?? question?.question ?? '');
const undecided = (value) => !optional(value) || squash(value).startsWith('대기');

// `recorded(id)` returns the answered question of that id, or null. `required` marks an analysis this rule applies to.
export function checkDiscussion({ tables, status, root, ledger = null, analysis = '', required = false, candidates = 0, questions = null, recorded = null }) {
  const errors = [];
  const error = (code, message) => errors.push({ code, message });
  const rowsWith = (...keys) => tables.filter((t) => keys.every((k) => t.header.includes(k))).flatMap((t) => t.rows);
  const issues = rowsWith('ISS', '판정', '처리');
  const rows = rowsWith('ISS', '라운드', '참여자', '입장');
  const participants = rowsWith('ID', '구분').filter((row) => squash(row['구분']) === 'stakeholder');
  const voters = participants.map((row) => squash(row.ID));
  if (!issues.length && !rows.length && !ledger?.issues?.length) {
    if (!required) return errors;
    const reason = SKIP_LINE.exec(String(analysis))?.[1] ?? '';
    const removed = /제안\s*전부\s*제외/.test(reason) && !voters.length && (reason.match(QUESTION_REF) ?? []).some((id) => !recorded || recorded(id));
    // An anchored candidate is a high decision, so it is discussed unless the user removed every proposed participant.
    if (candidates && !removed) error('DISCUSSION_MISSING', '앵커 후보가 있는데 쟁점이 없습니다. 참여자를 제안해 승인받고 후보를 쟁점으로 토론하세요. 사용자가 제안을 전부 제외했을 때만 `- 토론 생략: 참여자 제안 전부 제외 (<question id>)`로 생략합니다.');
    else if (!removed && !/high\s*쟁점\s*없음/.test(reason)) error('DISCUSSION_MISSING', '쟁점 표가 없으면 `- 토론 생략: high 쟁점 없음` 또는 `- 토론 생략: 참여자 제안 전부 제외 (<question id>)` 한 줄이 필요합니다.');
    return errors;
  }
  for (const row of participants) {
    const id = squash(row.ID);
    if (!optional(row['승인'])) error('PARTICIPANT_NOT_APPROVED', `${id}: 참여자 표의 승인 칸에 기존 등록 또는 사용자 승인 출처를 적어야 합니다.`);
    else if (root && !existsSync(join(root, STAKEHOLDER_DIRECTORY, `${id}.md`))) error('PARTICIPANT_NOT_APPROVED', `${id}: ${STAKEHOLDER_DIRECTORY} 에 저장된 카드가 없습니다.`);
  }
  for (const issue of ledger?.issues || []) {
    const row = issues.find((r) => squash(r.ISS) === issue.issue_id);
    if (!row) error('ISSUE_MISSING', `${issue.issue_id}: 쟁점 표에 없습니다.`);
    else if (squash(row['판정']) !== classifyIssue(ledger, issue).label) error('CLASS_MISMATCH', `${issue.issue_id}: 기록된 응답의 판정은 ${classifyIssue(ledger, issue).label}입니다.`);
  }
  if (ledger) {
    for (const issue of unsettledIssues(ledger)) {
      const missing = votersOf(ledger).filter((id) => !(ledger.replies || []).some((r) => r.round === 3 && r.persona_id === id && r.positions.some((p) => p.issue_id === issue.issue_id))
        && !(ledger.absent || []).some((a) => a.round === 3 && a.persona_id === id && a.issues.includes(issue.issue_id)));
      if (missing.length) error('ROUND3_MISSING', `${issue.issue_id}: 미합의 쟁점인데 ${missing.join(', ')}의 3라운드가 없습니다.`);
    }
  }
  const open = [];
  for (const issue of issues) {
    const id = squash(issue.ISS);
    const own = rows.filter((r) => squash(r.ISS) === id).sort((a, b) => Number(a['라운드']) - Number(b['라운드']));
    const latest = new Map();
    for (const row of own.filter((r) => squash(r['입장']) !== '불참')) latest.set(squash(row['참여자']), row);
    const absent = [...new Set(own.filter((row) => squash(row['입장']) === '불참' && !own.some((later) => squash(later['입장']) !== '불참'
      && squash(later['참여자']) === squash(row['참여자']) && Number(later['라운드']) >= Number(row['라운드']))).map((row) => squash(row['참여자'])))];
    const options = squash(issue['선택지']).split(' ; ').filter(Boolean);
    const openCount = options.filter((text) => !/^[^:]*\(제거:/.test(text)).length;
    const missing = openCount ? voters.filter((v) => !absent.includes(v) && !latest.has(v)) : [];
    if (missing.length) error('POSITION_MISSING', `${id}: ${missing.join(', ')}의 입장이 없습니다.`);
    const positions = [...latest].filter(([v]) => voters.includes(v)).map(([persona_id, r]) => ({
      persona_id, stance: squash(r['입장']), option_id: optional(r['선택']), condition: optional(r['조건']), basis: { field: optional(r['근거 필드']) },
    }));
    const computed = classify({ positions, absent, options: options.length ? openCount : 2 });
    if (squash(issue['판정']) !== computed.label) error('CLASS_MISMATCH', `${id}: 입장 표로 계산한 판정은 ${computed.label}이며 ${squash(issue['판정'])}(으)로 기록되었습니다.`);
    const handling = handlingFor(computed.key);
    if (squash(issue['처리']) !== handling) error('ISSUE_HANDLING', `${id}: ${computed.label} 쟁점의 처리는 ${handling}이어야 합니다.`);
    if (squash(issue['사용자 결정']).startsWith('보류(후속)')) { if (status === 'completed') error('ISSUE_UNDECIDED', `${id}: 보류(후속) 쟁점을 물어야 합니다.`); continue; }
    if (undecided(issue['사용자 결정'])) open.push({ id, handling });
    if (status !== 'completed') continue;
    if (undecided(issue['사용자 결정']) || undecided(issue['결정 출처'])) {
      error('ISSUE_UNDECIDED', `${id}: ${handling === BUNDLE ? '묶음 승인' : '개별 질문'}에 대한 사용자 결정과 출처가 없습니다.`);
    } else if (required && recorded) {
      const cited = (String(issue['결정 출처']).match(QUESTION_REF) ?? []).map((ref) => recorded(ref)).filter(Boolean);
      if (!cited.some((entry) => !entry.question || titleOf(entry.question).match(ISSUE_REF)?.includes(id))) error('ISSUE_UNDECIDED', `${id}: 결정 출처가 이 쟁점을 물은 답변 기록(<execution-id>:<n>)을 가리키지 않습니다.`);
    }
  }
  if (required && status === 'action_required' && questions) {
    const named = questions.map((question) => [...new Set(titleOf(question).match(ISSUE_REF) ?? [])]);
    const individual = open.filter((item) => item.handling === INDIVIDUAL).map((item) => item.id);
    const bundled = open.filter((item) => item.handling === BUNDLE).map((item) => item.id);
    for (const id of individual) {
      if (!named.some((ids) => ids.includes(id) && ids.filter((other) => individual.includes(other) || bundled.includes(other)).length === 1)) error('QUESTION_MISSING', `${id}: 이 쟁점만 묻는 질문이 없습니다(제목에 ${id}).`);
    }
    if (bundled.length && !named.some((ids) => bundled.every((id) => ids.includes(id)))) error('QUESTION_MISSING', `${bundled.join(', ')}: 전원 합의 항목을 모두 제목에 담은 묶음 승인 질문 하나가 없습니다.`);
  }
  return errors;
}
