#!/usr/bin/env node
// One part of the tactical design at a time: which part is due, the stop after it, and what the user answered.
import { appendFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { cliContext } from '../../.harness/src/workflow/cli-context.mjs';
import { MODEL_METHOD, acceptDesignPart, aggregateQuestion, designPartStep, modelQuestion, openDesignPart, partDocument, partQuestion, staleIds } from '../../.harness/src/workflow/design-parts.mjs';
import { recordSectionCheck } from '../../.harness/src/workflow/section-check-record.mjs';
import { MODEL_STEPS, againstProblems, classText, completedReply, contextModels, designWithModels, groupInput, groupProblems, handedTypes, keeperInput, keepersOf, keptModel, askedKeepers, reliedOn, linesDigest, list, mergedReply, modelDocument, modelInput, modelProblems, modelTask, missingTypes, modelsNamed, near, numberedGroups, settled, settledGroups, wordsFor } from '../../.harness/src/workflow/design-model.mjs';
import { MODEL_LOOKS, openFindings, reviewInput, reviewProblems } from '../../.harness/src/workflow/model-review.mjs';
import { AGGREGATE_GUIDE, AGGREGATE_LOOKS, AGGREGATE_PART, aggregateDocument, aggregateInput, aggregateProblems, changedActivities, contextFacts, mergedDecision, modelChanges, readingProblems, stillOpen, tidied } from '../../.harness/src/workflow/aggregate-design.mjs';
import { findExecutionInput } from '../../.harness/src/workflow/execution-input.mjs';
import { runRoles } from '../../.harness/src/stakeholders/run-roles.mjs';
import { loadRoleRunner } from '../../.harness/src/providers/role-runner.mjs';
import { readContextAllocation } from '../../.harness/src/workflow/domain-model-gate.mjs';
import { readLedger, updateLedger } from '../../.harness/src/stakeholders/discussion.mjs';
import { activities, designPoints, toldFlows } from '../../.harness/src/stakeholders/event-storming.mjs';
import { QUESTIONS_FILE } from '../../.harness/src/stakeholders/issue-questions.mjs';
import { sectionErrors } from './harness-check.mjs';

const USAGE = `Usage: harness-design-part.mjs <command> --execution-id <the execution id of your assignment>
  next   [--biz <BIZ-nn>]         names the part to do now and what to read for it
  model  --biz <BIZ-nn or name> [--change user|<file>]  has the model of an activity made, compared with the rules and put right; --change: the words of the user about a model that is there, the word user takes them from the assignment and pauses right after
  aggregates --context <id> [--change user|<file>]  has the models of a context divided into aggregates, and that compared with the rules and put right
  apply                           has the models follow the aggregates the user accepted
  pause  --part <part> [--partly] checks the part and writes the question that shows it to the user; --partly: activities are left
  accept --part <part> [--whole]  records that the user goes on; --whole: to the end without another stop
`;
const REVIEW_SECONDS = 540, STEP_SECONDS = 150;
const MAKE = (biz) => `run \`model --biz ${biz}\` until it says kept. Read nothing for it: whoever makes the model gets what they need`;
const ASK = 'return action_required / USER_DECISION_REQUIRED with an empty `questions`; the runner puts in the question written by this command';
const [command, ...rest] = process.argv.slice(2);
const flag = (name) => { const at = rest.indexOf(`--${name}`); return at < 0 ? null : rest[at + 1] ?? ''; };
const print = (value) => process.stdout.write(typeof value === 'string' ? value : `${JSON.stringify(value, null, 1)}\n`);

async function main() {
  const root = process.cwd(), planSetId = command ? cliContext(root).plan_set_id : null, execution = flag('execution-id'), part = flag('part');
  if (!['next', 'model', 'aggregates', 'apply', 'pause', 'accept'].includes(command) || !planSetId) return print(USAGE);
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(execution ?? '')) throw new Error('--execution-id <the execution id of your assignment> is required');
  const questions = join(root, '.io/runtime/executions', execution, QUESTIONS_FILE);
  if (command === 'accept') {
    if (part === 'aggregate-design') { const due = (await readLedger(join(root, '.io/runtime/stakeholders', planSetId, 'domain-model.json')))?.aggregates ?? {}, wait = Object.entries(due).filter(([, item]) => item.changes?.some((biz) => !item.applied?.includes(biz))).map(([id]) => id); if (wait.length) throw new Error(`the models do not follow the aggregates of ${wait.join(', ')} yet: run \`apply\` until it says applied, then accept`); }
    acceptDesignPart(root, planSetId, part, { whole: rest.includes('--whole') });
    await rm(questions, { force: true });
  }
  const document = (name) => readFile(join(root, 'docs/specs', planSetId, name), 'utf8').catch(() => ''), home = join(root, '.io/runtime/stakeholders', planSetId);
  const storm = await readLedger(join(home, 'event-storming/storm.json')), points = designPoints(storm), due = openDesignPart(root, planSetId);
  const modelling = ['domain-model', 'aggregate-design'].includes(due) && (command !== 'pause' || part === due) ? await models({ root, planSetId, home, storm, document, execution }) : null;
  if (command === 'model' && !modelling) throw new Error('the models are accepted already; `next` names what is due');
  if (['aggregates', 'apply'].includes(command) && due !== 'aggregate-design') throw new Error(`${due ?? 'no part'} is due; run next`);
  if (due === 'aggregate-design' && command !== 'model') {
    if (command === 'apply') return print(await modelling.apply(points));
    if (command === 'aggregates') {
      const asked = flag('change') === 'user' ? await wordsOfUser(root, execution, join(home, 'domain-model.json')) : null, wish = asked?.words ?? (flag('change') === null ? null : (await readFile(flag('change'), 'utf8')).trim());
      return print(await modelling.divide(flag('context'), wish || null));
    }
    const { parts, left } = await modelling.divided();
    if (command !== 'pause') return print({ parts: ['aggregate-design'], left, next: left.length ? `run \`aggregates --context ${left[0]}\` until it says divided. Read nothing for it` : 'every context is divided: `pause --part aggregate-design`' });
    if (part !== due) throw new Error(`${part} is not the part to stop after; run next`);
    if (left.length && !(rest.includes('--partly') && parts.length)) { process.exitCode = 1; return print({ errors: [{ code: 'AGGREGATES_MISSING', why: `not divided yet: ${left.join(', ')}`, fix: 'divide them (`next`), or --partly when the user asked to see some first' }] }); }
    const view = join(home, 'aggregates.md');
    await writeFile(view, aggregateDocument(parts));
    await writeFile(questions, `${JSON.stringify(left.length ? aggregateQuestion(execution, parts.map((item) => item.context), left, view) : partQuestion(execution, 'aggregate-design', view), null, 1)}\n`);
    return print({ part: 'aggregate-design', document: view, next: ASK });
  }
  if (command === 'model') {
    const biz = modelling.named(flag('biz')), asked = flag('change') === 'user' ? await wordsOfUser(root, execution, join(home, 'domain-model.json')) : null, wish = asked ? asked.words : flag('change') === null ? null : (await readFile(flag('change'), 'utf8')).trim();
    const made = await modelling.make(biz, wish || null, points, asked?.executions);
    if (!made.kept || flag('change') !== 'user') return print(made);
    const { next: _, left: __, ...done } = made;
    return print({ ...done, ...await showModels(true) });
  }
  if (command !== 'pause') return print(modelling ? await modelling.next(flag('biz')) : { ...designPartStep(root, planSetId), ...(points.length ? { left_to_the_design: points } : {}) });
  if (due !== part) throw new Error(`${part} is not the part to stop after; run next`);
  if (modelling) return print(await showModels(rest.includes('--partly')));
  async function showModels(partly) {
    const { seen, left } = await modelling.state();
    if (left.length && !(partly && seen.length)) { process.exitCode = 1; return { errors: [{ code: 'MODEL_MISSING', why: `no model yet for ${left.join(', ')}`, fix: 'make them (`next`), or --partly when the user asked to see some activities first' }] }; }
    const view = join(home, 'domain-model.md');
    await writeFile(view, modelDocument(seen));
    if (left.length) {
      await writeFile(questions, `${JSON.stringify(modelQuestion(execution, seen.map((entry) => `${entry.biz} ${entry.name}`), left, view), null, 1)}\n`);
      return { part: 'domain-model', document: view, next: ASK };
    }
    const target = join(root, 'docs/specs', planSetId, 'tactical-design.md');
    await writeFile(target, designWithModels(await document('tactical-design.md'), seen, planSetId));
    // The diagrams are drawn with the next part: the picture follows models the user has seen.
    const errors = [...await sectionErrors({ root, section: 'domain-model', planSetId }), ...await sectionErrors({ root, section: 'aggregate-design', planSetId })].filter((error, at, all) => !/^CLASS_DIAGRAM/.test(error.code) && all.findIndex((other) => other.why === error.why) === at);
    if (errors.length) { process.exitCode = 1; return { errors, next: 'correct the model of the activity (`model`), then run pause again; the tables are written from it' }; }
    await recordSectionCheck(root, execution, 'domain-model').catch(() => {});
    await writeFile(questions, `${JSON.stringify(partQuestion(execution, 'domain-model', view), null, 1)}\n`);
    return { part: 'domain-model', document: view, written: target, next: ASK };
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

// What the user asked of this execution, as it was said. One that was started because the last failed goes on with the same request, and `executions` names all that worked on it.
async function wordsOfUser(root, execution, path) {
  const told = (name, file) => readFile(join(root, '.io/runtime/executions', name, file), 'utf8').then(JSON.parse).catch(() => ({}));
  const keep = async (request) => { await updateLedger(path, (before) => ({ ledger: { ...before, request } })); return request; }, last = (await readLedger(path))?.request;
  if (last?.executions.includes(execution)) return last;
  const given = await told(execution, 'feedback.json');
  if (!given.from_user && last && (await told(last.executions.at(-1), 'result.json')).status === 'failed') return keep({ ...last, executions: [...last.executions, execution] });
  if (!given.from_user || !given.inbound?.trim()) throw new Error('this execution was not started by a request of the user: write their words into a file and give it with --change <file>');
  return keep({ words: given.inbound.trim(), executions: [execution] });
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
  const named = (given) => {
    const all = toldFlows(storm, parts).map(({ part }) => part), plain = (text) => text.replace(/\s+/g, ''), wanted = plain(given ?? ''), found = all.filter((part) => part.id === wanted || (wanted && plain(part.name).includes(wanted)));
    if (found.length !== 1) throw new Error(`--biz takes one of: ${all.map((part) => `${part.id} ${part.name}`).join(', ')}`);
    return found[0].id;
  };
  const next = async (wanted) => {
    const { left } = await state(), biz = wanted ?? left[0];
    return biz ? { parts: ['domain-model'], activity: biz, left, next: MAKE(biz) } : { parts: ['domain-model'], next: 'every activity has its model: `pause --part domain-model`' };
  };
  const asks = asker({ root, execution, home });
  // Groups, models and corrections are each made by somebody fresh who gets this activity alone: what one of them read is not carried into the next.
  const make = async (biz, wish, points, executions = [execution]) => {
    const wanted = task(biz), context = contextOf(biz), started = Date.now(), glossary = await readFile(join(root, 'CONTEXT.md'), 'utf8').catch(() => '');
    const save = (change) => updateLedger(path, (before) => ({ ledger: { ...before, ...change(before ?? {}) } }));
    const failed = (answer) => { process.exitCode = 1; return answer; };
    for (;;) {
      const ledger = await readLedger(path), entry = ledger?.activities?.[biz], current = (await kept()).some((item) => item.biz === biz), around = await others(biz), elsewhere = (await kept()).filter((item) => item.context !== context), handed = handedTypes(elsewhere), keepers = keepersOf(elsewhere), relied = reliedOn(elsewhere, biz);
      const begun = ledger?.drafts?.[biz];
      // An attempt that failed half way leaves its draft; the next one with the same words goes on from there.
      const draft = begun?.digest === wanted.digest && (begun.execution === execution || begun.wish === wish) ? begun : null;
      if (!draft && current && (!wish || (entry.wish === wish && executions.includes(entry.execution)))) {
        const { left, seen } = await state(), open = list(entry.open), missing = missingTypes(seen).filter((item) => !item.startsWith(`${biz}:`));
        return { kept: biz, ...(open.length ? { still_open: open.map((item) => item.id) } : {}), ...(wish && entry.touched ? { touched: entry.touched } : {}), ...(list(entry.noticed).length ? { noticed: entry.noticed.map((item) => `${item.case} → ${item.needs}`) } : {}), ...(missing.length ? { types_gone: missing } : {}), left, next: 'the user asked for more activities → `model --biz` for the next of them; some are left for later → `pause --part domain-model --partly`; none is left → `pause --part domain-model`' };
      }
      if (Date.now() - started > STEP_SECONDS * 1000) return { under_way: biz, next: 'run the same command again: it goes on from here' };
      const grouped = ledger?.groups?.[biz], groups = grouped?.digest === linesDigest(wanted) ? grouped.groups : null;
      if (!groups) {
        const done = await asks(`group-${biz}`, { guide: MODEL_METHOD, sections: ['group'], ...groupInput(wanted) }, (reply) => groupProblems(wanted, settledGroups(reply)));
        if (!done.answer) return failed(done);
        await save((before) => ({ groups: { ...before.groups, [biz]: { digest: linesDigest(wanted), groups: numberedGroups(settledGroups(done.answer)) } } }));
        continue;
      }
      if (!draft || (draft.looked && draft.findings.length)) {
        const base = draft?.reply ?? (entry?.steps === MODEL_STEPS ? entry.reply : null), change = Boolean(draft || current), findings = draft?.findings ?? [];
        const words = [wish ?? draft?.wish, ...findings.map((item) => `${item.at} ${item.still ?? item.case}`)].join(' '), close = (items) => (change ? near(items, base, words) : items);
        const named = handed.map((item) => ({ ...item, activity: elsewhere.find((entry) => entry.biz === item.biz).name }));
        const input = modelInput(wanted, { context, groups, others: close(around), handed: close(named), present: base, left: draft ? [] : list(entry?.open), open: points.filter((point) => point.startsWith(`${biz} `)) });
        const lending = askedKeepers(base, keepers), nearby = change ? [...new Set([...lending, ...near(keepers, null, words)])] : keepers;
        Object.assign(input, keeperInput(nearby, change ? nearby : []), Object.keys(relied).length ? { others_rely_on: relied } : {});
        // Who puts right what a reader found gets the models and flows it speaks of.
        if (findings.length) Object.assign(input, { present_model: { ...input.present_model, models: modelsNamed(list(base.models), findings.map((item) => item.at)) }, classes: list(base.models).map(classText).join('\n\n'), findings, flows: reviewInput(wanted, [], base, { context, before: { findings } }).flows });
        const whole = (reply) => { const merged = mergedReply(change ? base : null, reply); return Array.isArray(merged?.models) ? settled(merged, groups, around) : merged; };
        const turn = draft ? `-${draft.looks + 1}` : '';
        const done = await asks(`model-${biz}${turn}`, { guide: MODEL_METHOD, sections: change ? ['models', 'change'] : ['models'], follows: draft ? `model-${biz}` : null, words: wordsFor(wanted, glossary), ...input, ...(wish && !draft ? { wish } : {}) }, (reply) => (wish && !draft && reply?.against ? againstProblems(wanted, reply) : modelProblems(wanted, whole(reply), around, groups, { wish: wish ?? draft?.wish, base, handed, keepers })), (earlier, later) => completedReply(change ? base : null, earlier, later));
        if (!done.answer) return failed(done);
        if (list(done.answer.against).length && wish && !draft) return { against_the_rules: done.answer.against, next: 'no model was changed: return blocked / DEPENDENCY_INCOMPLETE with owner_stage requirements and in dependency_gap the words of the user as they are and these rules' };
        const reply = whole(done.answer), asked = [...(wish ? [{ id: 'F1', wish: true, rules: [], at: '', case: wish, needs: wish }] : []), ...(wish ? list(entry?.open).map(({ rules, at, case: situation, needs, still }, index) => ({ id: `F${index + 2}`, rules, at, case: still ?? situation, needs })) : [])];
        // A wish on a model that was read before is looked at for itself, not the whole model once more.
        await save((before) => ({ drafts: { ...before.drafts, [biz]: { execution, digest: wanted.digest, wish: draft?.wish ?? wish ?? null, touched: [...new Set([...list(draft?.touched), ...list(done.answer.changed).map((model) => model.name), ...list(done.answer.removed)])], noticed: list(draft?.noticed), reply, changed: list(done.answer.changed).map((model) => model.name), looked: false, looks: draft?.looks ?? (change ? 1 : 0), findings: draft ? findings : change ? asked : [], last: draft?.last ?? asked.length } } }));
        continue;
      }
      const made = keptModel(wanted, draft.reply, context, groups, handed, keepers);
      if (!draft.looked) {
        const before = draft.looks ? draft : null, models = contextModels([...(await kept()).filter((item) => item.biz !== biz && item.context === context), made]).filter((model) => made.models.some((item) => item.name === model.name));
        const done = await asks(`review-${biz}${before ? `-${draft.looks + 1}` : ''}`, { follows: before ? `review-${biz}` : null, ...reviewInput(wanted, models, draft.reply, { context, before, others: around, handed: before ? near(handed.map((item) => ({ ...item, activity: elsewhere.find((entry) => entry.biz === item.biz).name })), draft.reply, draft.wish) : handed, keepers, relied, changed: list(draft.reply.models).filter((model) => draft.changed.includes(model.name)) }) }, (answer) => reviewProblems(wanted, models, answer, before, draft.reply, keepers));
        if (!done.answer) return failed(done);
        const open = openFindings(done.answer, before, around), looks = draft.looks + 1, end = !open.length || looks >= MODEL_LOOKS, noticed = [...list(draft.noticed), ...list(before && done.answer.noticed)];
        await save((now) => ({ drafts: { ...now.drafts, [biz]: end ? undefined : { ...draft, looked: true, looks, noticed, findings: open, last: Math.max(draft.last, ...open.map((item) => Number(item.id.slice(1)))) } },
          ...(end ? { activities: { ...now.activities, [biz]: { ...made, open, execution, wish: draft.wish, touched: list(draft.touched), noticed } } } : {}) }));
      }
    }
  };
  // The aggregates of each context, decided over all its activities at once.
  const grounds = async (context) => { const entries = (await kept()).filter((item) => item.context === context); return { entries, facts: contextFacts(entries) }; };
  const divided = async () => {
    const all = (await readLedger(path))?.aggregates ?? {}, ids = [...contexts].filter(([, items]) => items.some((biz) => order.includes(biz))).map(([id]) => id), parts = [], left = [];
    for (const context of ids) { const item = all[context]; if (!item?.decision || item.draft) { left.push(context); continue; } const { entries, facts } = await grounds(context); if (item.digest !== facts.digest && !item.applied?.length) left.push(context); else parts.push({ context, entries: item.seen?.entries ?? entries, facts: item.seen ? contextFacts(item.seen.entries) : facts, decision: item.decision, open: item.open }); }
    return { parts, left };
  };
  const divide = async (context, wish) => {
    const ids = [...contexts.keys()];
    if (!ids.includes(context)) throw new Error(`--context takes one of: ${ids.join(', ')}`);
    const { entries, facts } = await grounds(context), missing = (contexts.get(context) ?? []).filter((biz) => order.includes(biz) && !entries.some((entry) => entry.biz === biz)), started = Date.now();
    if (missing.length) throw new Error(`no model yet for ${missing.join(', ')}`);
    const save = (item) => updateLedger(path, (before) => ({ ledger: { ...before, aggregates: { ...before?.aggregates, [context]: item } } })), failed = (answer) => { process.exitCode = 1; return answer; };
    for (;;) {
      const item = (await readLedger(path))?.aggregates?.[context], now = item?.digest === facts.digest ? item : null;
      if (now?.decision && !now.draft && (!wish || now.wish === wish)) return { divided: context, aggregates: now.decision.aggregates.length, ...(now.open.length ? { still_open: now.open.map((one) => one.id) } : {}), left: (await divided()).left, next: 'more contexts were asked for → `aggregates --context` for the next of `left`; some are for later → `pause --part aggregate-design --partly`; none is left → `pause --part aggregate-design`' };
      if (Date.now() - started > STEP_SECONDS * 1000) return { under_way: context, next: 'run the same command again: it goes on from here' };
      const again = now?.draft ? now : now?.decision ? { ...now, draft: true, looked: true, looks: 1, findings: [{ id: 'F1', wish, rules: [], at: '', case: wish, needs: wish }, ...now.open.map((one, at) => ({ ...one, id: `F${at + 2}` }))], wish } : null;
      if (!again || again.looked) {
        const turn = again ? again.looks + 1 : 1, whole = (reply) => tidied(facts, mergedDecision(again?.decision ?? null, reply));
        const done = await asks(`aggregates-${context}${again ? `-${turn}` : ''}`, { guide: AGGREGATE_GUIDE, sections: again ? ['make', 'change'] : ['make'], follows: again ? `aggregates-${context}` : null, ...aggregateInput(context, entries, facts, again ? { decision: again.decision, findings: again.findings } : {}), ...(wish && !again ? { wish } : {}) }, (reply) => aggregateProblems(facts, whole(reply)), (earlier, later) => (Array.isArray(later?.aggregates) ? later : mergedDecision(whole(earlier), { ...later, changed: later?.changed ?? {} })), AGGREGATE_PART);
        if (!done.answer) return failed(done);
        const { answers = [], ...decision } = whole(done.answer);
        await save({ digest: facts.digest, execution, wish: again?.wish ?? wish ?? null, decision: { aggregates: decision.aggregates, others: list(decision.others), between: list(decision.between) }, answers, draft: true, looked: false, looks: again?.looks ?? 0, findings: again?.findings ?? [], last: Math.max(again?.last ?? 0, ...(again?.findings ?? []).map((one) => Number(one.id.slice(1)))), open: [] });
        continue;
      }
      const before = now.looks ? now.findings : null;
      const done = await asks(`aggregates-review-${context}${before ? `-${now.looks + 1}` : ''}`, { guide: AGGREGATE_GUIDE, sections: ['review'], follows: before ? `aggregates-review-${context}` : null, ...aggregateInput(context, entries, facts, { decision: now.decision, findings: before ?? [], answers: before ? now.answers : [] }) }, (answer) => readingProblems(facts, answer, before));
      if (!done.answer) return failed(done);
      const open = stillOpen(done.answer, before, now.last), looks = now.looks + 1, end = !open.length || looks >= AGGREGATE_LOOKS;
      await save(end ? { digest: facts.digest, execution, wish: now.wish, decision: now.decision, open, looks, changes: changedActivities(entries, facts, now.decision), applied: [], seen: { entries: entries.map(({ reply: _, ...entry }) => entry) } } : { ...now, looked: true, looks, findings: open });
    }
  };
  // The models follow what the user accepted, one activity after the other.
  const apply = async (points) => {
    for (const [context, item] of Object.entries((await readLedger(path))?.aggregates ?? {})) for (const biz of list(item.changes).filter((one) => !list(item.applied).includes(one))) {
      const wish = modelChanges(item.seen.entries, contextFacts(item.seen.entries), item.decision, biz), made = await make(biz, wish, points);
      if (!made.kept) return made;
      await updateLedger(path, (before) => ({ ledger: { ...before, aggregates: { ...before.aggregates, [context]: { ...before.aggregates[context], applied: [...list(before.aggregates[context].applied), biz] } } } }));
      return { under_way: context, done: biz, ...(made.still_open ? { still_open: made.still_open } : {}), next: 'run `apply` again: it goes on with the next activity' };
    }
    const seen = await kept(), target = join(root, 'docs/specs', planSetId, 'tactical-design.md');
    await writeFile(target, designWithModels(await document('tactical-design.md'), seen, planSetId));
    await writeFile(join(home, 'domain-model.md'), modelDocument(seen));
    return { applied: true, written: target, next: 'every model follows its aggregate: `accept --part aggregate-design`' };
  };
  return { state, next, make, named, divided, divide, apply };
}

// Asks one fresh reader, through the runner of the provider, or started by the worker where there is none. Gives { answer }, or what the worker has to do.
const asker = ({ root, execution, home }) => async (name, { guide, sections, follows = null, ...input }, check, complete = null, part = true) => {
  const directory = join(root, '.io/runtime/executions', execution), file = join(home, `${name}.json`);
  await mkdir(home, { recursive: true });
  await writeFile(file, `${JSON.stringify({ guide, sections, ...input, job: name }, null, 1)}\n`);
  const judge = (text, earlier = null) => { let answer = null; try { answer = JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1)); } catch { return { problems: ['the message is no JSON object'] }; } if (earlier) answer = complete(earlier, answer); const problems = check(answer); return problems.length ? { problems, read: answer } : { answer }; };
  const binding = await findExecutionInput(root, execution).then(async (found) => JSON.parse(await readFile(join(root, found.path), 'utf8')).context.workspace.persona_binding ?? null).catch(() => null);
  if (binding && await loadRoleRunner(binding.provider)) {
    let job = { name, input: file, ...(follows ? { follows } : {}) }, problems = [], earlier = null;
    // Put right in part, a third message costs little against making the whole again.
    for (let attempt = 1; attempt <= (complete ? 3 : 2); attempt += 1) {
      const [done] = await runRoles({ jobs: [job], binding, directory, seconds: REVIEW_SECONDS }), judged = done.error ? { problems: [done.error] } : judge(done.text, earlier);
      if (judged.answer) return judged;
      problems = judged.problems;
      earlier = complete && judged.read ? judged.read : null;
      await appendFile(join(directory, 'sent-back.jsonl'), `${JSON.stringify({ at: new Date().toISOString(), job: name, problems })}\n`);
      job = { name, input: file, ...(done.error ? {} : { sent_back: { problems, text: done.text, ...(earlier ? { part } : {}) } }) };
    }
    return { not_answered: problems, next: 'run the same command once more; when this fails again, return failed with these reasons' };
  }
  const lines = (await readFile(join(directory, 'subagents.jsonl'), 'utf8').catch(() => '')).split('\n').flatMap((line) => { try { return [JSON.parse(line)]; } catch { return []; } });
  const reply = lines.findLast((line) => line.event === 'SubagentStop' && /stakeholder_persona/.test(line.agent_type ?? '') && typeof line.result === 'string' && line.result.includes(`"${name}"`)), judged = reply ? judge(reply.result) : {};
  return judged.answer ? judged : { start: { input: file, ...(judged.problems ? { problems: judged.problems } : {}) }, next: 'start one fresh stakeholder_persona agent told only this path (and the problems), wait for it, then run the same command again' };
};

main().catch((error) => { process.stderr.write(`${error.message}\n`); process.exitCode = 1; });
