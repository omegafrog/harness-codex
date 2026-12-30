// Runs the roles of a round, or the intent checker, through the role-runner port and records their messages the way the helper hook does.
import { appendFile, mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { loadRoleRunner } from '../providers/role-runner.mjs';

const GUIDE = new URL('../../internal-skills/stakeholder-persona/GUIDE.md', import.meta.url);
// Another task of the same roles brings its own rules.
const ROLE_GUIDES = new Set(['.harness/internal-skills/event-storming/references/roles.md']);
const INLINE_CHARS = 120_000; // the listed documents go into the prompt up to this size, so a role answers without opening files
const ROLE_SECONDS = 240;
const ROLES_AT_ONCE = 8; // each call is a process of its own

export async function rolePrompt(inputPath, sentBack = null) {
  const text = await readFile(inputPath, 'utf8');
  const input = JSON.parse(text);
  const guide = ROLE_GUIDES.has(input.guide) ? new URL(`../../../${input.guide}`, import.meta.url) : GUIDE;
  const documents = await Promise.all((Array.isArray(input.read) ? input.read : []).map(async ({ path, file }) => ({ path, file, body: await readFile(file, 'utf8').catch(() => null) })));
  const whole = documents.every((item) => item.body !== null) && documents.reduce((sum, item) => sum + item.body.length, 0) <= INLINE_CHARS;
  return ['You are the stakeholder_persona, a fresh read-only participant that speaks as one role card about the request, or checks the outcome against the user\'s intent. The GUIDE below is your only rule source. Your entire final message is exactly one JSON object as the GUIDE defines, with no markdown fence or prose.',
    `The input${documents.length && whole ? ' and every document its `read` lists are' : ' is'} included here in full: do not open them again.`,
    `<guide>\n${(await readFile(guide, 'utf8')).trim()}\n</guide>`,
    `<input>\n${text.trim()}\n</input>`,
    ...(whole ? documents.map((item) => `<document path=${JSON.stringify(item.path)}>\n${item.body.trim()}\n</document>`) : []),
    ...(sentBack ? [`<sent_back>\nYour earlier message was sent back. Fix every problem and return the whole object again.\nProblems:\n${sentBack.problems.map((item) => `- ${item}`).join('\n')}\nYour earlier message:\n${sentBack.text ?? '(none)'}\n</sent_back>`] : []),
  ].join('\n\n');
}

// `jobs`: [{ name, input, sent_back }]. Returns null when the provider has no runner, else one result per job.
export async function runRoles({ jobs, binding, directory, load = loadRoleRunner, seconds = ROLE_SECONDS }) {
  const runner = binding?.provider && binding.model ? await load(binding.provider) : null;
  if (!runner) return null;
  const cwd = join(directory, 'roles');
  await mkdir(cwd, { recursive: true });
  const record = join(directory, 'subagents.jsonl');
  const line = (value) => appendFile(record, `${JSON.stringify({ ...value, agent_type: 'stakeholder_persona', runner: true, recorded_at: new Date().toISOString() })}\n`);
  const results = [], waiting = jobs.map((job, index) => [job, index]);
  const one = async (job, index) => {
    const local = `role-${job.name}-${Date.now()}-${index}`;
    await line({ event: 'SubagentStart', agent_id: local });
    const result = await runner.runRole({ prompt: await rolePrompt(job.input, job.sent_back), model: binding.model, effort: binding.reasoning_effort, cwd, timeoutMs: seconds * 1000 });
    await line({ event: 'SubagentStop', agent_id: local, ...(result.agent_id ? { thread_id: result.agent_id } : {}), ...(result.usage ? { usage: result.usage } : {}), ...(result.error ? { error: result.error } : { result: result.text }) });
    return { ...job, agent_id: local, text: result.text, error: result.error, usage: result.usage };
  };
  await Promise.all(Array.from({ length: Math.min(ROLES_AT_ONCE, jobs.length) }, async () => { while (waiting.length) { const [job, index] = waiting.shift(); results[index] = await one(job, index); } }));
  return results;
}
