#!/usr/bin/env node
// Runs event storming over the approved requirements step by step and keeps its state; see .harness/internal-skills/event-storming/GUIDE.md.
import { appendFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cliContext } from '../../.harness/src/workflow/cli-context.mjs';
import { findExecutionInput } from '../../.harness/src/workflow/execution-input.mjs';
import { ROLES, updateLedger, readLedger } from '../../.harness/src/stakeholders/discussion.mjs';
import { EVENT_STORMING_DOCUMENT, STORM_VERSION, activities, emptyStorm, joinSameGaps, recordStormAnswers, recordStormReply, requirementsGap, sameRefusal, stormDocument, stormJobs, stormReview, stormQuestions, stormStep } from '../../.harness/src/stakeholders/event-storming.mjs';
import { EVENT_STORMING_BOARD, stormBoard } from '../../.harness/src/stakeholders/storm-board.mjs';
import { DESIGN_PARTS_GUIDE, startDesignParts } from '../../.harness/src/workflow/design-parts.mjs';
import { QUESTIONS_FILE } from '../../.harness/src/stakeholders/issue-questions.mjs';
import { runRoles } from '../../.harness/src/stakeholders/run-roles.mjs';
import { loadRoleRunner } from '../../.harness/src/providers/role-runner.mjs';

const USAGE = `Usage: harness-event-storming.mjs <command> --execution-id <the execution id of your assignment>
  run                         does the next step (split, find, timeline, check, discuss, build, read, amend, update, probe or recheck) and names what follows
  answer --input <file.json>  records what the user answered: {"decisions":[{"gap","option"|"rule","source"}],"confirm":"<question id>","changes":[{"biz","text"}],"individually":true}
  write  --document <path>    writes the confirmed document
  board  --out <file.html>    draws the present result as a wall of sticky notes (needs no --execution-id); \`run\` does it by itself
`;
const CARDS = join(dirname(fileURLToPath(import.meta.url)), '../internal-skills/stakeholder-analysis/references/lenses');
const ROLE_SECONDS = 540;
const [command, ...rest] = process.argv.slice(2);
const flags = {};
for (let i = 0; i < rest.length; i += 2) flags[rest[i].replace(/^--/, '')] = rest[i + 1];
const print = (value) => process.stdout.write(typeof value === 'string' ? value : `${JSON.stringify(value, null, 1)}\n`);

const NEXT = {
...Object.fromEntries(Object.entries({ split: 'the activities still have to be split into flows', find: 'the roles still have to look for events', timeline: 'the events still have to be put on the timeline', check: 'the open points still have to be compared with the requirements', discuss: 'the roles still have to discuss the open points', build: 'commands, actors and policies still have to be added', read: 'the roles still have to read the whole', amend: 'what the roles object to still has to be put right', update: 'changed activities still have to be brought up to date', probe: 'the roles still have to look at what changed and what is new', recheck: 'what was asked still has to be compared with what came of it' }).map(([step, why]) => [step, `run again: ${why}`])),
  ask: 'return action_required / USER_DECISION_REQUIRED with an empty `questions`; the runner puts in the questions written by this command',
  confirm: 'return action_required / USER_DECISION_REQUIRED with an empty `questions`; the runner puts in the question written by this command',
  return: 'return blocked / DEPENDENCY_INCOMPLETE with `owner_stage: requirements` and `gap` below, word for word, as `dependency_gap`',
  done: 'the user confirmed the result: `write` the document, then do the first part of the design (GUIDE step 5)',
};

