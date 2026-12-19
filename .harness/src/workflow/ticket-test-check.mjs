import { existsSync, readFileSync } from 'node:fs';
import { isAbsolute, join, normalize } from 'node:path';
import { spawnSync } from 'node:child_process';

// Deterministic completion check: every test file and identifier-like test name that the ticket's
// `소유 규칙과 검증` table names must exist. Anything unparseable or ambiguous is skipped, never rejected.

const IDENTIFIER = /^[A-Za-z_$][\w$]*(?:\(\))?$/;

export function namedTests(ticketText) {
  if (/^\s*frontend:\s*true\b/m.test(ticketText)) return [];
  const lines = String(ticketText).split(/\r?\n/);
  const start = lines.findIndex((line) => /^##\s+소유 규칙과 검증\s*$/.test(line));
  if (start < 0) return [];
  const rows = [];
  for (const line of lines.slice(start + 1)) {
    if (/^##\s/.test(line)) break;
    if (/^\s*\|/.test(line)) rows.push(line.trim().replace(/^\||\|$/g, '').split('|').map((cell) => cell.trim()));
  }
  const column = rows[0]?.findIndex((cell) => cell.includes('검증 테스트')) ?? -1;
  if (column < 0) return [];
  const named = [];
  for (const row of rows.slice(1)) {
    if (row.length !== rows[0].length || /^:?-+:?$/.test(row[0])) continue;
    const cell = row[column];
    const parts = [...cell.matchAll(/`([^`\s]+\.[A-Za-z0-9]+)`\s*(?:[—–]|--?)\s*((?:(?!`[^`\s]+\.[A-Za-z0-9]+`)[^;])*)/g)].map((m) => [m[0], m[1], m[2].replace(/<br\s*\/?>.*$/, '')]);
    for (const [, file, rest] of parts) {
      if (/[*?{}[\]<>]/.test(file) || isAbsolute(file) || normalize(file).startsWith('..')) continue;
      const names = [];
      const text = rest.trim().replace(/^[`'"“]|[`'"”]$/g, '');
      if (IDENTIFIER.test(text)) names.push(text.replace(/\(\)$/, ''));
      named.push({ file: normalize(file), names });
    }
  }
  return named;
}

function readAfterCommit(root, file) {
  const path = join(root, file);
  if (existsSync(path)) return readFileSync(path, 'utf8');
  const shown = spawnSync('git', ['show', `HEAD:${file}`], { cwd: root, encoding: 'utf8' });
  return shown.status === 0 ? shown.stdout : null;
}

// Problems of one named test item ({ file, names }) after the ticket's changes.
export function testFileProblems(root, { file, names }) {
  const content = readAfterCommit(root, file);
  if (content === null) return [`${file} (test file does not exist)`];
  return names.filter((name) => !content.includes(name)).map((name) => `${file} — ${name} (test not found in the file)`);
}

export function missingTicketTests({ root, planSetId, planId }) {
  const ticketPath = join(root, 'docs/plans', planSetId, `${planId}.md`);
  if (!existsSync(ticketPath)) return [];
  return namedTests(readFileSync(ticketPath, 'utf8')).flatMap((test) => testFileProblems(root, test));
}
