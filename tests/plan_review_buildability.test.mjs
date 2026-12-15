import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

test('GUIDE and agent files carry the buildability rule', async () => {
  const guide = await readFile('.harness/internal-skills/plan-review/GUIDE.md', 'utf8');
  const agent = await readFile('.codex/agents/plan_reviewer.toml', 'utf8');
  const toTicket = await readFile('.harness/internal-skills/to-ticket/GUIDE.md', 'utf8');
  for (const t of ['[BUILDABLE]', 'owner_stage', 'depends_on', '40회', 'needs_verification']) assert.ok(guide.includes(t), t);
  assert.match(agent, /\[BUILDABLE\]/);
  assert.match(toTicket, /\[BUILDABLE\][\s\S]*DEPENDENCY_INCOMPLETE[\s\S]*ALL/);
});