async function main() {
  const root = process.cwd(), planSetId = command ? cliContext(root).plan_set_id : null;
  if (!['run', 'answer', 'write', 'board'].includes(command) || !planSetId) return print(USAGE);
  const execution = flags['execution-id'];
  if (command !== 'board' && !/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(execution ?? '')) throw new Error('--execution-id <the execution id of your assignment> is required');
  const directory = join(root, '.io/runtime/executions', execution ?? 'none'), home = join(root, '.io/runtime/stakeholders', planSetId, 'event-storming');
  const path = join(home, 'storm.json'), shown = join(home, EVENT_STORMING_DOCUMENT), board = join(home, EVENT_STORMING_BOARD);
  const text = await readFile(join(root, 'docs/specs', planSetId, 'requirements.md'), 'utf8');
  const analysis = await readFile(join(root, 'docs/specs', planSetId, 'stakeholder-analysis.md'), 'utf8').catch(() => '');
  const parts = activities(text, analysis);
  if (!parts) throw new Error('requirements.md has no activities with rule headings; event storming does not apply');
  const draw = async (storm, file) => { await mkdir(dirname(file), { recursive: true }); await writeFile(file, stormBoard(storm, parts, { requirements: relative(dirname(file), join(root, 'docs/specs', planSetId, 'requirements.md')) })); };
  if (command === 'board') {
    const storm = await readLedger(path), file = resolve(flags.out ?? board);
    if (!storm) throw new Error('There is no event storming result yet');
    if (!file.endsWith('.html')) throw new Error('--out must be an .html file');
    await draw(storm, file);
    return print({ board: file });
  }
  const change = (work) => updateLedger(path, async (before) => { const storm = before?.version === STORM_VERSION ? before : emptyStorm(); return { ledger: storm, output: await work(storm) }; });
  // What follows from the state: the document to look at, and the questions the runner puts into the submission.
  const outcome = async (storm) => {
    const step = stormStep(storm, parts);
    await mkdir(home, { recursive: true });
    await writeFile(shown, stormDocument(storm, parts));
    await writeFile(join(home, 'event-storming-review.md'), stormReview(storm));
    await draw(storm, board);
    if (['ask', 'confirm'].includes(step)) await writeFile(join(directory, QUESTIONS_FILE), `${JSON.stringify(stormQuestions(storm, parts, execution, shown, board), null, 1)}\n`);
    else await rm(join(directory, QUESTIONS_FILE), { force: true });
    return { step, document: shown, board, ...(step === 'return' ? { gap: requirementsGap(storm) } : {}), next: NEXT[step] };
  };
  if (command === 'answer') {
    const input = JSON.parse(await readFile(flags.input, 'utf8'));
    // What the user said without being asked has no question id: the execution that brought it stands for it.
    if (Array.isArray(input.decisions)) input.decisions = input.decisions.map((item) => ({ ...item, source: item?.source || execution }));
    return print(await change(async (storm) => { const skipped = recordStormAnswers(storm, parts, input); return { ...await outcome(storm), ...(skipped.length ? { skipped_refs: skipped, skipped_why: 'no rule of the present requirements; correct an id you mistyped, otherwise go on' } : {}) }; }));
  }
  if (command === 'write') {
    const storm = await readLedger(path);
    if (!storm || stormStep(storm, parts) !== 'done') throw new Error('The user has not confirmed the event storming result yet; run `run` and follow `next`');
    const target = resolve(flags.document ?? '');
    if (!target.endsWith(`docs/specs/${planSetId}/${EVENT_STORMING_DOCUMENT}`)) throw new Error(`--document must end with docs/specs/${planSetId}/${EVENT_STORMING_DOCUMENT}`);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, stormDocument(storm, parts));
    startDesignParts(root, planSetId, storm.confirmed_by);
    return print({ written: target, next: `read ${DESIGN_PARTS_GUIDE} and go on with its step 2` });
  }
  const cards = {};
  for (const [id, role] of Object.entries(ROLES)) cards[id] = await readFile(join(CARDS, role.card), 'utf8');
  const planned = await change(async (storm) => {
    const step = stormStep(storm, parts), jobs = [];
    for (const job of stormJobs(storm, parts, step, cards)) {
      const file = join(home, `${job.name}.json`);
      await mkdir(home, { recursive: true });
      await writeFile(file, `${JSON.stringify(job.input, null, 1)}\n`);
      jobs.push({ name: job.name, input: file });
    }
    return { step, jobs };
  });
  if (!planned.jobs.length) return print(await outcome(await readLedger(path) ?? emptyStorm()));
  const binding = await findExecutionInput(root, execution).then(async (found) => JSON.parse(await readFile(join(root, found.path), 'utf8')).context.workspace.persona_binding ?? null).catch(() => null);
  const runner = binding && await loadRoleRunner(binding.provider);
  // The same job sent back twice for the same reason is not helped by a third time.
  const seenPath = join(directory, 'sent-back.json'), seen = JSON.parse(await readFile(seenPath, 'utf8').catch(() => '{}'));
  const STUCK = 'the same jobs were sent back twice for the same reason: do not run again, return failed with these reasons';
  const judge = (name, found) => {
    if (found.length) seen[name] = { problems: found, stuck: sameRefusal(seen[name]?.problems, found) }; else delete seen[name];
    return Boolean(seen[name]?.stuck);
  };
  const problems = {};
  const record = (job, reply) => change(async (storm) => recordStormReply(storm, parts, job, reply));
  const held = planned.jobs.filter((job) => seen[job.name]?.stuck);
  if (held.length) return print({ step: planned.step, not_answered: Object.fromEntries(held.map((job) => [job.name, seen[job.name].problems])), next: STUCK });
  let owed = planned.jobs;
  if (runner) {
    for (let attempt = 1; owed.length && attempt <= 2; attempt += 1) {
      const done = await runRoles({ jobs: owed, binding, directory, seconds: ROLE_SECONDS });
      const again = [];
      for (const job of done) {
        const found = job.error ? [job.error] : await record(job, job.text);
        delete problems[job.name];
        // Why an answer was sent back can be read afterwards.
        if (found.length) await appendFile(join(directory, 'sent-back.jsonl'), `${JSON.stringify({ at: new Date().toISOString(), job: job.name, problems: found })}\n`);
        if (!found.length) judge(job.name, found);
        if (found.length) { problems[job.name] = found; if (job.error || !judge(job.name, found)) again.push({ name: job.name, input: job.input, ...(job.error ? {} : { sent_back: { problems: found, text: job.text } }) }); }
      }
      owed = again;
    }
    await writeFile(seenPath, JSON.stringify(seen));
    if (Object.keys(problems).some((name) => seen[name]?.stuck)) return print({ step: planned.step, not_answered: problems, next: STUCK });
  } else {
    // The worker starts the roles with its own agent tool; what they answered is recorded when it runs this again.
    const lines = (await readFile(join(directory, 'subagents.jsonl'), 'utf8').catch(() => '')).split('\n').flatMap((line) => { try { return [JSON.parse(line)]; } catch { return []; } });
    const replies = lines.filter((line) => line.event === 'SubagentStop' && /stakeholder_persona/.test(line.agent_type ?? '') && typeof line.result === 'string').reverse();
    const again = [];
    for (const job of owed) {
      const reply = replies.find((line) => line.result.includes(`"${job.name}"`));
      const found = reply ? await record(job, reply.result) : null;
      if (!found || found.length) { again.push(job); if (found) problems[job.name] = found; }
    }
    if (again.length) return print({ step: planned.step, start: again.map((job) => ({ input: job.input, ...(problems[job.name] ? { problems: problems[job.name] } : {}) })), next: 'start one fresh stakeholder_persona agent per `input`, all at once, each told only its path (and its problems), wait for all, then run this again' });
    owed = again;
  }
  if (owed.length) return print({ step: planned.step, not_answered: problems, next: 'run once more; when the same jobs fail again, return failed with these reasons' });
  return print(await change(async (storm) => { if (planned.step === 'discuss') joinSameGaps(storm); return outcome(storm); }));
}

main().catch((error) => { process.stderr.write(`${error.message}\n`); process.exitCode = 1; });
