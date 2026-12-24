import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { grepInputFix, missingPathDecision } from '../.harness/scripts/harness-write-guard.mjs';

const root = mkdtempSync(join(tmpdir(), 'helper-input-'));
mkdirSync(join(root, '.io'), { recursive: true });
writeFileSync(join(root, '.io/worktree.json'), '{}');
mkdirSync(join(root, 'src/ai-game-master-service'), { recursive: true });
mkdirSync(join(root, 'src/app-all'), { recursive: true });
const pre = (tool, tool_input) => ({ hook_event_name: 'PreToolUse', cwd: root, agent_id: 'a1', agent_type: 'tactical_contract_reviewer', tool_name: tool, tool_input });

test('a guessed path is answered with the nearest real folder and its names', () => {
  const reason = missingPathDecision(pre('Grep', { pattern: 'x', path: join(root, 'src/ai-game-master') }), {});
  assert.match(reason, /does not exist/);
  assert.match(reason, /ai-game-master-service\/, app-all\//);
  assert.match(missingPathDecision(pre('Read', { file_path: join(root, 'src/settings.gradle') }), {}), /src.*holds/);
  assert.equal(missingPathDecision(pre('Glob', { pattern: '**/*.java', path: join(root, 'src/app-all') }), {}), null);
  assert.equal(missingPathDecision(pre('Glob', { pattern: '**/*.java' }), {}), null);
  assert.equal(missingPathDecision({ ...pre('Read', { file_path: join(root, 'nope') }), agent_id: undefined }, {}), null, 'the main session is left alone');
});

test('a Grep pattern that asks for a newline gets multiline on', () => {
  assert.deepEqual(grepInputFix(pre('Grep', { pattern: 'Port)\\b\\s*(\\{|<|\\n)' })), { pattern: 'Port)\\b\\s*(\\{|<|\\n)', multiline: true });
  assert.equal(grepInputFix(pre('Grep', { pattern: 'a\\\\n' })), null, 'an escaped backslash before n is not a newline');
  assert.equal(grepInputFix(pre('Grep', { pattern: 'a\\nb', multiline: true })), null);
  assert.equal(grepInputFix(pre('Grep', { pattern: 'plain' })), null);
});
