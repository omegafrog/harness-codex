#!/usr/bin/env node
// One part of the tactical design at a time: which part is due, the stop after it, and what the user answered.
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { cliContext } from '../../.harness/src/workflow/cli-context.mjs';
import { MODEL_METHOD, acceptDesignPart, designPartStep, modelQuestion, openDesignPart, partDocument, partQuestion, staleIds } from '../../.harness/src/workflow/design-parts.mjs';
import { recordSectionCheck } from '../../.harness/src/workflow/section-check-record.mjs';
import { MODEL_STEPS, contextModels, designWithModels, groupInput, groupProblems, inputText, linesDigest, numberedGroups, keptModel, list, modelDocument, modelInput, modelProblems, modelTask } from '../../.harness/src/workflow/design-model.mjs';
import { MODEL_LOOKS, openFindings, reviewInput, reviewProblems } from '../../.harness/src/workflow/model-review.mjs';
import { findExecutionInput } from '../../.harness/src/workflow/execution-input.mjs';
import { runRoles } from '../../.harness/src/stakeholders/run-roles.mjs';
import { loadRoleRunner } from '../../.harness/src/providers/role-runner.mjs';
import { readContextAllocation } from '../../.harness/src/workflow/domain-model-gate.mjs';
import { readLedger, updateLedger } from '../../.harness/src/stakeholders/discussion.mjs';
import { activities, designPoints, toldFlows } from '../../.harness/src/stakeholders/event-storming.mjs';
import { QUESTIONS_FILE } from '../../.harness/src/stakeholders/issue-questions.mjs';
import { sectionErrors } from './harness-check.mjs';

const USAGE = `Usage: harness-design-part.mjs <command> --execution-id <the execution id of your assignment>
  next   [--biz <BIZ-nn>]         names the part to do now and what to read for it; --biz: the activity to make the model of
  group  --biz <BIZ-nn> --input <file.json>  checks how the rules of an activity are grouped, and hands out its flows
  model  --biz <BIZ-nn> --input <file.json>  checks the model of an activity, has a fresh reader compare it with the rules, and keeps it
  pause  --part <part> [--partly] checks the part and writes the question that shows it to the user; --partly: activities are left
  accept --part <part> [--whole]  records that the user goes on; --whole: to the end without another stop
`;
const REVIEW_SECONDS = 540;
const ASK = 'return action_required / USER_DECISION_REQUIRED with an empty `questions`; the runner puts in the question written by this command';
const [command, ...rest] = process.argv.slice(2);
const flag = (name) => { const at = rest.indexOf(`--${name}`); return at < 0 ? null : rest[at + 1] ?? ''; };
const print = (value) => process.stdout.write(typeof value === 'string' ? value : `${JSON.stringify(value, null, 1)}\n`);

async function main() {
  const root = process.cwd(), planSetId = command ? cliContext(root).plan_set_id : null, execution = flag('execution-id'), part = flag('part');
  if (!['next', 'group', 'model', 'pause', 'accept'].includes(command) || !planSetId) return print(USAGE);
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(execution ?? '')) throw new Error('--execution-id <the execution id of your assignment> is required');
  const questions = join(root, '.io/runtime/executions', execution, QUESTIONS_FILE);
  if (command === 'accept') {
    acceptDesignPart(root, planSetId, part, { whole: rest.includes('--whole') });
    await rm(questions, { force: true });
  }
  const document = (name) => readFile(join(root, 'docs/specs', planSetId, name), 'utf8').catch(() => ''), home = join(root, '.io/runtime/stakeholders', planSetId);
  const storm = await readLedger(join(home, 'event-storming/storm.json')), points = designPoints(storm), due = openDesignPart(root, planSetId);
  const modelling = due === 'domain-model' && (command !== 'pause' || part === due) ? await models({ root, planSetId, home, storm, document, execution }) : null;
  if (['group', 'model'].includes(command) && !modelling) throw new Error('the models are accepted already; `next` names what is due');
  if (command === 'model') return print(await modelling.keep(flag('biz'), flag('input')));
  if (command === 'group') return print(await modelling.group(flag('biz'), flag('input'), points));
  if (command !== 'pause') return print(modelling ? await modelling.next(flag('biz'), points) : { ...designPartStep(root, planSetId), ...(points.length ? { left_to_the_design: points } : {}) });
  if (due !== part) throw new Error(`${part} is not the part to stop after; run next`);
  if (modelling) {
    const { seen, left } = await modelling.state();
    if (left.length && !(rest.includes('--partly') && seen.length)) { process.exitCode = 1; return print({ errors: [{ code: 'MODEL_MISSING', why: `no model yet for ${left.join(', ')}`, fix: 'make them (`next`), or --partly when the user asked to see some activities first' }] }); }
    const view = join(home, 'domain-model.md');
    await writeFile(view, modelDocument(seen));
    if (left.length) {
      await writeFile(questions, `${JSON.stringify(modelQuestion(execution, seen.map((entry) => `${entry.biz} ${entry.name}`), left, view), null, 1)}\n`);
      return print({ part, document: view, next: ASK });
    }
    const target = join(root, 'docs/specs', planSetId, 'tactical-design.md');
    await writeFile(target, designWithModels(await document('tactical-design.md'), seen, planSetId));
    // The diagrams are drawn with the next part: the picture follows models the user has seen.
    const errors = [...await sectionErrors({ root, section: part, planSetId }), ...await sectionErrors({ root, section: 'aggregate-design', planSetId })].filter((error, at, all) => !/^CLASS_DIAGRAM/.test(error.code) && all.findIndex((other) => other.why === error.why) === at);
    if (errors.length) { process.exitCode = 1; return print({ errors, next: 'correct the model of the activity (`model`), then run pause again; the tables are written from it' }); }
    await recordSectionCheck(root, execution, part).catch(() => {});
    await writeFile(questions, `${JSON.stringify(partQuestion(execution, part, view), null, 1)}\n`);
    return print({ part, document: view, written: target, next: ASK });
  }
  const text = partDocument(await document('tactical-design.md'), part);
  const errors = await sectionErrors({ root, section: part, planSetId }), stale = staleIds(text ?? '', await document('requirements.md'));
  if (stale.length) errors.push({ code: 'RULE_ID_STALE', why: `the tables of this part cite ${stale.join(', ')}, which requirements.md does not hold`, fix: 'correct each row to the present rules, or remove it' });
  if (errors.length) { process.exitCode = 1; return print({ errors, next: 'fix these in the design, then run pause again; return one whose owner_stage is an earlier stage to that stage' }); }
  await recordSectionCheck(root, execution, part).catch(() => {});
  const shown = join(home, `design-${part}.md`);
  if (!text) throw new Error(`tactical-design.md holds no table of ${part}`);
  await mkdir(dirname(shown), { recursive: true });
  await writeFile(shown, text);
  await writeFile(questions, `${JSON.stringify(partQuestion(execution, part, shown), null, 1)}\n`);
  return print({ part, document: shown, next: ASK });
}

