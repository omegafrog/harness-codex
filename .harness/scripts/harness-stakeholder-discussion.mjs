#!/usr/bin/env node
// Runs the stakeholder discussion over one ledger: round inputs, replies, decisions, the intent check and the document sections.
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CONFIRM_FIRST, ROLES, acceptDifferences, addIssues, checkInput, collectReplies, confirmIntent, intentConfirmed, openFinalRound, openRounds, questionPlan, readLedger, recordCheck, recordDecisions, recordReply, roundInput, setIssues, startDiscussion, updateLedger, writeSections,
} from '../../.harness/src/stakeholders/discussion.mjs';

const USAGE = `Usage: harness-stakeholder-discussion.mjs <command> --ledger <discussion.json>
  start  --input <{request,features,topics_left_out,intent}.json> [--restart true]
  confirm --execution-id <id> --input <{source,changes:[{id,text}],handled:[{input,items|why}]}.json> [--restart true]
                                       records the user's answers on the intent
  input  --round 1|2|3                 writes one input file per role and prints the paths
  collect --round 1|2|3 --execution-id <id>   records the final messages of the roles; run it when they have finished
  reply  --round 1|2|3 --persona <LENS-id> --reply <file>
  issues --input <{issues,not_discussed}.json> | --add true --input <{issues}.json>
  plan                                 what is open and what to ask the user
  decide --input <{decisions}.json>
  check-input [--requirements <path>]  writes the input file of the intent check
  check  --reply <file> | --accept <{INT-01: answer id}.json>
  write  --document <stakeholder-analysis.md>
`;
const CARDS = join(dirname(fileURLToPath(import.meta.url)), '../internal-skills/stakeholder-analysis/references/lenses');
const [command, ...rest] = process.argv.slice(2);
const flags = {};
for (let i = 0; i < rest.length; i += 2) flags[rest[i].replace(/^--/, '')] = rest[i + 1];
const print = (value) => process.stdout.write(typeof value === 'string' ? value : `${JSON.stringify(value, null, 2)}\n`);
const json = async (path) => JSON.parse(await readFile(path, 'utf8'));

async function main() {
  if (!command || !flags.ledger) return print(USAGE);
  const path = resolve(flags.ledger);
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
  const userWords = async () => {
    const read = (name) => json(join(execution(), name)).catch((error) => { if (error.code === 'ENOENT') return null; throw error; });
    const answers = (await read('answers.json') ?? []).filter((item) => !/\(confirm\)$/.test(item.answer)).map((item) => ({ input: item.question_id, words: item.answer }));
    const inbound = (await read('feedback.json'))?.inbound;
    return [...answers, ...(typeof inbound === 'string' && inbound.trim() ? [{ input: 'feedback', words: inbound.trim() }] : [])];
  };
  if (command === 'start') {
    const input = await json(flags.input);
    if (input.intent?.confirmed_by) throw new Error('start takes no confirmed_by; record the user\'s answers with confirm');
    return print(await change((before) => { const ledger = startDiscussion(before, input, { restart: flags.restart === 'true' }); return { ledger, output: { confirmed: Boolean(ledger.intent.confirmed_by), unknown: ledger.intent.items.filter((item) => item.unknown).map((item) => item.id) } }; }));
  }
  if (command === 'confirm') { const input = await json(flags.input); return print(await change(async (before) => ({ ledger: confirmIntent(before, input, { restart: flags.restart === 'true', inputs: await userWords() }), output: { confirmed: true, next: 'write --document, then input --round 1' } }))); }
  if (command === 'input') {
    const round = Number(flags.round);
    return print(await change(async (before) => {
      const ledger = round === 3 ? openFinalRound(before) : before;
      const inputs = {};
      for (const [id, role] of Object.entries(ROLES)) {
        const input = roundInput(ledger, id, round, await readFile(join(CARDS, role.card), 'utf8'));
        if (round > 1 && !input.issues.length && !input.left_out) continue; // nothing to answer: this role is not run
        inputs[id] = await file(`round-${round}-${id}.json`, input);
      }
      return { ledger, output: { inputs } };
    }));
  }
  if (command === 'collect') {
    const lines = (await readFile(join(execution(), 'subagents.jsonl'), 'utf8').catch(() => '')).split('\n').filter(Boolean).map((line) => JSON.parse(line));
    const stops = lines.filter((line) => line.event === 'SubagentStop' && line.agent_type === 'stakeholder_persona' && typeof line.result === 'string');
    return print(await change((ledger) => { const output = collectReplies(ledger, Number(flags.round), stops); return { ledger, output }; }));
  }
  if (command === 'reply') {
    const raw = await readFile(flags.reply, 'utf8');
    return print(await change((ledger) => { const output = recordReply(ledger, flags.persona, Number(flags.round), raw); return { ledger, output }; }));
  }
  if (command === 'issues') { const input = await json(flags.input); return print(await change((before) => { const ledger = flags.add === 'true' ? addIssues(before, input) : setIssues(before, input); return { ledger, output: { issues: ledger.issues.length } }; })); }
  if (command === 'decide') { const input = await json(flags.input); return print(await change((ledger) => ({ ledger: recordDecisions(ledger, input.decisions), output: { undecided: ledger.issues.filter((issue) => !issue.decision).map((issue) => issue.issue_id) } }))); }
  if (command === 'check') {
    if (flags.accept) { const accepted = await json(flags.accept); return print(await change((ledger) => ({ ledger: acceptDifferences(ledger, accepted), output: { accepted: Object.keys(accepted) } }))); }
    const raw = await readFile(flags.reply, 'utf8');
    return print(await change((ledger) => { const output = recordCheck(ledger, raw); return { ledger, output }; }));
  }
  const ledger = await readLedger(path);
  if (!ledger) throw new Error('No discussion yet; run start first');
  if (command === 'check-input') return print({ input: await file('intent-check.json', checkInput(ledger, flags.requirements ? resolve(flags.requirements) : null)) });
  if (command === 'plan' && !intentConfirmed(ledger)) return print({ intent: 'not confirmed', unknown: ledger.intent.items.filter((item) => item.unknown).map((item) => item.id), next: CONFIRM_FIRST });
  if (command === 'plan') return print({ missing: openRounds(ledger), ...questionPlan(ledger) });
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
