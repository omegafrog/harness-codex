// A design row that spells out parameters, repository calls and field types is read again by every worker and reviewer of every
// later stage. The guide's size was advice only, and one plan set grew rows of 10 KB. This check holds the line: a new row stays
// under the limit, and a row already above it may be edited but not get longer.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { WORKTREE_STAGE } from './worktree-stages.mjs';

const exec = promisify(execFile);
// Twice the size the guide aims at, so that only a row that really holds too much is returned.
export const DESIGN_ROW_MAX_BYTES = 3000;
const OWNERS = { '도메인 모델': WORKTREE_STAGE.DOMAIN_MODEL, 'Application Service': WORKTREE_STAGE.APPLICATION_SERVICE, '사용 인터페이스': WORKTREE_STAGE.APPLICATION_SERVICE };

function rowsOf(text) {
  let context = '', section = '';
  return String(text).split('\n').flatMap((line, i) => {
    if (/^## /.test(line)) { context = line.slice(3).trim(); section = ''; } else if (/^### /.test(line)) section = line.slice(4).trim();
    if (!line.startsWith('|') || !OWNERS[section]) return [];
    const name = line.split('|')[1].trim();
    return [{ key: `${context}\n${section}\n${name}`, name, section, line: i + 1, text: line, bytes: Buffer.byteLength(line) }];
  });
}

// `before` is the last committed text; '' for a first design.
export function oversizedRows({ before = '', text }) {
  const known = new Map();
  for (const row of rowsOf(before)) known.set(row.key, Math.max(known.get(row.key) || 0, row.bytes));
  return rowsOf(text).filter((row) => row.bytes > DESIGN_ROW_MAX_BYTES && row.bytes > (known.get(row.key) || 0)).map((row) => {
    const old = known.get(row.key) || 0;
    const limit = Math.max(DESIGN_ROW_MAX_BYTES, old);
    return {
      code: 'DESIGN_ROW_TOO_LARGE', id: row.name, owner_stage: OWNERS[row.section],
      message: `tactical-design.md:${row.line} (${row.section}, ${row.name}) is ${row.bytes} bytes; ${old > DESIGN_ROW_MAX_BYTES ? `it was ${old} and may not grow` : `the limit is ${DESIGN_ROW_MAX_BYTES}`}. Bring it to ${limit} or less: keep the named calls, the named results and what each failure does to the business outcome; remove parameter lists, single repository calls, field types, lock and transaction mechanics stated elsewhere, and rule text that requirements.md already holds. Drop no result or failure. If it still holds two business outcomes, split it into two rows.`,
    };
  });
}

// The committed text of a document; null when git does not hold it.
export async function committedText(root, path) {
  return exec('git', ['show', `HEAD:./${path}`], { cwd: root, maxBuffer: 64 * 1024 * 1024, timeout: 15000 }).then(({ stdout }) => stdout, () => null);
}
