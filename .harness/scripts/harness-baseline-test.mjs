#!/usr/bin/env node
// Runs one test command in a clean checkout of HEAD and records the outcome, so a failure that is already there
// without this run's changes is known as such (see src/workflow/baseline-tests.mjs).
import { resolve } from 'node:path';
import { runOnBase } from '../src/workflow/baseline-tests.mjs';

const USAGE = "Usage: harness-baseline-test.mjs --root DIR --command '<test command, run from the workspace root>'";
try {
  const [rootFlag, root, commandFlag, command] = process.argv.slice(2);
  if (rootFlag !== '--root' || commandFlag !== '--command' || !root || !command) throw new Error(USAGE);
  const entry = runOnBase({ root: resolve(root), command });
  const meaning = entry.outcome === 'failed' ? 'It fails at HEAD too, without the changes of this run: a failure that was there before. It does not stop this run; report it in test_runs and the summary.'
    : entry.outcome === 'passed' ? 'It passes at HEAD: the failure comes from the changes of this run. Fix it.'
    : 'The command could not start in the clean checkout, so this says nothing about the test.';
  process.stdout.write(`${JSON.stringify({ ...entry, meaning })}\n`);
} catch (error) { process.stderr.write(`${error.message}\n`); process.exitCode = 1; }
