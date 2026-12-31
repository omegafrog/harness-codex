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

const flat = (text) => String(text ?? '').replace(/\s+/g, ' ');
const escaped = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// Those that the requirements and their review record do not name.
export function decisionsNotCarried(analysis, written) {
  const text = flat(written);
  return decisionsToCarry(analysis).filter(({ cite, moment }) => (moment ? !text.includes(flat(cite)) : !new RegExp(`\\b${escaped(cite)}\\b`).test(text)));
}
