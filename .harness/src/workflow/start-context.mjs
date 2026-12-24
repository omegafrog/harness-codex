// A sub-agent's start context must fit what Claude Code shows inline: a SubagentStart additionalContext over about 10 KB is
// saved to a file and the agent sees only a 2 KB preview, so it spends turns finding and re-reading its own assignment (and a
// long one failed the Read size limit). Harness keeps the start of the assignment inline and hands the rest as a file with the
// exact Reads that cover it.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { readRanges } from './document-index.mjs';

export const START_CONTEXT_BYTES = 9000;
const NOTE_BYTES = 1200;
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

export const startContextPath = (dir, agentId) => join(dir, `${agentId}.md`);

// -> the context to inject: the text itself when it fits, else its first lines plus where and how to read the remainder.
export function fitStartContext(text, { dir, agentId }) {
  if (typeof text !== 'string' || Buffer.byteLength(text) <= START_CONTEXT_BYTES || !dir || !SAFE_ID.test(agentId || '')) return text;
  const lines = text.split('\n');
  let head = 0, size = 0;
  while (head < lines.length && size + Buffer.byteLength(lines[head]) + 1 <= START_CONTEXT_BYTES - NOTE_BYTES) size += Buffer.byteLength(lines[head++]) + 1;
  const path = startContextPath(dir, agentId);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(path, text, { mode: 0o600 });
  const reads = readRanges(lines, head + 1).map(({ offset, limit }) => `Read offset ${offset} limit ${limit}`);
  return `${lines.slice(0, head).join('\n')}\n\n[Harness: your assignment continues. Its lines ${head + 1}-${lines.length} are in ${path} and are part of it. Read them now, before anything else, with exactly: ${reads.join('; ')}. These Reads do not count against your read budget.]`;
}
