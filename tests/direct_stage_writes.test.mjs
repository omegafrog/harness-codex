import './support/trusted-codex-home.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { isStageDocumentTarget, writeStageDocumentBatch } from '../.harness/src/workflow/stage-documents.mjs';
import { snapshotStageDocuments, unownedStageChanges } from '../.harness/src/workflow/stage-document-ownership.mjs';
import { writeStructureError, writeStructureReason } from '../.harness/src/workflow/write-structure.mjs';
import { STACK_COLUMNS } from '../.harness/src/workflow/design-freeze-gate.mjs';

const plan = 'p1';
const reqPath = `docs/specs/${plan}/requirements.md`;

function repo(t) {
  const root = mkdtempSync(join(tmpdir(), 'direct-writes-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  spawnSync('git', ['init', '-q'], { cwd: root });
  return root;
}

test('an owned write is allowed and an unowned one is not', () => {
  assert.equal(isStageDocumentTarget('requirements', plan, reqPath), true);
  assert.equal(isStageDocumentTarget('to-ticket', plan, reqPath), false);
});

test('finish rejects a change to a document another stage owns, with owner stages', (t) => {
  const root = repo(t);
  const baseline = join(root, 'baseline.json');
  snapshotStageDocuments(root, baseline);
  mkdirSync(join(root, 'docs/specs', plan), { recursive: true });
  writeFileSync(join(root, reqPath), '# req\n');
  const unowned = unownedStageChanges(root, 'to-ticket', plan, baseline);
  const item = unowned.find((entry) => entry.path === reqPath);
  assert.ok(item, JSON.stringify(unowned));
  assert.ok(item.owner_stages.length > 0);
  assert.deepEqual(unownedStageChanges(root, 'requirements', plan, baseline).filter((e) => e.path === reqPath), []);
});

test('finish wraps the ownership rejection with code, why and fix', () => {
  const source = readFileSync(new URL('../.harness/scripts/harness-native-stage.mjs', import.meta.url), 'utf8');
  assert.match(source, /unownedStageChanges\(/);
  assert.match(source, /withFix\(\{ code: 'UNOWNED_STAGE_DOCUMENT'/);
});

test('next never issues a stage_document_writer spawn', () => {
  const dirs = ['../.harness/scripts/', '../.harness/src/workflow/'];
  for (const dir of dirs) {
    const url = new URL(dir, import.meta.url);
    for (const name of readdirSync(url).filter((f) => /next|dispatch/.test(f) && f.endsWith('.mjs'))) {
      assert.doesNotMatch(readFileSync(new URL(name, url), 'utf8'), /stage_document_writer/, name);
    }
  }
});

test('a malformed table header is refused with one line of code, why and fix', () => {
  const md = `| ${STACK_COLUMNS[0]} | x |\n| --- | --- |\n| a | b |\n`;
  const error = writeStructureError('docs/specs/p1/technology.md', md);
  assert.equal(error?.code, 'WRITE_TABLE_COLUMNS_MISSING');
  const reason = writeStructureReason(error);
  assert.equal(reason.includes('\n'), false);
  assert.ok(JSON.parse(reason.replace(/^Harness: /, '')).fix);
  const ok = `| ${STACK_COLUMNS.join(' | ')} |\n| ${STACK_COLUMNS.map(() => '---').join(' | ')} |\n`;
  assert.equal(writeStructureError('docs/specs/p1/technology.md', ok), null);
});

test('malformed JSON is refused', () => {
  assert.equal(writeStructureError('a.json', '{bad')?.code, 'WRITE_JSON_INVALID');
  assert.equal(writeStructureError('a.json', '{"ok":1}'), null);
});

// A finish refused after its own commit used to be refused for ever: the runner's own rewrite looked like another edit.
test('a finish that stopped after its own commit can go on, and another edit is never overwritten', async (t) => {
  const root = repo(t), git = (...args) => assert.equal(spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: root }).status, 0);
  const file = join(root, reqPath), submitted = '# req\nsubmitted\n', sha = (text) => createHash('sha256').update(text).digest('hex');
  mkdirSync(join(root, 'docs/specs', plan), { recursive: true });
  writeFileSync(file, '# req\n');
  git('add', '.'); git('commit', '-qm', 'base');
  const batch = { execution_id: 'requirements-run-001-abc', batch_id: 'b', proposal_sha256: 'p',
    entries: [{ base: 'workspace', path: reqPath, content: Buffer.from(submitted).toString('base64'), before_sha256: sha('# req\n'), after_sha256: sha(submitted) }],
    composition: { execution_id: 'requirements-run-001-abc', batch_id: 'b', agent_id: '/root/a' } };
  const publish = () => writeStageDocumentBatch({ root, batch, planSetId: plan, skill: 'requirements' });
  await publish();
  writeFileSync(file, '# req\nrewritten by the runner\n');
  await assert.rejects(publish, /changed before finish/, 'not committed: it may be anybody\'s');
  git('commit', '-qam', `requirements: ${plan}`);
  await publish();
  assert.equal(readFileSync(file, 'utf8'), submitted);
  writeFileSync(file, '# req\nedited by the user\n');
  await assert.rejects(publish, /changed before finish/);
  git('commit', '-qam', 'docs: my own edit');
  await assert.rejects(publish, /changed before finish/, 'a commit of somebody else');
  assert.equal(readFileSync(file, 'utf8'), '# req\nedited by the user\n');
});
