import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { START_CONTEXT_BYTES, fitStartContext, startContextPath } from '../.harness/src/workflow/start-context.mjs';
import { helperReadBudgetDecision } from '../.harness/scripts/harness-write-guard.mjs';

test('a start context that fits is injected as is', () => {
  assert.equal(fitStartContext('short assignment', { dir: '/nonexistent', agentId: 'a1' }), 'short assignment');
});

test('a long start context keeps its head inline and names the exact Reads for the rest', () => {
  const dir = mkdtempSync(join(tmpdir(), 'startctx-'));
  const text = Array.from({ length: 400 }, (_, i) => `line ${i + 1} ${'검'.repeat(120)}`).join('\n');
  const fitted = fitStartContext(text, { dir, agentId: 'a1' });
  assert.ok(Buffer.byteLength(fitted) <= START_CONTEXT_BYTES, `${Buffer.byteLength(fitted)} bytes`);
  assert.equal(readFileSync(startContextPath(dir, 'a1'), 'utf8'), text);
  const head = fitted.split('\n\n[Harness:')[0].split('\n');
  assert.deepEqual(head, text.split('\n').slice(0, head.length));
  const reads = [...fitted.matchAll(/Read offset (\d+) limit (\d+)/g)].map((m) => [Number(m[1]), Number(m[2])]);
  assert.equal(reads[0][0], head.length + 1);
  for (let i = 1; i < reads.length; i++) assert.equal(reads[i][0], reads[i - 1][0] + reads[i - 1][1]);
  assert.equal(reads.at(-1)[0] + reads.at(-1)[1] - 1, 400);
});

test('reading its own start context does not spend the helper read budget', () => {
  const event = { hook_event_name: 'PreToolUse', tool_name: 'Read', agent_id: 'a1', agent_type: 'tactical_contract_reviewer', cwd: '/x', tool_input: { file_path: '/w/.io/runtime/executions/e1/start-context/a1.md', offset: 40, limit: 100 } };
  assert.equal(helperReadBudgetDecision(event, {}), null);
});

test('the remainder is split into ranges of at most 8 KB that the instruction lists', () => {
  const dir = mkdtempSync(join(tmpdir(), 'startctx-'));
  const text = Array.from({ length: 300 }, (_, i) => `line ${i + 1} ${'x'.repeat(300)}`).join('\n');
  const fitted = fitStartContext(text, { dir, agentId: 'a2' });
  const lines = text.split('\n');
  const reads = [...fitted.matchAll(/Read offset (\d+) limit (\d+) \(sed -n '(\d+),(\d+)p'\)/g)];
  assert.ok(reads.length > 3);
  for (const m of reads) assert.ok(Buffer.byteLength(lines.slice(Number(m[1]) - 1, Number(m[1]) - 1 + Number(m[2])).join('\n')) <= 8000);
  assert.match(fitted, /does not count as read/);
});
