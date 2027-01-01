import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// Codex starts one helper per model response, whatever it is told, and each response reads the caller's whole context again.
// The role runs outside the workflow: no hooks, no project instructions, no helpers of its own and nothing but reading.
const ARGS = ['exec', '--json', '--skip-git-repo-check', '-s', 'read-only', '-c', 'project_doc_max_bytes=0', '--disable', 'hooks', '--disable', 'multi_agent', '--disable', 'apps', '--disable', 'plugins'];

// A role that got everything in its prompt needs no tools, no way to ask for permission, no skills or servers of the user and no instructions
// for working on code. Codex puts all of that into every call, about 12,000 tokens. `codex debug prompt-input` shows what is left.
const OFF = ['shell_tool', 'unified_exec', 'image_generation', 'view_image', 'goals', 'sleep_tool', 'tool_suggest', 'workspace_dependencies'];
const BARE = ['--ignore-user-config', ...OFF.flatMap((name) => ['--disable', name]), ...['web_search="disabled"', 'agents.enabled=false', 'approval_policy="never"', 'include_permissions_instructions=false', 'include_environment_context=false', 'skills.include_instructions=false',
  `model_instructions_file=${JSON.stringify(fileURLToPath(new URL('../../internal-skills/stakeholder-persona/references/runner-instructions.md', import.meta.url)))}`].flatMap((value) => ['-c', value])];

// A role that corrects or looks again goes on in its conversation: what it read is taken from the cache. A new one pays for all of it again,
// also when it begins with the same words.
export const continues = true;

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

// `opens`: the prompt names documents that the role has to open itself.
// `shared`: what other calls get too. It goes in as the instructions of the developer, a message of its own; one argument holds about 128 KB.
const SHARED_BYTES = 100_000;
export async function runRole({ opens = false, shared = null, resume = null, ...rest }) {
  if (resume) return start(rest, BARE, resume);
  const apart = shared && !opens && Buffer.byteLength(JSON.stringify(shared)) <= SHARED_BYTES, whole = { ...rest, prompt: shared ? `${shared}\n\n${rest.prompt}` : rest.prompt };
  const found = opens ? null : apart ? await start(rest, [...BARE, '-c', `developer_instructions=${JSON.stringify(shared)}`]) : await start(whole, BARE);
  // Another version of Codex may not know one of the switches: it then stops before it starts a conversation.
  return found && (found.agent_id || found.text !== null) ? found : start(whole, []);
}

function start({ prompt, model, effort, cwd, timeoutMs, env = process.env }, bare, resume = null) {
  return new Promise((done) => {
    const child = spawn('codex', [...ARGS, ...bare, '-m', model, '-c', `model_reasoning_effort=${JSON.stringify(effort)}`, ...(resume ? ['resume', resume.id] : []), '-'], { cwd, env: roleEnvironment(env), stdio: ['pipe', 'pipe', 'pipe'] });
    let output = '', errors = '', late = false;
    const timer = setTimeout(() => { late = true; child.kill('SIGTERM'); }, timeoutMs);
    child.stdout.on('data', (chunk) => { output += chunk; });
    child.stderr.on('data', (chunk) => { errors = `${errors}${chunk}`.slice(-2000); });
    child.stdin.on('error', () => {});
    child.on('error', (error) => { clearTimeout(timer); done({ agent_id: null, text: null, usage: null, error: error.message }); });
    child.on('close', (code) => {
      clearTimeout(timer);
      const found = readEvents(output), sum = found.usage;
      // Codex counts a conversation as a whole; what this message cost is what came on top.
      if (sum) { found.session = { id: found.agent_id, usage: sum }; if (resume) found.usage = Object.fromEntries(Object.entries(sum).map(([key, value]) => [key, Math.max(0, value - (resume.usage?.[key] ?? 0))])); }
      if (late) done({ ...found, text: null, error: `no answer within ${Math.round(timeoutMs / 1000)} seconds` });
      else if (code !== 0) done({ ...found, text: null, error: found.error ?? (errors.trim().split('\n').at(-1) || `exit ${code}`) });
      else done({ ...found, error: found.text === null ? found.error ?? 'no final message' : null });
    });
    child.stdin.end(prompt);
  });
}
