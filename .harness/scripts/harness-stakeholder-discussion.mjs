#!/usr/bin/env node
// Runs the stakeholder discussion over one ledger: round inputs, replies, decisions, the intent check and the document sections.
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cliContext } from '../../.harness/src/workflow/cli-context.mjs';
import { RERUN_FEEDBACK } from '../../.harness/src/workflow/answer-text.mjs';
import { findExecutionInput } from '../../.harness/src/workflow/execution-input.mjs';
import { listBaseline, uncoveredChapters, numberedLines, rulesOfRead, writeBaseline } from '../../.harness/src/stakeholders/baseline.mjs';
import {
  CONFIRM_FIRST, ROLES, acceptDifferences, addIssues, awaited, checkInput, collectReplies, concernsOf, decisionText, intentConfirmed, interviewOpen, openFinalRound, openRounds, owes, questionPlan, readLedger, recordCheck, recordDecisions, discussAgain, roundOne, recordReply, roundInput, setIssues, startDiscussion, toConfirm, updateLedger, writeSections,
} from '../../.harness/src/stakeholders/discussion.mjs';
import { INTERVIEW_FIRST, confirmInterview, interviewLines, interviewOwed, takeInterview } from '../../.harness/src/stakeholders/interview.mjs';
import { loadRoleRunner } from '../../.harness/src/providers/role-runner.mjs';
import { runRoles } from '../../.harness/src/stakeholders/run-roles.mjs';
import { QUESTIONS_FILE, issueQuestions, issueWordingProblems } from '../../.harness/src/stakeholders/issue-questions.mjs';

const USAGE = `Usage: harness-stakeholder-discussion.mjs <command> [--ledger <discussion.json>]
  sources --root <workspace>           lists the base-branch documents the roles can read
  start  --root <workspace> --input <{request,specs,attachments,ideas,topics_left_out,intent}.json> [--restart true --execution-id <id>]
  interview --execution-id <id> --input <{specs,attachments,moments:[{id,name,state,text,source,settled,goal}],remove:[id],order,items,handled:[{input,into|why}],questions,stopped}.json>
                                       records what the user said and writes the next questions, or the question that confirms the whole
  confirm --execution-id <id> --input <{source,changes:[{id,text,kind,measure,measure_quote,withdrawn}],handled:[{input,items|why}],ideas}.json> [--restart true]
                                       records the user's answers on the intent
  run    --round 1|2|3 --execution-id <id>   runs what is still owed of a round and goes on as far as no decision is needed
  input  --round 1|2|3                 writes one input file per role and prints the paths
  collect --round 1|2|3 --execution-id <id>   waits for the started roles and records their final messages
  reply  --round 1|2|3 --persona <LENS-id> --reply <file>
  issues --input <{issues,not_discussed,concerns_settled}.json> | --add true --input <{issues}.json>
  plan                                 what is open, and what each role stands for
  ask    --execution-id <id> --input <{recommend:[{issue_id,option_id,why}],bundle_why,individually}.json>
                                       writes the questions on the issues; the runner puts them into your submission
  decide --execution-id <id> --input <{decisions}.json>
  check-input                          writes the input file of the intent check
  check  --execution-id <id> [--accept <{INT-01: answer id}.json>]
                                       records the checker's final message, or the user's acceptance
  write  --document <stakeholder-analysis.md>
`;
const CARDS = join(dirname(fileURLToPath(import.meta.url)), '../internal-skills/stakeholder-analysis/references/lenses');
const [command, ...rest] = process.argv.slice(2);
const flags = {};
for (let i = 0; i < rest.length; i += 2) flags[rest[i].replace(/^--/, '')] = rest[i + 1];
const print = (value) => process.stdout.write(typeof value === 'string' ? value : `${JSON.stringify(value, null, 2)}\n`);
const json = async (path) => JSON.parse(await readFile(path, 'utf8'));

