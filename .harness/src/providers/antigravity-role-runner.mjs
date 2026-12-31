import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const OWN = /^(?:HARNESS_|ANTIGRAVITY_|CLAUDE|CODEX_THREAD_ID$)/;
export const roleEnvironment = (env) => Object.fromEntries(Object.entries(env).filter(([key]) => !OWN.test(key)));

export function readResult(output) {
  let found;
  try { found = JSON.parse(output.slice(output.indexOf('{'))); } catch { return { agent_id: null, text: null, usage: null, error: output.trim().split('\n').at(-1)?.slice(0, 400) || 'no answer' }; }
  const use = found.usage ?? {}, done = found.status === 'SUCCESS' && Boolean(found.response);
  return { agent_id: found.conversation_id || null, text: done ? found.response : null, error: done ? null : found.error || `status ${found.status}`,
    usage: { total_input: (use.input_tokens ?? 0) + (use.cache_read_tokens ?? 0), cached: use.cache_read_tokens ?? 0, output: use.output_tokens ?? 0 } };
}

// One argument holds about 128 KB; a longer prompt is handed over as a file. A role that opens nothing runs in an empty folder, so that no
// project instructions or hooks reach it.
const ARGUMENT_BYTES = 120_000;
export async function runRole({ opens = false, shared = null, prompt, model, cwd, timeoutMs, env = process.env }) {
  const own = await mkdtemp(join(tmpdir(), 'harness-role-'));
  try {
    let text = shared ? `${shared}\n\n${prompt}` : prompt;
    if (Buffer.byteLength(text) > ARGUMENT_BYTES) { await writeFile(join(own, 'task.md'), text, { mode: 0o600 }); text = `Your whole task is in ${join(own, 'task.md')}. Read all of it, then answer as it says.`; }
    return await start({ text, model, cwd: opens ? cwd : own, timeoutMs, env });
  } finally { await rm(own, { recursive: true, force: true }); }
}

function start({ text, model, cwd, timeoutMs, env }) {
  return new Promise((done) => {
    const child = spawn('agy', ['--output-format', 'json', '--model', model, `-p=${text}`], { cwd, env: roleEnvironment(env), stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '', errors = '', late = false;
    const timer = setTimeout(() => { late = true; child.kill('SIGTERM'); }, timeoutMs);
    child.stdout.on('data', (chunk) => { output += chunk; });
    child.stderr.on('data', (chunk) => { errors = `${errors}${chunk}`.slice(-2000); });
    child.on('error', (error) => { clearTimeout(timer); done({ agent_id: null, text: null, usage: null, error: error.message }); });
    child.on('close', () => { clearTimeout(timer); const found = readResult(output || errors); done(late ? { ...found, text: null, error: `no answer within ${Math.round(timeoutMs / 1000)} seconds` } : found); });
  });
}
