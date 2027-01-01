// Runs the roles of a round, or the intent checker, through the role-runner port and records their messages the way the helper hook does.
import { createHash } from 'node:crypto';
import { appendFile, mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { loadRoleRunner } from '../providers/role-runner.mjs';

const GUIDE = new URL('../../internal-skills/stakeholder-persona/GUIDE.md', import.meta.url);
// Another task of the same roles brings its own rules.
const ROLE_GUIDES = new Set(['.harness/internal-skills/event-storming/references/roles.md', '.harness/internal-skills/tactical-design/references/model-review.md', '.harness/internal-skills/tactical-design/references/model-from-storm.md', '.harness/internal-skills/tactical-design/references/aggregates.md']);
// A guide that is not one of them would be replaced by the general one in silence: the role then answers a question nobody asked.
const ownGuide = (input) => { if (input.guide && !ROLE_GUIDES.has(input.guide)) throw new Error(`${input.guide} is not registered as the guide of a role`); return Boolean(input.guide); };
// A guide has one section per task (## `task`); a role gets those of its own task. The rest of a call is paid for by every role.
const ownSections = (guide, sections) => guide.replace(/^---\n[\s\S]*?\n---\n/, '').replace(/<!--[\s\S]*?-->\n*/g, '').split(/^(?=## )/m).filter((block) => { const name = block.match(/^## `([^`]+)`/)?.[1]; return !name || sections.includes(name); }).join('').trim();
const personaSections = (input) => (input.mode === 'intent-check' ? ['intent-check'] : ['rules', input.round === 1 ? 'round-1' : 'positions']);
// These two may look up an official page while they discuss, so their call keeps its tools.
const SEARCHING = ['LENS-SECURITY', 'LENS-FINANCE'];
const INLINE_CHARS = 120_000; // the listed documents go into the prompt up to this size, so a role answers without opening files
const ROLE_SECONDS = 240;
const ROLES_AT_ONCE = 8; // each call is a process of its own

const FINAL = 'Your final message is exactly one JSON object as the guide defines it, no fence and no prose.';
// Where the caller can put the two together, only what is wrong is written again.
const PART = 'Return one JSON object with only what changes against your earlier message: `changed` (of a model in it its `name` and, in `fields`, `values` and `operations`, those that change, each of them whole; `drop`: names of those that go; any other key as it is to be; a new model whole), `removed` (names of models that go), and `reactions`, `actor_steps`, `no_model`, `kept_by_others` or `answers` as the whole list when one changes. What you leave out stays as you gave it; a model you gave without a name is gone.';
const sentBackText = (sentBack) => (sentBack ? [`<sent_back>\nYour earlier message was sent back. Fix every problem. ${sentBack.part ? (typeof sentBack.part === 'string' ? sentBack.part : PART) : 'Return the whole object again.'}\nProblems:\n${sentBack.problems.map((item) => `- ${item}`).join('\n')}${sentBack.known ? '' : `\nYour earlier message:\n${sentBack.text ?? '(none)'}`}\n</sent_back>`] : []);

// A task with a guide of its own names first, up to `job`, what other calls get as well. That part goes out as a message of its own: a provider
// reuses whole messages it has seen, not the common beginning of two that differ.
export async function roleMessages(inputPath, sentBack = null) {
  const input = JSON.parse(await readFile(inputPath, 'utf8'));
  const own = Object.keys(input).indexOf('job');
  if (!ownGuide(input) || input.read?.length || own < 0) return { shared: null, prompt: await rolePrompt(inputPath, sentBack) };
  const { guide, sections, ...task } = input, entries = Object.entries(task), at = entries.findIndex(([key]) => key === 'job'), part = (items) => JSON.stringify(Object.fromEntries(items));
  return {
    shared: [`You are one reader of a team. The guide is your only rule source. Everything you need is included here and in the next message: open nothing. ${FINAL}`,
      `<guide>\n${ownSections(await readFile(new URL(`../../../${guide}`, import.meta.url), 'utf8'), sections ?? [])}\n</guide>`, `<input>\n${part(entries.slice(0, at))}\n</input>`].join('\n\n'),
    prompt: [`The rest of your input:`, `<input>\n${part(entries.slice(at))}\n</input>`, ...sentBackText(sentBack)].join('\n\n'),
  };
}

export async function rolePrompt(inputPath, sentBack = null) {
  const text = await readFile(inputPath, 'utf8');
  const input = JSON.parse(text);
  const guide = ownGuide(input) ? new URL(`../../../${input.guide}`, import.meta.url) : GUIDE;
  const documents = await Promise.all((Array.isArray(input.read) ? input.read : []).map(async ({ path, file, part }) => ({ path, file, part, body: await readFile(file, 'utf8').catch(() => null) })));
  const whole = documents.every((item) => item.body !== null) && documents.reduce((sum, item) => sum + item.body.length, 0) <= INLINE_CHARS;
  const { guide: own, sections, ...task } = input;
  return [`You are one reader of a team. The guide is your only rule source.${documents.length && !whole ? '' : ' Everything you need is included here: open nothing.'} ${FINAL}`,
    `<guide>\n${ownSections(await readFile(guide, 'utf8'), [...(sections ?? personaSections(input)), ...(documents.length && !whole ? ['files'] : [])])}\n</guide>`,
    // What every role gets comes before what only this one gets, so that a provider can reuse the common beginning.
    ...(whole ? documents.map((item) => `<document path=${JSON.stringify(item.path)}${item.part ? ` part=${JSON.stringify(item.part)}` : ''}>\n${item.body.trim()}\n</document>`) : []),
    `<input>\n${JSON.stringify(whole ? { ...task, read: undefined } : task)}\n</input>`,
    ...sentBackText(sentBack),
  ].join('\n\n');
}

const digest = (value) => createHash('sha256').update(JSON.stringify(value) ?? '').digest('hex').slice(0, 16);
const given = (input) => Object.fromEntries(Object.entries(input).filter(([key]) => !['guide', 'sections', 'job', 'task'].includes(key)).map(([key, value]) => [key, digest(value)]));
const follows = (name, base) => name === base || (name.startsWith(`${base}-`) && /^\d+$/.test(name.slice(base.length + 1)));
// What a role still has to be told in a conversation where it knows the rest.
export async function nextMessage(input, earlier, sentBack) {
  const now = given(input), sections = (input.sections ?? []).filter((name) => !earlier.sections.includes(name)), changed = Object.fromEntries(Object.entries(input).filter(([key]) => now[key] && now[key] !== earlier.given[key])), gone = Object.keys(earlier.given).filter((key) => !(key in now));
  const guide = sections.length && ownGuide(input) ? ownSections(await readFile(new URL(`../../../${input.guide}`, import.meta.url), 'utf8'), sections).split(/^(?=## )/m).slice(1).join('').trim() : null;
  return [...(guide ? [`<guide>\n${guide}\n</guide>`] : []),
    ...(earlier.name === input.job && !Object.keys(changed).length ? [] : [`The work goes on with the task \`${(input.sections ?? []).at(-1) ?? input.task ?? input.job}\`. This is new, or replaces what you had under the same name; everything else you were given still holds.${gone.length ? ` No longer given: ${gone.join(', ')}.` : ''}\n<input>\n${JSON.stringify({ job: input.job, ...changed })}\n</input>`]),
    ...sentBackText(sentBack && { ...sentBack, text: null, known: true }), FINAL].join('\n\n');
}

// `jobs`: [{ name, input, sent_back, follows }]; `follows`: the name of the work whose role goes on here, when it can. Returns null when the provider has no runner, else one result per job.
export async function runRoles({ jobs, binding, directory, load = loadRoleRunner, seconds = ROLE_SECONDS }) {
  const runner = binding?.provider && binding.model ? await load(binding.provider) : null;
  if (!runner) return null;
  const cwd = join(directory, 'roles');
  await mkdir(cwd, { recursive: true });
  const record = join(directory, 'subagents.jsonl'), sessions = join(directory, 'role-sessions.jsonl');
  const begun = runner.continues ? (await readFile(sessions, 'utf8').catch(() => '')).split('\n').flatMap((item) => { try { return [JSON.parse(item)]; } catch { return []; } }).filter((item) => item.provider === binding.provider && item.model === binding.model) : [];
  const line = (value) => appendFile(record, `${JSON.stringify({ ...value, agent_type: 'stakeholder_persona', runner: true, recorded_at: new Date().toISOString() })}\n`);
  const results = [], waiting = jobs.map((job, index) => [job, index]);
  const one = async (job, index) => {
    const local = `role-${job.name}-${Date.now()}-${index}`;
    await line({ event: 'SubagentStart', agent_id: local });
    const input = JSON.parse(await readFile(job.input, 'utf8')), { shared, prompt } = await roleMessages(job.input, job.sent_back);
    const opens = (input.read?.length > 0 && !prompt.includes('\n<document path=')) || (!input.guide && SEARCHING.includes(input.persona_id));
    const call = { model: binding.model, effort: binding.reasoning_effort, cwd, timeoutMs: seconds * 1000 };
    const earlier = opens ? null : job.sent_back ? begun.findLast((item) => item.name === job.name) : job.follows ? begun.findLast((item) => follows(item.name, job.follows)) : null;
    const went = earlier ? await runner.runRole({ ...call, prompt: await nextMessage({ job: job.name, ...input }, earlier, job.sent_back), resume: earlier.session }) : null;
    // A conversation that is gone is no reason to fail: the role then gets everything once more.
    const result = went && (went.agent_id || went.text !== null) ? went : await runner.runRole({ ...call, prompt, shared, opens });
    if (runner.continues && result.session?.id && result.text !== null && !opens) await appendFile(sessions, `${JSON.stringify({ name: job.name, provider: binding.provider, model: binding.model, session: result.session, sections: [...new Set([...(went === result ? earlier.sections : []), ...(input.sections ?? [])])], given: given(input) })}\n`);
    await line({ event: 'SubagentStop', agent_id: local, ...(result.agent_id ? { thread_id: result.agent_id } : {}), ...(result.usage ? { usage: result.usage } : {}), ...(result.error ? { error: result.error } : { result: result.text }) });
    return { ...job, agent_id: local, text: result.text, error: result.error, usage: result.usage };
  };
  await Promise.all(Array.from({ length: Math.min(ROLES_AT_ONCE, jobs.length) }, async () => { while (waiting.length) { const [job, index] = waiting.shift(); results[index] = await one(job, index); } }));
  return results;
}
