#!/usr/bin/env node
// One part of the tactical design at a time: which part is due, the stop after it, and what the user answered.
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { cliContext } from '../../.harness/src/workflow/cli-context.mjs';
import { acceptDesignPart, designPartStep, openDesignPart, partDocument, partQuestion, staleIds } from '../../.harness/src/workflow/design-parts.mjs';
import { recordSectionCheck } from '../../.harness/src/workflow/section-check-record.mjs';
import { designPoints } from '../../.harness/src/stakeholders/event-storming.mjs';
import { QUESTIONS_FILE } from '../../.harness/src/stakeholders/issue-questions.mjs';
import { sectionErrors } from './harness-check.mjs';

const USAGE = `Usage: harness-design-part.mjs <command> --execution-id <the execution id of your assignment>
  next                            names the part to do now and the guide lines to read for it
  pause  --part <part>            checks the part and writes the question that shows it to the user
  accept --part <part> [--whole]  records that the user goes on; --whole: to the end without another stop
`;
const [command, ...rest] = process.argv.slice(2);
const flag = (name) => { const at = rest.indexOf(`--${name}`); return at < 0 ? null : rest[at + 1] ?? ''; };
const print = (value) => process.stdout.write(typeof value === 'string' ? value : `${JSON.stringify(value, null, 1)}\n`);

async function main() {
  const root = process.cwd(), planSetId = command ? cliContext(root).plan_set_id : null, execution = flag('execution-id'), part = flag('part');
  if (!['next', 'pause', 'accept'].includes(command) || !planSetId) return print(USAGE);
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(execution ?? '')) throw new Error('--execution-id <the execution id of your assignment> is required');
  const questions = join(root, '.io/runtime/executions', execution, QUESTIONS_FILE);
  if (command === 'accept') {
    acceptDesignPart(root, planSetId, part, { whole: rest.includes('--whole') });
    await rm(questions, { force: true });
  }
  if (command !== 'pause') {
    const storm = await readFile(join(root, '.io/runtime/stakeholders', planSetId, 'event-storming/storm.json'), 'utf8').then(JSON.parse, () => null), points = designPoints(storm);
    return print({ ...designPartStep(root, planSetId), ...(points.length ? { left_to_the_design: points } : {}) });
  }
  if (openDesignPart(root, planSetId) !== part) throw new Error(`${part} is not the part to stop after; run next`);
  const document = (name) => readFile(join(root, 'docs/specs', planSetId, name), 'utf8').catch(() => ''), text = partDocument(await document('tactical-design.md'), part);
  const errors = await sectionErrors({ root, section: part, planSetId }), stale = staleIds(text ?? '', await document('requirements.md'));
  if (stale.length) errors.push({ code: 'RULE_ID_STALE', why: `the tables of this part cite ${stale.join(', ')}, which requirements.md does not hold`, fix: 'correct each row to the present rules, or remove it' });
  if (errors.length) { process.exitCode = 1; return print({ errors, next: 'fix these in the design, then run pause again; return one whose owner_stage is an earlier stage to that stage' }); }
  await recordSectionCheck(root, execution, part).catch(() => {});
  const shown = join(root, '.io/runtime/stakeholders', planSetId, `design-${part}.md`);
  if (!text) throw new Error(`tactical-design.md holds no table of ${part}`);
  await mkdir(dirname(shown), { recursive: true });
  await writeFile(shown, text);
  await writeFile(questions, `${JSON.stringify(partQuestion(execution, part, shown), null, 1)}\n`);
  return print({ part, document: shown, next: 'return action_required / USER_DECISION_REQUIRED with an empty `questions`; the runner puts in the question written by this command' });
}

main().catch((error) => { process.stderr.write(`${error.message}\n`); process.exitCode = 1; });