async function main() {
  // The workspace has one plan set, so its ledger is found without being named.
  const planSetId = flags.ledger ? null : cliContext(process.cwd()).plan_set_id;
  if (!command || !flags.ledger && !planSetId) return print(USAGE);
  const path = resolve(flags.ledger ?? join('.io/runtime/stakeholders', planSetId, 'discussion.json'));
  const change = (work) => updateLedger(path, async (ledger) => {
    if (!ledger && command !== 'start') throw new Error('No discussion yet; run start first');
    return work(ledger);
  });
  const file = async (name, value) => { const target = join(dirname(path), name); await mkdir(dirname(target), { recursive: true }); await writeFile(target, `${JSON.stringify(value, null, 1)}\n`); return target; };
  const execution = () => {
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(flags['execution-id'] ?? '')) throw new Error('--execution-id <the execution id of your assignment> is required');
    return join(dirname(path), '../../executions', flags['execution-id']);
  };
  // What the user said to this execution: answers to questions and the instruction it was started with. A plain confirmation has nothing to place.
  const read = (name) => json(join(execution(), name)).catch((error) => { if (error.code === 'ENOENT') return null; throw error; });
  const userSources = async () => [...(await read('answers.json') ?? []).map((item) => item.question_id), ...((await read('feedback.json'))?.inbound?.trim?.() ? [`${flags['execution-id']}:feedback`] : [])];
  const userWords = async () => {
    const answers = (await read('answers.json') ?? []).filter((item) => !/\(confirm\)$/.test(item.answer)).map((item) => ({ input: item.question_id, words: item.answer }));
    const inbound = (await read('feedback.json'))?.inbound;
    return [...answers, ...(typeof inbound === 'string' && inbound.trim() ? [{ input: 'feedback', words: inbound.trim() }] : [])];
  };
  const helpers = async () => (await readFile(join(execution(), 'subagents.jsonl'), 'utf8').catch(() => '')).split('\n').flatMap((line) => { try { return [JSON.parse(line)]; } catch { return []; } }).filter((line) => line.agent_type === 'stakeholder_persona');
  const messages = async () => (await helpers()).filter((line) => line.event === 'SubagentStop' && typeof line.result === 'string');
  const roundFiles = (round) => change(async (before) => {
    const ledger = round === 3 ? openFinalRound(before) : before;
    const inputs = {};
    for (const [id, role] of Object.entries(ROLES)) {
      const input = roundInput(ledger, id, round, await readFile(join(CARDS, role.card), 'utf8'));
      if (input.read) input.read = await rulesOfRead(input.read);
      if (round > 1 && !input.issues.length && !input.left_out) continue; // nothing to answer: this role is not run
      inputs[id] = await file(`round-${round}-${id}.json`, input);
    }
    return { ledger, output: inputs };
  });
  const binding = async () => {
    try { const root = process.cwd(); return JSON.parse(await readFile(join(root, (await findExecutionInput(root, flags['execution-id'])).path), 'utf8')).context.workspace.persona_binding ?? null; } catch { return null; }
  };
  // The binding when this provider can run the roles as processes; null when the worker starts them with its own agent tool.
  const runner = async () => { const use = flags['execution-id'] ? await binding() : null; return use && await loadRoleRunner(use.provider) ? use : null;
  };
  const collected = (ledger, round, stops) => { const output = collectReplies(ledger, round, stops); return { ledger, output: { ...output, ...(round === 1 && !output.missing.length ? { concerns: concernsOf(ledger).map(({ id, stance, opinion }) => ({ id, stance, opinion })) } : {}) } }; };
  const START = 'start one stakeholder_persona agent per path in `inputs`, each told only its path, then `collect` this round';
  const FORM = 'form the issues (section 1) and record them with `issues`';
  const heard = (ledger) => Object.keys(ledger.proposals).length > 0 && !openRounds(ledger).some((item) => item.endsWith(': 1라운드'));
  const planOf = (ledger) => {
    if (heard(ledger) && !ledger.issues.length && openRounds(ledger).length) return { missing: openRounds(ledger), ...roundOne(ledger), next: FORM };
    const missing = openRounds(ledger), plan = questionPlan(ledger), decided = ledger.issues.filter((issue) => issue.decision).map((issue) => ({ issue_id: issue.issue_id, name: issue.name, decision: decisionText(issue) }));
    const done = ledger.issues.length && !missing.length && !plan.bundle.length && !plan.individual.length;
    return { missing, ...plan, ...(decided.length ? { decided } : {}), ...(done ? { next: 'Every issue is decided. An answer not recorded yet goes in with decide, which also runs the intent check; do not discuss again' } : !missing.length && ledger.issues.length ? { next: 'ask the user (section 4)' } : {}) };
  };
  // One call runs a round from the inputs to the recorded replies, and goes on to the last round when nothing has to be decided in between.
  const runRound = async (round) => {
    const inputs = await roundFiles(round), use = await runner();
    if (!use) return { round, inputs, next: START };
    let ledgerNow = await readLedger(path);
    let jobs = Object.entries(inputs).filter(([id]) => owes(ledgerNow, id, round)).map(([id, input]) => ({ name: `${round}-${id}`, persona: id, input }));
    let output = null;
    const failed = {};
    for (let attempt = 1; jobs.length && attempt <= 2; attempt += 1) {
      const done = await runRoles({ jobs, binding: use, directory: execution() });
      if (!done) return { round, inputs, next: START };
      const recorded = await messages();
      output = await change((ledger) => collected(ledger, round, recorded));
      jobs = done.flatMap((job) => {
        const result = output.results[job.persona];
        delete failed[job.persona];
        if (job.error) failed[job.persona] = job.error;
        if (!job.error && result && result.status !== 'retry') return [];
        return [{ name: job.name, persona: job.persona, input: job.input, ...(job.error ? {} : { sent_back: { problems: result?.problems ?? ['the message was not one JSON object with your persona_id'], text: job.text } }) }];
      });
    }
    ledgerNow = await readLedger(path);
    const missing = openRounds(ledgerNow);
    if (jobs.length && missing.some((item) => item.endsWith(`: ${round}라운드`))) return { ...output, missing, not_answered: jobs.map((job) => ({ persona_id: job.persona, ...(failed[job.persona] ? { error: failed[job.persona] } : {}) })), inputs: Object.fromEntries(jobs.map((job) => [job.persona, job.input])), next: START };
    if (round === 1) return { ...output, ...(heard(ledgerNow) ? roundOne(ledgerNow) : {}), missing, next: FORM };
    if (missing.length && missing.every((item) => item.endsWith(': 3라운드'))) return runRound(3);
    if (missing.length) return { round, missing, next: 'make an issue of each objection with `issues --add true`' };
    return planOf(ledgerNow);
  };
  const CHECKED = 'when `open` is empty the stage is done: return completed/OK (the runner writes the sections). Otherwise section 5';
  const intentCheck = async () => {
    const input = await change(async (ledger) => ({ ledger, output: await file('intent-check.json', checkInput(ledger)) }));
    const use = await runner();
    let sentBack = null, last = null;
    for (let attempt = 1; use && attempt <= 2; attempt += 1) {
      const done = await runRoles({ jobs: [{ name: 'intent-check', input, sent_back: sentBack }], binding: use, directory: execution() });
      if (!done) break;
      [last] = done;
      if (last.error) continue;
      const output = await change((ledger) => { const result = recordCheck(ledger, last.text); return { ledger, output: result }; });
      if (output.status !== 'retry') return { intent_check: output, next: CHECKED };
      sentBack = { problems: output.problems, text: last.text };
    }
    return { ...(last?.error ? { error: last.error } : {}), input, next: 'start one fresh stakeholder_persona told only this `input` path, wait for it, then run `check --execution-id <id>`' };
  };
  if (command === 'sources') return print(await listBaseline(resolve(flags.root ?? process.cwd())));
  if (command === 'start') {
    // Checked before the input: what the roles said and the user decided is continued, and only a run the user started with a new instruction clears decisions.
    const earlier = await readLedger(path);
    if (Object.keys(earlier?.proposals ?? {}).length && flags.restart !== 'true') throw new Error('A discussion of this idea is recorded. Run plan and go on from the step it names; only a user who asks to discuss again restarts it (--restart true)');
    if (flags.restart === 'true' && earlier?.issues?.some((issue) => issue.decision)) {
      const root = resolve(flags.root ?? process.cwd());
      const revision = flags['execution-id'] && JSON.parse(await readFile(join(root, (await findExecutionInput(root, flags['execution-id'])).path), 'utf8')).context?.user_revision === true
        && (await read('feedback.json'))?.inbound !== RERUN_FEEDBACK; // running the stage again asks for no new discussion
      if (!revision) throw new Error('The user already decided the issues of this discussion, and a restart would clear those decisions. Run plan and go on from the step it names. Only an execution the user started with an instruction to discuss again restarts it: pass its --execution-id');
    }
    const input = await json(flags.input);
    if (input.intent?.confirmed_by) throw new Error('start takes no confirmed_by; record the user\'s answers with confirm');
    const { sources, materials } = await writeBaseline({ root: resolve(flags.root ?? process.cwd()), directory: dirname(path), specs: input.specs, attachments: input.attachments });
    const silent = uncoveredChapters(materials, [...(input.ideas ?? []), ...(input.topics_left_out ?? [])]);
    if (silent.length) throw new Error(`Chapters of the attached material that nothing points to. Give each an idea, or a topics_left_out entry with why, whose source is "<path>:<line>" inside the chapter (a table of contents line does not count for its chapter):\n${silent.map((item) => `- ${item}`).join('\n')}`);
    // An idea set down as new although the service has it would be asked again; a chosen document that settles nothing says so.
    const rules = (input.ideas ?? []).flatMap((item) => item?.settled ?? []).map((rule) => rule?.rule);
    if (input.specs.length && !rules.length) throw new Error('settled is empty for every idea, yet you chose documents in specs. Read them and give each idea the rules the service already has for it, or drop a document that has none');
    const strange = rules.filter((rule) => !sources.rules.includes(rule) && !/^ISS-\d+$/.test(rule));
    if (strange.length) throw new Error(`settled names rules that are not in the chosen documents: ${strange.join(', ')}`);
    input.sources = sources;
    return print(await change((before) => { const ledger = startDiscussion(before, input, { restart: flags.restart === 'true' }); return { ledger, output: { confirmed: Boolean(ledger.intent.confirmed_by), ...(ledger.carried?.length ? { decided_before: ledger.carried.map((issue) => ({ issue_id: issue.issue_id, name: issue.name, decision: decisionText(issue) })), next: 'these decisions stay recorded and every role reads them: do not ask about them again. New issues get the next free ISS-nn' } : {}), ask: toConfirm(ledger), ...(!ledger.intent.confirmed_by && !toConfirm(ledger).length ? { ask_nothing: 'The user confirmed every item before. Run confirm with {"source": "earlier", "changes": [], "handled": [...]}, then round 1' } : {}) } }; }));
  }
  if (command === 'interview') {
    const input = await json(flags.input), root = resolve(flags.root ?? process.cwd()), known = await readLedger(path);
    // Documents of other features the walk passes through: what they settle is not asked, and the roles read them too.
    const have = (known?.sources?.documents ?? []).map((item) => item.path).filter((item) => item.startsWith('docs/specs/')), more = (input.specs ?? []).filter((item) => !have.includes(item));
    // Material the user gives during the interview; the roles read it like what came with the request.
    const held = (known?.sources?.attachments ?? []).map((item) => item.path), added = (input.attachments ?? []).filter((item) => !held.includes(item));
    // The first questions of a run asked about things a document settles, because nobody had looked which documents there are.
    if (!Array.isArray(input.specs) && !known?.interview_specs) {
      const others = (await listBaseline(root)).specs.filter((item) => !have.includes(item.path));
      if (others.length) throw new Error(`specs is required before the interview goes on: the documents that say how the moments of the walk work today, or [] when none does. Not read yet:\n${others.map((item) => `${item.path}: ${item.title}. ${item.about}`).join('\n')}`);
    }
    if (input.specs) await change((ledger) => ({ ledger: { ...ledger, interview_specs: [...new Set([...(ledger.interview_specs ?? []), ...input.specs])] }, output: null }));
    if (more.length || added.length) { const { sources } = await writeBaseline({ root, directory: dirname(path), specs: [...have, ...more], attachments: [...held, ...added] }); await change((ledger) => ({ ledger: { ...ledger, sources }, output: null })); }
    // "No rule" was written by a worker that had not looked: it counts only from an execution the rules were printed to.
    const id = flags['execution-id'], seen = known?.interview_rules_shown?.includes(id), blind = Boolean(known?.interview_specs?.length) && !seen && [...(input.moments ?? []), ...(known.interview_rules_shown ? [] : known.interview?.moments ?? [])].some((item) => item?.no_rule);
    if (more.length || blind || !input.moments && !input.items && !input.questions && !input.handled && !input.stopped) { const now = await change((ledger) => { const next = { ...ledger, interview_rules_shown: [...(ledger.interview_rules_shown ?? []), id], ...(ledger.interview && !ledger.interview_rules_shown ? { interview: { ...ledger.interview, moments: ledger.interview.moments.map(({ no_rule, ...item }) => item) } } : {}) }; return { ledger: next, output: next }; }); return print({ documents: await numberedLines((now.sources?.documents ?? []).filter((item) => have.includes(item.path) || more.includes(item.path))), ...(now.interview ? { recorded: interviewLines(now) } : {}), next: 'nothing else of this input was recorded. These are the goals and rules that hold today. For every moment take the ones that say how it works into settled (or no_rule), compare them with what the user said, then run `interview`; open a file only when a sentence here is not enough' }); }
    const inputs = await userWords(), sources = await userSources(), rules = known?.interview_specs?.length ? (await numberedLines((known.sources?.documents ?? []).filter((item) => have.includes(item.path)))).flatMap((item) => item.lines) : null;
    const { questions, output } = await change((ledger) => { const { ledger: next, ...rest } = takeInterview(ledger, input, { executionId: flags['execution-id'], inputs, sources, rules }); return { ledger: next, output: rest }; });
    await writeFile(join(execution(), QUESTIONS_FILE), `${JSON.stringify(questions, null, 1)}\n`);
    return print(output);
  }
  if (command === 'confirm') { const input = await json(flags.input); if (input.source === 'feedback') input.source = `${flags['execution-id']}:feedback`; const sources = await userSources(); const confirmed = await change(async (before) => {
    if (interviewOwed(before, input.changes)) throw new Error(INTERVIEW_FIRST);
    if (interviewOpen(before)) await rm(join(execution(), QUESTIONS_FILE), { force: true });
    const ledger = confirmInterview(before, input, { restart: flags.restart === 'true', inputs: await userWords(), sources });
    if (!intentConfirmed(ledger)) return { ledger, output: { confirmed: false, ask: toConfirm(ledger), next: 'The user has not said how they would see that this goal is reached (measure_quote is missing or not their words). Do not guess it and start no role: write --document and return action_required with one question per item, its INT-nn in the title, that asks what must get better and how they see it, with concrete options from the documents the roles read' } };
    return { ledger, output: { confirmed: true } };
  });
  const now = await readLedger(path);
  // Nothing was said yet about these parts: the roles start at once.
  return print({ ...confirmed, ...(confirmed.confirmed && !interviewOpen(now) ? Object.keys(now.proposals).length ? planOf(now) : await runRound(1) : {}) }); }
  if (command === 'run') return print(await runRound(Number(flags.round)));
  if (command === 'input') return print({ inputs: await roundFiles(Number(flags.round)) });
  if (command === 'collect') {
    const round = Number(flags.round);
    const until = Date.now() + Math.min(Number(flags.wait ?? 150), 280) * 1000;
    let stops = await messages();
    const waiting = async () => { const now = await readLedger(path); if (!now) return false; const { owing, arrived } = awaited(now, round, stops); return arrived < owing; };
    while (await waiting() && Date.now() < until) { await new Promise((done) => { setTimeout(done, 1000); }); stops = await messages(); }
    return print(await change((ledger) => collected(ledger, round, stops)));
  }
  if (command === 'reply') {
    const raw = await readFile(flags.reply, 'utf8');
    return print(await change((ledger) => { const output = recordReply(ledger, flags.persona, Number(flags.round), raw); return { ledger, output }; }));
  }
  if (command === 'issues') { const input = await json(flags.input); const made = await change((before) => { const ledger = flags.add === 'true' ? addIssues(before, input) : setIssues(before, input); const wording = issueWordingProblems(ledger); if (wording.length) throw new Error(wording.join('; ')); return { ledger, output: { issues: ledger.issues.length } }; }); const open = openRounds(await readLedger(path)); const round = [2, 3].find((n) => open.some((item) => item.endsWith(`: ${n}라운드`))); return print({ ...made, ...(round ? await runRound(round) : planOf(await readLedger(path))) }); }
  // The questions of an open interview are not about an issue: a decision leaves them where they are.
  if (command === 'decide') { const input = await json(flags.input), dropQuestions = async () => { if (!interviewOpen(await readLedger(path))) await rm(join(execution(), QUESTIONS_FILE), { force: true }); };
    if (input.again !== undefined) {
      const opened = await change((ledger) => { const next = discussAgain(input.decisions?.length ? recordDecisions(ledger, input.decisions) : ledger, input.again); return { ledger: next, output: { discussed_again: input.again.map((item) => item.idea) } }; });
      await dropQuestions();
      return print({ ...opened, ...await runRound(1) });
    }
    await dropQuestions(); const made = await change((ledger) => ({ ledger: recordDecisions(ledger, input.decisions), output: { undecided: ledger.issues.filter((issue) => !issue.decision).map((issue) => issue.issue_id) } })); return print({ ...made, ...(made.undecided.length || !flags['execution-id'] || interviewOpen(await readLedger(path)) ? {} : await intentCheck()) }); }
  if (command === 'check') {
    if (flags.accept) { const accepted = await json(flags.accept); return print(await change((ledger) => ({ ledger: acceptDifferences(ledger, accepted), output: { accepted: Object.keys(accepted) } }))); }
    // The checker's own final message as the hook recorded it, given after the current input was written: nobody copies or writes it.
    const asked = (await stat(join(dirname(path), 'intent-check.json')).catch(async () => { if (await runner()) return { mtimeMs: Date.now() }; throw new Error('Run check-input first'); })).mtimeMs;
    const answer = async () => {
      const lines = await helpers(), fresh = new Set(lines.filter((line) => line.event === 'SubagentStart' && Date.parse(line.recorded_at) > asked).map((line) => line.agent_id));
      return lines.filter((line) => line.event === 'SubagentStop' && fresh.has(line.agent_id) && /"checks"/.test(line.result ?? '')).at(-1);
    };
    const until = Date.now() + Math.min(Number(flags.wait ?? 60), 280) * 1000;
    let reply = await answer();
    if (!reply && await runner()) return print(await intentCheck());
    while (!reply && Date.now() < until) { await new Promise((done) => { setTimeout(done, 1000); }); reply = await answer(); }
    if (!reply) throw new Error('No answer of an intent checker started after check-input is recorded. Start one fresh stakeholder_persona with the check-input file, wait for it, then run check again');
    const raw = reply.result;
    return print(await change((ledger) => { const output = recordCheck(ledger, raw); return { ledger, output }; }));
  }
  const ledger = await readLedger(path);
  if (!ledger) throw new Error('No discussion yet; run start first');
  if (command === 'check-input') return print({ input: await file('intent-check.json', checkInput(ledger)) });
  if (command === 'plan' && !intentConfirmed(ledger)) return print({ intent: 'not confirmed', unknown: ledger.intent.items.filter((item) => item.unknown).map((item) => item.id), next: CONFIRM_FIRST });
  if (command === 'plan' && interviewOpen(ledger)) return print({ interview: 'open', recorded: interviewLines(ledger), next: ledger.interview.summary ? 'record the answer to the confirming question with `confirm`' : 'go on with `interview` (section 0b)' });
  if (command === 'plan') return print(planOf(ledger));
  if (command === 'ask') {
    const questions = issueQuestions(ledger, await json(flags.input), flags['execution-id']);
    await writeFile(join(execution(), QUESTIONS_FILE), `${JSON.stringify(questions, null, 1)}\n`);
    return print({ questions: questions.map((item) => item.title), next: 'write --document, then return action_required / USER_DECISION_REQUIRED. The runner adds these questions; put only your own questions on open facts in `questions`, or []' });
  }
  if (command === 'write') {
    const target = resolve(flags.document);
    const before = await readFile(target, 'utf8').catch((error) => { if (error.code === 'ENOENT') return ''; throw error; });
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, writeSections(before, ledger));
    return print({ written: target });
  }
  return print(USAGE);
}

main().catch((error) => { process.stderr.write(`${error.message}\n`); process.exitCode = 2; });
