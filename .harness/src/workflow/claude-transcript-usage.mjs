// Claude adapter: real per-worker token usage from transcripts (the Agent tool reports only the final context size).
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

function sumTranscript(file) {
  const seen = new Set();
  const total = { api_calls: 0, input: 0, cache_read: 0, cache_creation: 0, output: 0 };
  let text;
  try { text = readFileSync(file, 'utf8'); } catch { return null; }
  for (const line of text.split('\n')) {
    let row;
    try { row = JSON.parse(line); } catch { continue; }
    const message = row?.message;
    if (row?.type !== 'assistant' || !message?.usage || !message.id || seen.has(message.id)) continue;
    seen.add(message.id);
    const u = message.usage;
    total.api_calls += 1;
    total.input += u.input_tokens || 0;
    total.cache_read += u.cache_read_input_tokens || 0;
    total.cache_creation += u.cache_creation_input_tokens || 0;
    total.output += u.output_tokens || 0;
  }
  return total;
}

const inputOf = (t) => t.input + t.cache_read + t.cache_creation;

export function transcriptUsage(transcriptPath) {
  if (typeof transcriptPath !== 'string' || !existsSync(transcriptPath)) return null;
  const own = sumTranscript(transcriptPath);
  if (!own) return null;
  const dir = dirname(transcriptPath);
  const workerId = basename(transcriptPath).replace(/^agent-/, '').replace(/\.jsonl$/, '');
  const metas = new Map();
  if (existsSync(dir)) for (const name of readdirSync(dir)) {
    const m = /^agent-(.+)\.meta\.json$/.exec(name);
    if (!m) continue;
    try { metas.set(m[1], JSON.parse(readFileSync(join(dir, name), 'utf8'))); } catch { /* skip */ }
  }
  const descendant = (id, guard = 0) => guard < 10 && metas.has(id) && (metas.get(id).parentAgentId === workerId || descendant(metas.get(id).parentAgentId, guard + 1));
  const helpers = [];
  const sum = { ...own };
  for (const [id, meta] of metas) {
    if (id === workerId || !descendant(id)) continue;
    const t = sumTranscript(join(dir, `agent-${id}.jsonl`));
    if (!t) continue;
    helpers.push({ agent_type: meta.agentType || 'unknown', api_calls: t.api_calls, total_input: inputOf(t), output: t.output });
    for (const k of Object.keys(sum)) sum[k] += t[k];
  }
  return { ...sum, total_input: inputOf(sum), helpers };
}
