// A default is a decision the agent made without asking. The independent reviewer names what each one decides (its kind); the kind, not a
// reviewer's `low`, says whether the user has to be asked, whether it leaves the document, and how the approval request groups it.
import { clean } from './structure-model.mjs';

export const AGENT_SOURCE = '요청 해석(에이전트 제안)';
// What a finished document says of everything the user decided; the other forms are those of an open run and of older documents.
export const USER_DECISION = '사용자 결정';
export const USER_SOURCE = /answers\.json|사용자 답변|사용자 수정 지시|사용자 결정/;
const LABELS = {
  scoring: '채점·판정 기준', retention: '보관·삭제', automatic: '자동 변경', exclusion: '기능 제외',
  failure: '실패 처리', follows: '다른 규칙에서 따라 나옴', display: '표시·문구',
};
export const ASK_KINDS = ['scoring', 'retention', 'automatic', 'exclusion'];
export const LEAVE_KINDS = ['design', 'duplicate'];
export const DEFAULT_KINDS = [...Object.keys(LABELS), ...LEAVE_KINDS];
export const mustAsk = (kind) => ASK_KINDS.includes(clean(kind));

// The rules only the agent decided: [{ biz, id, text }], a common rule once, at the first BIZ that uses it.
export function agentDefaults(blocks) {
  const seen = new Set(), found = [];
  for (const block of blocks) for (const [id, line] of block.definitions) {
    const source = `${block.sources?.get(id) ?? ''} ${line}`;
    if (!/^(?:INV|EX)-/.test(id) || seen.has(id) || !source.includes(AGENT_SOURCE) || USER_SOURCE.test(source)) continue;
    seen.add(id);
    found.push({ biz: block.id, id, text: line.replace(/^[ \t]*(?:[-*][ \t]+)?/, '').replace(/[ \t]*[—–-]+[ \t]*출처:.*$/, '').trim() });
  }
  return found;
}

const list = (ids) => ids.join(', ');
// What the classification still asks of the final document. `reviewed` is { id: digest } of the defaults the reviewer saw; without it (an
// older hook record) a missing classification is not held against the run.
export function defaultErrors({ defaults, entries, reviewed, digest, settledByUser }) {
  const kinds = new Map((Array.isArray(entries) ? entries : []).map((entry) => [clean(entry?.id), entry]));
  const open = defaults.filter(({ id }) => !settledByUser(id));
  const messages = [];
  const missing = open.filter(({ id }) => reviewed?.[id] && !DEFAULT_KINDS.includes(clean(kinds.get(id)?.kind)));
  if (missing.length) messages.push(`The reviewer did not classify the agent-decided rule(s) ${list(missing.map(({ id }) => id))}. Rerun it with rows_path: its \`defaults\` lists them, and each needs one entry {"id","kind"} with a kind of ${DEFAULT_KINDS.join(', ')}.`);
  const of = (kind) => open.filter(({ id }) => clean(kinds.get(id)?.kind) === kind);
  const ask = ASK_KINDS.flatMap((kind) => of(kind).map(({ id }) => `${id} (${LABELS[kind]})`));
  if (ask.length) messages.push(`The agent decided ${list(ask)} without asking, and a decision of these kinds is the user's. Ask all of them in one question batch, with the present text as one option, then record each answer's question id in section 7.`);
  const untouched = (kind) => of(kind).filter(({ id, text }) => !reviewed?.[id] || reviewed[id] === digest(text));
  const design = untouched('design');
  if (design.length) messages.push(`${list(design.map(({ id }) => id))} say how to build it, which tactical-design decides. Remove each, or keep only the business outcome a user can observe.`);
  const same = untouched('duplicate').map(({ id }) => { const by = clean(kinds.get(id)?.covered_by); return by ? `${id} (${by})` : id; });
  if (same.length) messages.push(`${list(same)} repeat what another rule already says. Keep one: when several BIZ share the outcome, write it once under \`### 공통 규칙\` and name its id in the \`공통 규칙\` field of each BIZ; remove the others and point their AC and 6.5 rows at the one kept.`);
  return messages;
}

// ---- the approval request --------------------------------------------------------------------------------------------------------

const normal = (value) => clean(value).replace(/\s+/g, '');
export const decisionKey = (...parts) => parts.map(normal).join('|');
// { key: kind } of an accepted review, kept until the approval: rule ids, 6.5 rows and gaps.
export function defaultKinds(accepted) {
  const kinds = {};
  for (const [biz, record] of Object.entries(accepted?.biz ?? {})) {
    for (const row of record.rows ?? []) if (LABELS[clean(row?.kind)]) kinds[decisionKey(biz, row.axis, row.target)] = clean(row.kind);
    for (const gap of record.gaps ?? []) if (LABELS[clean(gap?.kind)]) kinds[decisionKey(biz, gap.gap)] = clean(gap.kind);
    for (const entry of record.defaults ?? []) if (LABELS[clean(entry?.kind)]) kinds[clean(entry.id)] = clean(entry.kind);
  }
  return kinds;
}

const PREFIX = '에이전트가 임의로 정한 규칙';
// The lines of the approval request, grouped by kind. Scope lines keep their own heading. Without recorded kinds nothing is added.
export function labelDefaults(items, kinds) {
  if (!kinds) return items.map(({ line }) => line);
  const order = Object.keys(LABELS);
  const kindOf = ({ keys }) => (keys ?? []).map((key) => kinds[key]).find(Boolean);
  const rank = (item) => item.keys ? (order.includes(kindOf(item)) ? order.indexOf(kindOf(item)) : order.length) : order.length + 1;
  return items.map((item, index) => ({ item, index })).sort((a, b) => rank(a.item) - rank(b.item) || a.index - b.index).map(({ item }) => {
    if (!item.keys) return item.line;
    const label = `[${LABELS[kindOf(item)] ?? '분류 안 됨'}]`;
    return item.line.startsWith(`${PREFIX}:`) ? item.line.replace(PREFIX, `${PREFIX} ${label}`) : `${label} ${item.line}`;
  });
}
