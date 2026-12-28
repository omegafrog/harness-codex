#!/usr/bin/env node
// Makes and explains Harness identifiers, so nobody composes one by hand. The rules are in src/workflow/harness-ids.mjs.
import { ID_KINDS, explainId, newId } from '../src/workflow/harness-ids.mjs';
import { cliContext } from '../src/workflow/cli-context.mjs';

const claimed = Object.keys(ID_KINDS).filter((kind) => ID_KINDS[kind].claimed);
const USAGE = `Usage:
  node .harness/scripts/harness-id.mjs new --stage <stage> [--kind ${claimed.join('|')}] [--subject <words>]   print a new id and reserve it
  node .harness/scripts/harness-id.mjs explain <id>                                    what the id names, its stage and its place
  node .harness/scripts/harness-id.mjs kinds                                           every kind of id
Form: <stage>-<kind>[-<subject>]-<number>[-<check>], for example tactical-design-run-001-kmt.
Stage launches, compose, setup and helper starts make their own ids; use new only for something Harness does not start.`;
try {
  const [action, ...args] = process.argv.slice(2);
  if (!action || ['--help', '-h'].includes(action)) process.stdout.write(`${USAGE}\n`);
  else if (action === 'kinds' && !args.length) process.stdout.write(`${JSON.stringify(ID_KINDS, null, 2)}\n`);
  else if (action === 'explain' && args.length === 1) {
    const found = explainId(args[0], { root: cliContext().root });
    process.stdout.write(`${JSON.stringify(found, null, 2)}\n`);
    if (!found.valid) process.exitCode = 1;
  } else if (action === 'new') {
    const opts = {};
    for (let i = 0; i < args.length; i += 2) {
      const key = args[i]?.replace(/^--/, '');
      if (!args[i].startsWith('--') || !['stage', 'kind', 'subject'].includes(key) || !args[i + 1] || Object.hasOwn(opts, key)) throw new Error(`Invalid argument: ${args[i]}`);
      opts[key] = args[i + 1];
    }
    process.stdout.write(`${newId({ root: cliContext().root, ...opts })}\n`);
  } else throw new Error(`Invalid arguments. ${USAGE}`);
} catch (error) { process.stderr.write(`${JSON.stringify({ error: error.message })}\n`); process.exitCode = 1; }
