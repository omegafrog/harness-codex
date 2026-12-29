// What the data.md writer needs of requirements.md and tactical-design.md, extracted by Harness. Whole, those documents are more than a writer can keep
// (one Application Service row alone can be thousands of tokens), and a writer that searched them cited rules it had never seen.
import { fieldForm } from './requirements-layout.mjs';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { cellsOf, compact, isSeparator, tableBlocks, withoutFences } from './plan-set-structure.mjs';
import { readRanges } from './document-index.mjs';
import { sessionOutputPath } from './session-output.mjs';

const plain = (value) => String(value ?? '').replaceAll('`', '').trim();
// Rows of every table that has all of `columns`, with the `## ` heading above it: [{ part, line, row: { column: cell } }].
function rowsWith(text, columns) {
  const lines = withoutFences(text).split('\n');
  const partAt = (at) => { for (let i = at; i >= 0; i -= 1) { const found = /^##[ \t]+(.+?)[ \t]*$/.exec(lines[i] ?? ''); if (found) return found[1]; } return ''; };
  return tableBlocks(text).filter((block) => isSeparator(block.lines[1])).flatMap((block) => {
    const headers = cellsOf(block.lines[0]).map(compact);
    if (!columns.every((column) => headers.includes(compact(column)))) return [];
    const part = partAt(block.line - 1);
    return block.lines.slice(2).map((raw, i) => { const cells = cellsOf(raw); return { part, line: block.line + 2 + i, row: Object.fromEntries(headers.map((header, at) => [header, cells[at] ?? ''])) }; });
  });
}
const get = (row, column) => row[compact(column)] ?? '';

export function dataSectionInput({ requirements, design, oldData = null }) {
  const rules = [];
  for (const line of fieldForm(withoutFences(requirements)).split('\n')) {
    const heading = /^###[ \t]+(BIZ-\d+.*|공통 규칙[ \t]*)$/.exec(line)?.[1];
    if (heading) rules.push(`\n### ${heading}`);
    else if (/^\s*[-*]\s+(?:INV|EX)-\d+\b/.test(line)) rules.push(line.trim());
  }
  const out = ['# data.md 작성 입력', '', 'Harness가 현재 `requirements.md`와 `tactical-design.md`에서 원문 그대로 뽑았다.', '', '## 규칙 (requirements.md의 INV·EX 전부)', ...rules, '', '## 인터페이스 (tactical-design.md)'];
  let part = null;
  const enter = (next) => { if (next !== part) { part = next; out.push('', `### ${next}`, ''); } };
  for (const item of rowsWith(design, ['인터페이스', '사용 메서드'])) { enter(item.part); out.push(`- ${plain(get(item.row, '인터페이스'))} — ${plain(get(item.row, '사용 메서드'))}`); }
  out.push('', '## Application Service (tactical-design.md)');
  part = null;
  for (const { part: context, line, row } of rowsWith(design, ['AS', '호출 순서', '트랜잭션 경계'])) {
    out.push('', `### ${plain(get(row, 'AS'))} (${context}, tactical-design.md:${line})`, '', ...['메서드', '업무', '사용 인터페이스', '트랜잭션 경계', '호출 순서'].filter((column) => get(row, column)).map((column) => `- ${column}: ${get(row, column)}`));
  }
  if (oldData !== null) {
    // The old binding table repeated the design; only its transaction column can hold a decision of its own.
    const kept = oldData.split(/^(?=## )/m).filter((section) => !/^## 인프라 바인딩/.test(section)).join('').trim();
    const shared = rowsWith(oldData, ['인터페이스', '트랜잭션 공유']).map(({ row }) => `- ${plain(get(row, '인터페이스'))}: ${get(row, '트랜잭션 공유')}`);
    out.push('', '## 옛 data.md (이번 변환에만 쓴다)', '', kept.replace(/^(#{1,4}) /gm, '##$1 '), ...(shared.length ? ['', '#### 옛 바인딩의 트랜잭션 공유', '', ...shared] : []));
  }
  return `${out.join('\n')}\n`;
}

// -> { path, bytes, reads } | null. Written once per content under the session directory.
export function writeDataSectionInput({ root, planSetId, oldForm = false, oldFile = null }) {
  const read = (path) => (existsSync(path) ? readFileSync(path, 'utf8') : null);
  const requirements = read(join(root, `docs/specs/${planSetId}/requirements.md`)), design = read(join(root, `docs/specs/${planSetId}/tactical-design.md`));
  if (requirements === null || design === null) return null;
  const text = dataSectionInput({ requirements, design, oldData: oldForm && oldFile ? read(oldFile) : null });
  const path = sessionOutputPath(root, `runtime/section-input/${createHash('sha256').update(text).digest('hex').slice(0, 16)}-data.md`);
  if (!existsSync(path)) { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text, { mode: 0o600 }); }
  return { path, bytes: Buffer.byteLength(text), reads: readRanges(text.split('\n')).map(({ offset, limit }) => [offset, offset + limit - 1]) };
}
