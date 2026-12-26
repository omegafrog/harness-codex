import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { transcriptUsage } from '../.harness/src/workflow/claude-transcript-usage.mjs';

const row = (id, i, c, w, o) => JSON.stringify({ type: 'assistant', message: { id, usage: { input_tokens: i, cache_read_input_tokens: c, cache_creation_input_tokens: w, output_tokens: o } } });

test('sums unique message ids and nested helpers', () => {
  const dir = mkdtempSync(join(tmpdir(), 'usage-'));
  writeFileSync(join(dir, 'agent-w.jsonl'), [row('a', 1, 100, 10, 5), row('a', 1, 100, 10, 5), row('b', 2, 200, 0, 7)].join('\n'));
  writeFileSync(join(dir, 'agent-w.meta.json'), '{}');
  writeFileSync(join(dir, 'agent-h.jsonl'), row('h1', 1, 50, 0, 3));
  writeFileSync(join(dir, 'agent-h.meta.json'), JSON.stringify({ parentAgentId: 'w', agentType: 'requirements_gap_reviewer' }));
  writeFileSync(join(dir, 'agent-x.jsonl'), row('x1', 9, 9, 9, 9));
  writeFileSync(join(dir, 'agent-x.meta.json'), JSON.stringify({ parentAgentId: 'other' }));
  const u = transcriptUsage(join(dir, 'agent-w.jsonl'));
  assert.equal(u.api_calls, 3);
  assert.equal(u.total_input, 1 + 100 + 10 + 2 + 200 + 1 + 50);
  assert.equal(u.output, 15);
  assert.deepEqual(u.helpers, [{ agent_type: 'requirements_gap_reviewer', api_calls: 1, total_input: 51, output: 3 }]);
  assert.equal(transcriptUsage(join(dir, 'nope.jsonl')), null);
});
