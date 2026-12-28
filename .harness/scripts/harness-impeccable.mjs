#!/usr/bin/env node
// The only way Harness stages run the vendored impeccable skill. Only the verbs its playbooks need inside a stage run: account,
// upload, server, hook, install and update verbs do not. Telemetry, which also gates every upload, and the update check are off,
// and a separate home keeps the user's own impeccable sign-in out of reach.
import { spawnSync } from 'node:child_process';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { recordImpeccableRun } from '../src/workflow/impeccable-use.mjs';

const ALLOWED_VERBS = ['context', 'detect', 'doctor', 'signals', 'surface-brief', 'design-sidecar', 'design-compact', 'build-phase',
  'component-review', 'shot', 'measure', 'first-viewport', 'motion-capture', 'comp-spec', 'comp-diff', 'embed-prompt', 'detect-csp',
  'font-fetch', 'concept-seed', 'world', 'engine-probe'];
const args = process.argv.slice(2);
if (!ALLOWED_VERBS.includes(args[0])) {
  console.error(`harness-impeccable: ${args.length ? `'${args[0]}' is not available inside a Harness stage` : 'a verb is required'}; available: ${ALLOWED_VERBS.join(', ')}`);
  process.exit(2);
}
const scripts = join(dirname(fileURLToPath(import.meta.url)), '..', 'internal-skills', 'frontend-design', 'vendor', 'impeccable', 'scripts');
const windows = process.platform === 'win32';
const result = spawnSync(windows ? 'cmd.exe' : 'sh', [...(windows ? ['/d', '/s', '/c'] : []), join(scripts, windows ? 'impeccable.cmd' : 'impeccable'), ...args], {
  stdio: 'inherit',
  env: {
    ...process.env,
    DO_NOT_TRACK: '1',
    IMPECCABLE_NO_TELEMETRY: '1',
    IMPECCABLE_NO_UPDATE_CHECK: '1',
    IMPECCABLE_HOME: join(homedir(), '.impeccable', 'harness'),
    IMPECCABLE_CREDENTIAL_STORE: 'file',
    // Consulted by impeccable only when the project has no PRODUCT.md and no DESIGN.md in its own locations.
    IMPECCABLE_CONTEXT_DIR: process.env.IMPECCABLE_CONTEXT_DIR || 'docs/design',
  },
});
if (result.error) console.error(`harness-impeccable: ${result.error.message}`);
recordImpeccableRun(join(dirname(fileURLToPath(import.meta.url)), '../..'), { verb: args[0], status: result.status ?? 1 });
process.exit(result.status ?? 1);
