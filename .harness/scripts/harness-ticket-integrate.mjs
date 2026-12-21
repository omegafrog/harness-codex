#!/usr/bin/env node
// Copies one finished ticket worktree of a tactical-code batch back into the main workspace, without writing .git.
import { resolve } from 'node:path';
import { integrateTicketWorktree } from '../src/workflow/ticket-batch.mjs';

try {
  const [rootFlag, root, worktreeFlag, worktree, partialFlag] = process.argv.slice(2);
  if (rootFlag !== '--root' || worktreeFlag !== '--worktree' || !root || !worktree || (partialFlag !== undefined && partialFlag !== '--partial')) throw new Error('Usage: harness-ticket-integrate.mjs --root DIR --worktree DIR [--partial]');
  const result = integrateTicketWorktree(resolve(root), worktree, { partial: Boolean(partialFlag) });
  process.stdout.write(`${JSON.stringify(result)}\n`);
  if (result.status !== 'integrated') process.exitCode = 1;
} catch (error) { process.stderr.write(`${error.message}\n`); process.exitCode = 1; }
