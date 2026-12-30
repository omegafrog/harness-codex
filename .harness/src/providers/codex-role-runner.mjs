import { spawn } from 'node:child_process';

// Codex starts one helper per model response, whatever it is told, and each response reads the caller's whole context again.
// The role runs outside the workflow: no hooks, no project instructions, no helpers of its own and nothing but reading.
const ARGS = ['exec', '--json', '--ephemeral', '--skip-git-repo-check', '-s', 'read-only', '-c', 'project_doc_max_bytes=0', '--disable', 'hooks', '--disable', 'multi_agent', '--disable', 'apps', '--disable', 'plugins'];

export function roleEnvironment(env) {
  return Object.fromEntries(Object.entries(env).filter(([key]) => !/^(?:HARNESS_|CODEX_THREAD_ID$|CLAUDE)/.test(key)));
}

export function readEvents(output) {
  const found = { agent_id: null, text: null, usage: null, error: null };
  for (const line of output.split('\n')) {
    let event;
    try { event = JSON.parse(line); } catch { continue; }
    if (event.type === 'thread.started') found.agent_id = event.thread_id;
    if (event.type === 'item.completed' && event.item?.type === 'agent_message') found.text = event.item.text;
    if (event.type === 'turn.completed') found.usage = { total_input: event.usage?.input_tokens ?? 0, cached: event.usage?.cached_input_tokens ?? 0, output: event.usage?.output_tokens ?? 0 };
    if (event.type === 'turn.failed' || event.type === 'error') found.error = event.error?.message ?? event.message ?? event.type;
  }
  return found;
}

export function runRole({ prompt, model, effort, cwd, timeoutMs, env = process.env }) {
  return new Promise((done) => {
    const child = spawn('codex', [...ARGS, '-m', model, '-c', `model_reasoning_effort=${JSON.stringify(effort)}`, '-'], { cwd, env: roleEnvironment(env), stdio: ['pipe', 'pipe', 'pipe'] });
    let output = '', errors = '', late = false;
    const timer = setTimeout(() => { late = true; child.kill('SIGTERM'); }, timeoutMs);
    child.stdout.on('data', (chunk) => { output += chunk; });
    child.stderr.on('data', (chunk) => { errors = `${errors}${chunk}`.slice(-2000); });
    child.stdin.on('error', () => {});
    child.on('error', (error) => { clearTimeout(timer); done({ agent_id: null, text: null, usage: null, error: error.message }); });
    child.on('close', (code) => {
      clearTimeout(timer);
      const found = readEvents(output);
      if (late) done({ ...found, text: null, error: `no answer within ${Math.round(timeoutMs / 1000)} seconds` });
      else if (code !== 0) done({ ...found, text: null, error: found.error ?? (errors.trim().split('\n').at(-1) || `exit ${code}`) });
      else done({ ...found, error: found.text === null ? found.error ?? 'no final message' : null });
    });
    child.stdin.end(prompt);
  });
}
