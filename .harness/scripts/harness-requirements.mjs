#!/usr/bin/env node
// ADR-016 D5: regenerates the BIZ part of docs/specs/<plan-set-id>/requirements.md from requirements.json.
// Usage: node .harness/scripts/harness-requirements.mjs render --plan-set-id <id> [--root <dir>]
import { renderRequirementsMarkdown } from '../src/workflow/requirements-json.mjs';

const [command, ...rest] = process.argv.slice(2);
const option = (name) => { const index = rest.indexOf(`--${name}`); return index >= 0 ? rest[index + 1] : undefined; };
const planSetId = option('plan-set-id');
if (command !== 'render' || !planSetId) {
  console.error('Usage: node .harness/scripts/harness-requirements.mjs render --plan-set-id <id> [--root <dir>]');
  process.exit(2);
}
const result = renderRequirementsMarkdown(option('root') ?? process.cwd(), planSetId);
console.log(JSON.stringify({ command: 'render', plan_set_id: planSetId, ...result }, null, 2));
process.exit(result.errors.length ? 1 : 0);
