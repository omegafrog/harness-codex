#!/usr/bin/env node
// Copies one finished ticket worktree of a tactical-code batch back into the main workspace, without writing .git.
import { resolve } from 'node:path';
import { integrateTicketWorktree } from '../src/workflow/ticket-batch.mjs';

const USAGE = 'Usage: harness-ticket-integrate.mjs --root DIR --worktree DIR [--name METHOD=NAME_IN_CODE|TICKET_ID]...';
try {
  const [rootFlag, root, worktreeFlag, worktree, ...rest] = process.argv.slice(2);
  if (rootFlag !== '--root' || worktreeFlag !== '--worktree' || !root || !worktree) throw new Error(USAGE);
  const names = {};
  for (let index = 0; index < rest.length; index += 2) {
    const pair = /^([\w$]+)=([\w$-]+)$/.exec(rest[index + 1] || '');
    if (rest[index] !== '--name' || !pair) throw new Error(USAGE);
    names[pair[1]] = pair[2];
  }
  const result = integrateTicketWorktree(resolve(root), worktree, { names });
  process.stdout.write(`${JSON.stringify(result)}\n`);
  if (result.status !== 'integrated') process.exitCode = 1;
} catch (error) { process.stderr.write(`${error.message}\n`); process.exitCode = 1; }
