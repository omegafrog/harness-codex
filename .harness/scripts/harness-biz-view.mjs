#!/usr/bin/env node
// Regenerates the per-business reading view docs/specs/<plan-set-id>/biz/ from the requirements and design documents.
// Usage: node .harness/scripts/harness-biz-view.mjs [--plan-set-id <id>] [--root <dir>]
import { writeBizView } from '../src/workflow/biz-view.mjs';
import { cliContext } from '../src/workflow/cli-context.mjs';

const args = process.argv.slice(2);
const option = (name) => { const index = args.indexOf(`--${name}`); return index >= 0 ? args[index + 1] : undefined; };
const root = option('root') ?? process.cwd();
const planSetId = option('plan-set-id') ?? cliContext(root).plan_set_id;
if (!planSetId) {
  console.error('Usage: node .harness/scripts/harness-biz-view.mjs --plan-set-id <id> [--root <dir>]');
  process.exit(1);
}
console.log(JSON.stringify({ command: 'biz-view', plan_set_id: planSetId, ...writeBizView(root, planSetId) }, null, 2));
