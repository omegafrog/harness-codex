// What stakeholder-analysis.md holds for the requirements to carry: the decided issues, and the moments of use the user wants changed.
// A moment nobody had to discuss is no issue, but it is just as much the user's word.
import { clean, parseTables } from './structure-model.mjs';

const section = (text, name) => new RegExp(`^## ${name}[ \\t]*\\n([\\s\\S]*?)(?=^## |(?![\\s\\S]))`, 'm').exec(String(text ?? ''))?.[1] ?? '';

export function decisionsToCarry(analysis) {
  const issues = [...section(analysis, '사용자 결정').matchAll(/^### (ISS-\d+)[ \t]*(.*)$/gm)].map(([, id, name]) => ({ id, name: name.trim(), cite: id }));
  const table = /^### 쓰는 사람이 겪는 일[ \t]*\n([\s\S]*?)(?=^#{2,3} |(?![\s\S]))/m.exec(section(analysis, '사용자 의도'))?.[1] ?? '';
  const moments = parseTables(table).flatMap(({ rows }) => rows).filter((row) => clean(row['이번 작업']) === '바꾼다' && clean(row['자리']))
    .map((row) => ({ id: clean(row['자리']), name: clean(row['내용']), cite: clean(row['자리']), moment: true }));
  return [...issues, ...moments];
}

// What the discussion settled after `before` was written, for the writer of the requirements: the decided issues, the rows of the user's
// intent that are new, and by what names the present document cites what they change.
export function newerDecisions(before, now) {
  const issues = redecidedIssues(before, now), ids = (text) => [...section(text, '사용자 결정').matchAll(/^### (ISS-\d+)/gm)].map((found) => found[1]);
  const left = ids(now), gone = ids(before).filter((id) => !left.includes(id)), said = (line) => flat(line.split('|').slice(2, -2).join('|')).trim(), known = new Set(section(before, '사용자 의도').split('\n').map(said));
  const rows = section(now, '사용자 의도').split('\n').filter((line) => /^\|\s*(?:INT-)?\d/.test(line) && !known.has(said(line))); // its number and where it was said are no change
  const text = [...section(now, '사용자 결정').matchAll(/^### (ISS-\d+)[^\n]*\n[\s\S]*?(?=^### |(?![\s\S]))/gm)].filter(([, id]) => issues.has(id))
    .map(([block]) => block.split('\n').filter((line) => /^###|^\*\*결정|^- (?:관련 의도|바꿀 수 있는)/.test(line)).join('\n'));
  return { text, rows, gone, cites: [...issues, ...gone, ...rows.flatMap((line) => clean(line.split('|')[2] ?? '')).filter(Boolean)] };
}

// The issues whose decision is new or reads differently in `now`: the user decided them after `before` was written.
export function redecidedIssues(before, now) {
  const decisions = (text) => new Map([...section(text, '사용자 결정').matchAll(/^### (ISS-\d+)[^\n]*\n([\s\S]*?)(?=^### |(?![\s\S]))/gm)].map(([, id, body]) => [id, flat(/^\*\*결정\*\*:[^\n]*/m.exec(body)?.[0]).trim()]));
  const old = decisions(before);
  return new Set([...decisions(now)].filter(([id, text]) => text && old.get(id) !== text).map(([id]) => id));
}

const flat = (text) => String(text ?? '').replace(/\s+/g, ' ');
const escaped = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// Those that the requirements and their review record do not name.
export function decisionsNotCarried(analysis, written) {
  const text = flat(written);
  return decisionsToCarry(analysis).filter(({ cite, moment }) => (moment ? !text.includes(flat(cite)) : !new RegExp(`\\b${escaped(cite)}\\b`).test(text)));
}