// The models of the activities, kept beside the storming result they come from: a changed activity has to be modelled again.
async function models({ root, planSetId, home, storm, document, execution }) {
  const parts = storm && activities(await document('requirements.md'), await document('stakeholder-analysis.md')), path = join(home, 'domain-model.json');
  if (!parts || !toldFlows(storm, parts).length) throw new Error('there is no event storming result to make the models from');
  const { contexts } = readContextAllocation(await document('requirements.md'), await readFile(join(root, 'CONTEXT-MAP.md'), 'utf8').catch(() => ''), planSetId);
  const order = toldFlows(storm, parts).map(({ part }) => part.id), contextOf = (biz) => { const id = [...contexts].find(([, items]) => items.includes(biz))?.[0]; if (!id) throw new Error(`CONTEXT-MAP.md gives ${biz} to no context`); return id; };
  const task = (biz) => modelTask(storm, parts, biz), kept = async () => { const all = (await readLedger(path))?.activities ?? {}; return order.flatMap((biz) => (all[biz]?.digest === task(biz).digest && all[biz].steps === MODEL_STEPS && all[biz].context === contextOf(biz) ? [all[biz]] : [])); };
  const state = async () => { const seen = await kept(); return { seen, left: order.filter((biz) => !seen.some((entry) => entry.biz === biz)) }; };
  const others = async (biz) => contextModels((await kept()).filter((entry) => entry.biz !== biz && entry.context === contextOf(biz)));
  const next = async (wanted, points) => {
    const { left } = await state(), biz = wanted ?? left[0];
    if (!biz) return { parts: ['domain-model'], next: 'every activity has its model: `pause --part domain-model`' };
    const wantedTask = task(biz), before = await readLedger(path), grouped = before?.groups?.[biz], groups = grouped?.digest === linesDigest(wantedTask) ? grouped.groups : null;
    const file = join(home, `domain-model-${biz}${groups ? '' : '-rules'}.json`);
    await mkdir(home, { recursive: true });
    if (!groups) {
      const input = groupInput(wantedTask);
      await writeFile(file, `{\n"activity": ${JSON.stringify(input.activity)},\n"rule_lines": {\n${Object.entries(input.rule_lines).map(([ref, line]) => `${JSON.stringify(ref)}: ${JSON.stringify(line)}`).join(',\n')}\n}\n}\n`);
      return { parts: ['domain-model'], activity: biz, read: [MODEL_METHOD, file], left, next: `group the rules as step 1 of the first file says, then \`group --biz ${biz} --input <file>\`` };
    }
    await writeFile(file, inputText(modelInput(wantedTask, { context: contextOf(biz), groups, others: await others(biz), present: before?.activities?.[biz]?.steps === MODEL_STEPS ? before.activities[biz].reply : null, left: list(before?.activities?.[biz]?.open), open: points.filter((point) => point.startsWith(`${biz} `)) })));
    return { parts: ['domain-model'], activity: biz, read: [MODEL_METHOD, file], left, next: `make the models as step 2 of the first file says, then \`model --biz ${biz} --input <file>\`` };
  };
  const group = async (biz, input, points) => {
    const wanted = task(biz), reply = JSON.parse(await readFile(input ?? '', 'utf8')), problems = groupProblems(wanted, reply);
    if (problems.length) { process.exitCode = 1; return { problems, next: 'correct these in the same file and run `group` again' }; }
    await updateLedger(path, (before) => ({ ledger: { ...before, groups: { ...(before?.groups ?? {}), [biz]: { digest: linesDigest(wanted), groups: numberedGroups(reply) } } } }));
    return next(biz, points);
  };
  const keep = async (biz, input) => {
    const wanted = task(biz), grouped = (await readLedger(path))?.groups?.[biz];
    if (grouped?.digest !== linesDigest(wanted)) throw new Error(`the rules of ${biz} are not grouped yet: \`next --biz ${biz}\``);
    const reply = JSON.parse(await readFile(input ?? '', 'utf8')), problems = modelProblems(wanted, reply, await others(biz), grouped.groups);
    if (problems.length) { process.exitCode = 1; return { problems, next: 'correct these in the same file and run `model` again' }; }
    const entry = keptModel(wanted, reply, contextOf(biz), grouped.groups), earlier = (await readLedger(path))?.reviews?.[biz], mine = earlier?.execution === execution && earlier.digest === wanted.digest ? earlier : null;
    let open = mine?.findings ?? [];
    if (!mine || (mine.looks < MODEL_LOOKS && open.length)) {
      const before = mine, models = contextModels([...(await kept()).filter((item) => item.biz !== biz && item.context === contextOf(biz)), entry]).filter((model) => entry.models.some((item) => item.name === model.name));
      const looked = await review({ root, execution, home, task: wanted, models, input: reviewInput(wanted, models, reply, { context: contextOf(biz), before }), before });
      if (!looked.answer) { process.exitCode = 1; return looked; }
      const looks = (before?.looks ?? 0) + 1;
      open = openFindings(looked.answer, before);
      await updateLedger(path, (now) => ({ ledger: { ...now, reviews: { ...(now?.reviews ?? {}), [biz]: { execution, digest: wanted.digest, looks, findings: open, last: Math.max(before?.last ?? 0, ...open.map((item) => Number(item.id.slice(1)))) } } } }));
      if (looks < MODEL_LOOKS && open.length) { process.exitCode = 1; return { findings: open, next: 'the model lets these rules be broken (`still`: what is left of one after your correction): correct all of them at once in the same file, set `answers` to what you did about these, and run `model` again' }; }
    }
    await updateLedger(path, (before) => ({ ledger: { ...before, activities: { ...(before?.activities ?? {}), [biz]: { ...entry, open } } } }));
    const { left } = await state();
    return { kept: biz, ...(open.length ? { still_open: open.map((item) => item.id) } : {}), left, next: left.length ? 'the user asked to see this activity first → `pause --part domain-model --partly`; otherwise `next`' : '`pause --part domain-model`' };
  };
  return { state, next, group, keep };
}

