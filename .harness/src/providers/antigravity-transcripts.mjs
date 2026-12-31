import { readFile, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';

// Antigravity keeps one directory per conversation; a sub-agent is a conversation of its own.
// <home>/brain/<conversation id>/.system_generated/logs/transcript_full.jsonl (transcript.jsonl clips long texts)
export const CONVERSATION_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const home = (env = process.env) => resolve(env.ANTIGRAVITY_APP_DATA_DIR || join(env.HOME || '', '.gemini/antigravity-cli'));

export async function transcriptPath(id, env = process.env) {
  if (!CONVERSATION_ID.test(id || '')) return null;
  for (const name of ['transcript_full.jsonl', 'transcript.jsonl']) {
    const path = join(home(env), 'brain', id, '.system_generated/logs', name);
    if (await stat(path).then((info) => info.isFile(), () => false)) return path;
  }
  return null;
}

export async function transcriptRows(id, env = process.env) {
  const path = await transcriptPath(id, env);
  if (!path) return null;
  // The last line may still be being written.
  return (await readFile(path, 'utf8')).split('\n').filter(Boolean).flatMap((line) => { try { return [JSON.parse(line)]; } catch { return []; } });
}

// Arguments are recorded as JSON inside a string.
const plain = (value) => { if (typeof value !== 'string') return value; try { return JSON.parse(value); } catch { return value; } };

// Only what the person typed is USER_EXPLICIT: messages of agents and of the system have another source.
export function userTexts(rows) {
  return rows.filter((row) => row.type === 'USER_INPUT' && row.source === 'USER_EXPLICIT' && typeof row.content === 'string')
    .map((row) => ({ at: Date.parse(row.created_at), text: (/^\s*<USER_REQUEST>\n?([\s\S]*?)\n?<\/USER_REQUEST>/.exec(row.content)?.[1] ?? row.content).trim() }));
}

// The sub-agents a conversation started. The answers follow the response that made the calls, in the order of the calls; the id is taken
// from the answer of the start call itself, so that no other tool's output can name a worker.
export function startedAgents(rows) {
  const found = [];
  for (const [index, row] of rows.entries()) {
    const calls = row.type === 'PLANNER_RESPONSE' && row.source === 'MODEL' ? row.tool_calls ?? [] : [];
    for (const [offset, call] of calls.entries()) {
      if (call?.name !== 'invoke_subagent') continue;
      const answer = rows.slice(index + 1).find((item) => item.step_index === row.step_index + 1 + offset);
      if (!answer || answer.source !== 'MODEL' || !/Created the following subagents?:/.test(answer.content ?? '')) continue;
      const args = Object.fromEntries(Object.entries(call.args ?? {}).map(([key, value]) => [key, plain(value)]));
      const specs = Array.isArray(args.Subagents) ? args.Subagents : [args];
      const ids = [...answer.content.matchAll(/"conversationId":\s*"([0-9a-f-]{36})"/gi)].map((match) => match[1]);
      if (ids.length !== specs.length) continue;
      for (const [at, spec] of specs.entries()) found.push({ id: ids[at], type: spec.TypeName ?? null, prompt: String(spec.Prompt ?? ''), at: Date.parse(answer.created_at) });
    }
  }
  return found;
}

// A long command goes on in the background after the turn ended, and its result wakes the conversation. When the program was killed no
// result ever comes, so an old command stops counting.
const COMMAND_MS = 45 * 60_000;
const waitsForCommand = (rows, now) => rows.some((row, index) => {
  const task = row.source === 'MODEL' && row.type === 'GENERIC' && /^(?:Created At: .*\n)?(?:Completed At: .*\n)?Tool is running as a background task with task id: (\S+)/.exec(row.content ?? '')?.[1];
  return task && now - Date.parse(row.created_at) < COMMAND_MS && !rows.slice(index + 1).some((later) => later.source === 'SYSTEM' && later.content?.includes(`sender=${task} `));
});

// How a conversation stands: its turn is over when its last response calls no tool and nothing came in after it.
// A turn also ends while it waits for its own sub-agents, so those have to be over too.
const SETTLED_MS = 5000;
export async function conversationState(id, { env = process.env, now = Date.now(), depth = 0 } = {}) {
  const rows = await transcriptRows(id, env);
  if (!rows?.length) return { status: 'unknown', rows: [] };
  const last = rows.at(-1);
  if (last.type === 'ERROR_MESSAGE' || last.status === 'ERROR') return { status: 'failed', rows, error: String(last.content ?? last.error ?? 'error').slice(0, 400) };
  if (last.type !== 'PLANNER_RESPONSE' || last.tool_calls?.length) return { status: 'running', rows };
  if (waitsForCommand(rows, now)) return { status: 'running', rows };
  const path = await transcriptPath(id, env);
  if (now - (await stat(path)).mtimeMs < SETTLED_MS) return { status: 'running', rows };
  if (depth < 4) for (const child of startedAgents(rows)) if ((await conversationState(child.id, { env, now, depth: depth + 1 })).status === 'running') return { status: 'running', rows };
  return { status: 'completed', rows, output: finalText(rows) };
}

// A helper reports with a message to the agent that started it and may close with a remark; the report with the JSON counts.
const hasObject = (text) => { const from = text.indexOf('{'), to = text.lastIndexOf('}'); try { return from >= 0 && to > from && Boolean(JSON.parse(text.slice(from, to + 1))); } catch { return false; } };
export function finalText(rows) {
  const closing = rows.findLast((row) => row.type === 'PLANNER_RESPONSE' && typeof row.content === 'string' && row.content.trim())?.content ?? '';
  if (hasObject(closing)) return closing;
  const sent = rows.flatMap((row) => row.type === 'PLANNER_RESPONSE' ? (row.tool_calls ?? []).filter((call) => call?.name === 'send_message').map((call) => String(plain(call.args?.Message) ?? '')) : []);
  return sent.findLast(hasObject) ?? (closing || sent.at(-1) || '');
}

export function tokenUse(rows) {
  const calls = rows.filter((row) => row.type === 'PLANNER_RESPONSE' && Number.isFinite(row.input_tokens));
  const sum = (key) => calls.reduce((total, row) => total + (row[key] ?? 0), 0);
  return { calls: calls.length, total_input: sum('input_tokens') + sum('cache_read_tokens'), cached: sum('cache_read_tokens'), output: sum('output_tokens') };
}
