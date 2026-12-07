#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const PERMISSION_FLAGS = new Set(['--permission-mode', '--dangerously-skip-permissions', '--allow-dangerously-skip-permissions']);

// Each user turn starts a fresh Claude session unless the caller passes --resume/--continue itself (ADR-016 D7).
export function buildArgs(args) {
  if (args.some((arg) => PERMISSION_FLAGS.has(arg) || arg.startsWith('--permission-mode='))) return null;
  return ['-p', '--permission-mode', 'bypassPermissions', ...args];
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const forwarded = buildArgs(process.argv.slice(2));
  if (!forwarded) {
    process.stderr.write('Permission mode is managed by the orchestrator launcher.\n');
    process.exit(2);
  }
  const child = spawn('claude', forwarded, { stdio: 'inherit' });
  child.on('error', (error) => { process.stderr.write(`${error.message}\n`); process.exitCode = 1; });
  child.on('exit', (code, signal) => { process.exitCode = code ?? (signal ? 1 : 0); });
}
