import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { documentIndex, documentIndexLines, renderDocumentIndex, workspaceDocumentIndex } from '../.harness/src/workflow/document-index.mjs';
import { writeGuardDecision } from '../.harness/scripts/harness-write-guard.mjs';

const big = (n) => `# Top\n\n## A\n${'x'.repeat(n)}\n## A\nagain\n\`\`\`\n# not heading\n\`\`\`\n### Deep\n#### Deeper\ntext\n`;

test('index handles repeated headings, fences and caps', () => {
  const index = documentIndex(big(10));
  const text = renderDocumentIndex(index, { path: 'd.md' });
  assert.match(text, /^L1-2 .*KB # Top$/m);
  assert.match(text, /## A #2/);
  assert.doesNotMatch(text, /not heading/);
  assert.match(text, /\+1 deeper sections: search '\^#' in d\.md with Grep/);
  const many = documentIndex(Array.from({ length: 2000 }, (_, i) => `## Section number ${i}\nbody`).join('\n'));
  const capped = renderDocumentIndex(many, { path: 'm.md' });
  assert.ok(capped.length < 6300);
  assert.match(capped, /deeper sections/);
});

test('workspace input carries index paths, not content', () => {
  const root = mkdtempSync(join(tmpdir(), 'di-'));
  mkdirSync(join(root, '.io'));
  writeFileSync(join(root, 'big.md'), big(50 * 1024));
  writeFileSync(join(root, 'small.md'), big(10));
  const result = workspaceDocumentIndex(root, ['big.md', 'small.md', 'missing.md']);
  assert.deepEqual(Object.keys(result), ['big.md']);
  assert.ok(result['big.md'].outline.length <= 1024);
  assert.equal(statSync(result['big.md'].index_path).mode & 0o777, 0o600);
  assert.ok(!JSON.stringify(result).includes('xxxxxxxx'));
  assert.match(readFileSync(result['big.md'].index_path, 'utf8'), /## A/);
  assert.match(documentIndexLines([join(root, 'big.md'), join(root, 'small.md')]), /big\.md is large .*index at .*\.txt/);
});

test('guard denies whole reads of big files only inside Harness executions', () => {
  const root = mkdtempSync(join(tmpdir(), 'di-'));
  mkdirSync(join(root, '.io'));
  writeFileSync(join(root, '.io/worktree.json'), '{}');
  const file = join(root, 'big.md'), small = join(root, 'small.md');
  writeFileSync(file, big(120 * 1024));
  writeFileSync(small, 'hi');
  const ev = (tool_input, extra = {}) => ({ hook_event_name: 'PreToolUse', tool_name: 'Read', cwd: root, tool_input, ...extra });
  const inside = { HARNESS_STAGE_EXECUTION_ID: 'e1' };
  const denied = writeGuardDecision(ev({ file_path: file }), inside);
  assert.match(denied, /big\.md is \d+ KB\. Read its section index at .*\.txt/);
  assert.match(writeGuardDecision(ev({ file_path: file }, { agent_id: 'a' }), {}), /section index/);
  assert.equal(writeGuardDecision(ev({ file_path: file, offset: 5, limit: 50 }), inside), null);
  assert.equal(writeGuardDecision(ev({ file_path: small }), inside), null);
  assert.equal(writeGuardDecision(ev({ file_path: file }), {}), null);
});

test('the large-read guard leaves images and other binary files alone', async () => {
  const { largeReadDenial } = await import('../.harness/src/workflow/document-index.mjs');
  const { mkdtempSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'lrd-'));
  writeFileSync(join(dir, 'shot.png'), Buffer.alloc(300 * 1024));
  writeFileSync(join(dir, 'big.json'), 'x'.repeat(300 * 1024));
  assert.equal(largeReadDenial(join(dir, 'shot.png'), {}), null);
  assert.match(largeReadDenial(join(dir, 'big.json'), {}), /Grep tool/);
  assert.doesNotMatch(largeReadDenial(join(dir, 'big.json'), {}), /Read offset/);
  writeFileSync(join(dir, 'big.log'), 'y'.repeat(200).concat('\n').repeat(1500));
  assert.match(largeReadDenial(join(dir, 'big.log'), {}), /Read offset 1 limit \d+/);
});

test('a structured-result helper may write only its helper-results file', async () => {
  const { writeGuardDecision } = await import('../.harness/scripts/harness-write-guard.mjs');
  const ev = (tool, input) => ({ hook_event_name: 'PreToolUse', agent_id: 'a1', agent_type: 'tactical_contract_reviewer', tool_name: tool, tool_input: input, cwd: '/tmp' });
  assert.equal(writeGuardDecision(ev('Write', { file_path: '/w/.io/runtime/executions/tactical-design-1/helper-results/a1.json', content: '{}' })), null);
  assert.match(writeGuardDecision(ev('Write', { file_path: '/w/docs/specs/p/tactical-design.md', content: 'x' })), /read-only/);
  assert.match(writeGuardDecision(ev('Edit', { file_path: '/w/.io/runtime/executions/x/helper-results/a1.json', old_string: 'a', new_string: 'b' })), /read-only/);
  assert.match(writeGuardDecision(ev('Write', { file_path: '/w/.io/runtime/executions/x/helper-results/../../../docs/a.json', content: '{}' })), /read-only/);
});
