#!/usr/bin/env node
// Builds round inputs, records replies and prints the outcome tables from one ledger JSON in the execution folder.
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
  classifyIssue, questionPlan, recordReply, renderTables, roundInput, saveApprovedCards, validateLedger, validateReflection,
} from '../../.harness/src/stakeholders/discussion.mjs';

const USAGE = `Usage:
  harness-stakeholder-discussion.mjs participants --input <proposals+decisions.json> --ledger <discussion.json> [--root <dir>]
  harness-stakeholder-discussion.mjs input  --ledger <discussion.json> --round 2|3 --persona SH-01
  harness-stakeholder-discussion.mjs reply  --ledger <discussion.json> --round 2|3 --persona SH-01 --reply <file>
  harness-stakeholder-discussion.mjs report --ledger <discussion.json>
  harness-stakeholder-discussion.mjs reflection --persona SH-01 --issues ISS-01,ISS-02 --reply <file>`;

const [command, ...rest] = process.argv.slice(2);
const flags = {};
for (let i = 0; i < rest.length; i += 2) flags[rest[i].replace(/^--/, '')] = rest[i + 1];
const print = (value) => process.stdout.write(typeof value === 'string' ? value : `${JSON.stringify(value, null, 2)}\n`);

async function main() {
  if (command === 'participants') {
    const { proposals, decisions } = JSON.parse(await readFile(flags.input, 'utf8'));
    if (!flags.ledger) throw new Error('participants needs --ledger <discussion.json>; the saved cards are recorded next to it');
    return print(await saveApprovedCards(flags.root || process.cwd(), proposals, decisions, { record: join(dirname(flags.ledger), 'cards.json') }));
  }
  if (command === 'reflection') {
    const result = validateReflection(flags.persona, String(flags.issues || '').split(',').filter(Boolean), await readFile(flags.reply, 'utf8'));
    if (!result.ok) process.exitCode = 1;
    return print(result);
  }
  if (!['input', 'reply', 'report'].includes(command)) return print(`${USAGE}\n`);
  const ledger = JSON.parse(await readFile(flags.ledger, 'utf8'));
  const problems = validateLedger(ledger);
  if (problems.length) throw new Error(problems.join('; '));
  if (command === 'report') {
    return print(`${renderTables(ledger)}\n### 질문 계획\n\n${JSON.stringify({
      ...questionPlan(ledger), classes: Object.fromEntries(ledger.issues.map((i) => [i.issue_id, classifyIssue(ledger, i).label])),
    }, null, 2)}\n`);
  }
  const input = roundInput(ledger, flags.persona, Number(flags.round));
  if (command === 'input') return print(input);
  const outcome = recordReply(ledger, input, await readFile(flags.reply, 'utf8'));
  await writeFile(flags.ledger, `${JSON.stringify(ledger, null, 2)}\n`);
  return print(outcome);
}

main().catch((error) => { process.stderr.write(`${error.message}\n`); process.exitCode = 2; });
