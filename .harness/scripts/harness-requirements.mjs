#!/usr/bin/env node
// ADR-016 D5: regenerates the BIZ part of docs/specs/<plan-set-id>/requirements.md from requirements.json.
// Usage: node .harness/scripts/harness-requirements.mjs render --plan-set-id <id> [--root <dir>]
//        node .harness/scripts/harness-requirements.mjs gap-rows --draft <requirements.md> --out <json path> [--execution-id <id> --root <dir>]
import { renderRequirementsMarkdown } from '../src/workflow/requirements-json.mjs';

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { changedBizIds, gapReviewRows } from '../src/workflow/requirements-document-gate.mjs';

const [command, ...rest] = process.argv.slice(2);
const option = (name) => { const index = rest.indexOf(`--${name}`); return index >= 0 ? rest[index + 1] : undefined; };
const planSetId = option('plan-set-id');
if (command === 'gap-rows') {
  const draft = option('draft'); const out = option('out');
  if (!draft || !out) { console.error('Usage: node .harness/scripts/harness-requirements.mjs gap-rows --draft <requirements.md> --out <json path>'); process.exit(2); }
  const text = readFileSync(draft, 'utf8');
  const all = gapReviewRows(text);
  const executionId = option('execution-id');
  // With an execution id only the BIZ without a reusable earlier review (unchanged content fingerprint) are listed.
  const changed = executionId ? await changedBizIds({ root: option('root') ?? process.cwd(), executionId, requirements: text }) : null;
  const scoped = changed && changed.length && changed.length < new Set(all.map((row) => row.biz)).size;
  const rows = scoped ? all.filter((row) => changed.includes(row.biz)) : all;
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, `${JSON.stringify(scoped ? { scope: 'changed', changed_biz: changed, rows } : { scope: 'all', rows }, null, 2)}\n`);
  console.log(JSON.stringify({ command: 'gap-rows', scope: scoped ? 'changed' : 'all', count: rows.length, out }));
  process.exit(0);
}
if (command !== 'render' || !planSetId) {
  console.error('Usage: node .harness/scripts/harness-requirements.mjs render --plan-set-id <id> [--root <dir>]\n       node .harness/scripts/harness-requirements.mjs gap-rows --draft <requirements.md> --out <json path>');
  process.exit(2);
}
const result = renderRequirementsMarkdown(option('root') ?? process.cwd(), planSetId);
console.log(JSON.stringify({ command: 'render', plan_set_id: planSetId, ...result }, null, 2));
process.exit(result.errors.length ? 1 : 0);
