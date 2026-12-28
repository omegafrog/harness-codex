// A sub-agent's start context must fit what Claude Code shows inline: a SubagentStart additionalContext over about 10 KB is
// saved to a file and the agent sees only a 2 KB preview, so it spends turns finding and re-reading its own assignment (and a
// long one failed the Read size limit). Harness keeps the start of the assignment inline and hands the rest as a file with the
// exact Reads that cover it.
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { claimHelper, helperFileId } from './harness-ids.mjs';

export const START_CONTEXT_BYTES = 9000;
const NOTE_BYTES = 1200;
export const START_RANGE_BYTES = 8000;
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

// dir is <execution>/start-context.
export const startContextPath = (dir, agentId) => join(dir, `${helperFileId({ executionDirectory: dirname(dir), agentId, kind: 'start' }) ?? agentId}.md`);

// -> the context to inject: the text itself when it fits, else its first lines plus where and how to read the remainder.
export function fitStartContext(text, { dir, agentId, agentType = null }) {
  if (typeof text !== 'string' || Buffer.byteLength(text) <= START_CONTEXT_BYTES || !dir || !SAFE_ID.test(agentId || '')) return text;
  const lines = text.split('\n');
  let head = 0, size = 0;
  while (head < lines.length && size + Buffer.byteLength(lines[head]) + 1 <= START_CONTEXT_BYTES - NOTE_BYTES) size += Buffer.byteLength(lines[head++]) + 1;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  claimHelper({ executionDirectory: dirname(dir), agentId, agentType });
  const path = startContextPath(dir, agentId);
  writeFileSync(path, text, { mode: 0o600 });
  const ranges = [];
  for (let from = head; from < lines.length;) {
    let to = from, bytes = Buffer.byteLength(lines[from]) + 1;
    while (to + 1 < lines.length && bytes + Buffer.byteLength(lines[to + 1]) + 1 <= START_RANGE_BYTES) bytes += Buffer.byteLength(lines[++to]) + 1;
    ranges.push([from + 1, to + 1]);
    from = to + 1;
  }
  const list = ranges.map(([a, b]) => `Read offset ${a} limit ${b - a + 1} (sed -n '${a},${b}p')`).join('; ');
  return `${lines.slice(0, head).join('\n')}\n\n[Harness: your assignment continues. Its lines ${head + 1}-${lines.length} are in ${path} and are part of it. Read them now, before anything else, one call per range, with no output cap smaller than the range: ${list}. An output that is cut off ("tokens truncated") does not count as read: read that range again in smaller parts.]`;
}