// One fresh reader, through the runner of the provider, or started by the worker where there is none.
async function review({ root, execution, home, task, models, input, before }) {
  const directory = join(root, '.io/runtime/executions', execution), name = `review-${task.biz}${before ? `-again${before.looks > 1 ? `-${before.looks + 1}` : ''}` : ''}`, file = join(home, `${name}.json`);
  await writeFile(file, `${JSON.stringify({ ...input, job: name }, null, 1)}\n`);
  const judge = (text) => { let answer = null; try { answer = JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1)); } catch { return { problems: ['the message is no JSON object'] }; } const problems = reviewProblems(task, models, answer, before); return problems.length ? { problems } : { answer }; };
  const binding = await findExecutionInput(root, execution).then(async (found) => JSON.parse(await readFile(join(root, found.path), 'utf8')).context.workspace.persona_binding ?? null).catch(() => null);
  if (binding && await loadRoleRunner(binding.provider)) {
    let job = { name, input: file }, problems = [];
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      const [done] = await runRoles({ jobs: [job], binding, directory, seconds: REVIEW_SECONDS }), judged = done.error ? { problems: [done.error] } : judge(done.text);
      if (judged.answer) return judged;
      problems = judged.problems;
      job = { name, input: file, ...(done.error ? {} : { sent_back: { problems, text: done.text } }) };
    }
    return { not_reviewed: problems, next: 'run `model` once more with the same file; when this fails again, return failed with these reasons' };
  }
  const lines = (await readFile(join(directory, 'subagents.jsonl'), 'utf8').catch(() => '')).split('\n').flatMap((line) => { try { return [JSON.parse(line)]; } catch { return []; } });
  const reply = lines.findLast((line) => line.event === 'SubagentStop' && /stakeholder_persona/.test(line.agent_type ?? '') && typeof line.result === 'string' && line.result.includes(`"${name}"`)), judged = reply ? judge(reply.result) : {};
  return judged.answer ? judged : { start: { input: file, ...(judged.problems ? { problems: judged.problems } : {}) }, next: 'start one fresh stakeholder_persona agent told only this path (and the problems), wait for it, then run `model` again with the same file' };
}

main().catch((error) => { process.stderr.write(`${error.message}\n`); process.exitCode = 1; });
