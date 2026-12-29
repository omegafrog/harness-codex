import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RERUN_FEEDBACK } from '../.harness/src/workflow/answer-text.mjs';
import { reviewCriteriaDigest } from '../.harness/src/workflow/review-criteria-digest.mjs';
import { newLedger, readDocumentTexts, writeLedger } from '../.harness/src/workflow/review-ledger.mjs';
import { interfaceReviewLine, reviewStartPlan, reviewStartText } from '../.harness/src/workflow/review-start-line.mjs';
import { tacticalContractReviewDocuments } from '../.harness/src/workflow/tactical-contract-review.mjs';

test('rule check and contract review start together with exact counts', () => {
  const text = reviewStartText({ ruleCheckPending: 2, shardsToStart: [1, 3, 4] });
  assert.match(text, /^Start exactly 2 design_consistency_reviewers and exactly 3 tactical_contract_reviewers \(review shards 1, 3, 4;/);
  assert.match(text, /together as one review round and start no more\. Wait until all of them stop/);
});

test('single reviewer is singular and nothing needed says submit again', () => {
  assert.match(reviewStartText({ ruleCheckPending: 0, shardsToStart: [2] }), /^Start exactly 1 tactical_contract_reviewer \(review shard 2;.*in parallel and start no more/);
  assert.match(reviewStartText({ ruleCheckPending: 0, shardsToStart: [] }), /No reviewer is needed; submit/);
});

test('interface starts one reviewer for its open findings and changes, however many ids the design has', async () => {
  const root = mkdtempSync(join(tmpdir(), 'start-line-'));
  const args = { root, planSetId: 'set', executionId: 'E' };
  try {
    for (const dir of ['docs/specs/set', 'docs/implementation/set', '.io/runtime/executions/E', '.harness/internal-skills/tactical-contract-review/references']) mkdirSync(join(root, dir), { recursive: true });
    writeFileSync(join(root, '.harness/internal-skills/tactical-contract-review/GUIDE.md'), 'criteria');
    writeFileSync(join(root, 'docs/specs/set/requirements.md'), `# R\n${Array.from({ length: 200 }, (_, i) => `- INV-${i + 1} rule ${i + 1}`).join('\n')}\n`);
    writeFileSync(join(root, 'docs/specs/set/tactical-design.md'), `# D\n## BC alpha\n${Array.from({ length: 60 }, (_, i) => `- AS-${i + 1} does INV-${i + 1}.`).join('\n')}\n`);
    for (const name of ['technology', 'api', 'data']) writeFileSync(join(root, `docs/implementation/set/${name}.md`), `# ${name}\n`);
    assert.match(await interfaceReviewLine(args), /after all edits, start \d+ tactical_contract_reviewers? in parallel/);
    assert.doesNotMatch(await interfaceReviewLine(args), /section "update"/, 'a first design keeps one writer per section');

    const texts = await readDocumentTexts(await tacticalContractReviewDocuments({ ...args, mode: 'interface' }));
    const finding = { category: 'blocking', owner_stage: 'interface', summary: 'the port cannot pass', evidence: 'docs/implementation/set/data.md:1', rationale: 'r' };
    await writeLedger(root, 'set', newLedger({ criteria: await reviewCriteriaDigest(root), texts, findings: [finding], executionId: 'before' }));
    assert.match(await interfaceReviewLine(args), /F1 \(interface\): the port cannot pass[\s\S]*start exactly 1 tactical_contract_reviewer:/);
    assert.match(await interfaceReviewLine({ ...args, feedback: RERUN_FEEDBACK }), /F1 \(interface\)/, 'an open finding is work, also in a rerun');
    const delta = join(root, '.io/runtime/executions/E/upstream-delta.md');
    writeFileSync(delta, 'x'.repeat(2000));
    writeFileSync(join(root, 'docs/implementation/set/technology.md'), '# technology\n| unit-test-cli | SETTLED | `npm test` |\n');
    const small = await interfaceReviewLine(args);
    assert.match(small, /^Writers: .*exactly 1 interface_section_writer with section "update"/);
    assert.match(small, /start the 1 design_consistency_reviewer at once; do not submit first\. While reviewers run, .*`npm test`/);
    writeFileSync(join(root, 'docs/implementation/set/technology.md'), '# technology\n## 선택·비교\n| unit-test-cli | SETTLED | `npm test` |\n');
    assert.match(await interfaceReviewLine(args), /^Writers: .*first start 1 interface_section_writer with section "tactical-technology" .*Then start exactly 1 interface_section_writer with section "update"/, 'an old technology.md is converted by its own writer');
    writeFileSync(join(root, 'docs/implementation/set/technology.md'), '# technology\n| unit-test-cli | SETTLED | `npm test` |\n');
    const dataBefore = readFileSync(join(root, 'docs/implementation/set/data.md'), 'utf8');
    writeFileSync(join(root, 'docs/implementation/set/data.md'), '# data\n## 데이터 전달 계약\n');
    assert.match(await interfaceReviewLine(args), /^Writers: .*data\.md still has its old form: first start 1 interface_section_writer with section "tactical-data" .*Then start exactly 1 interface_section_writer with section "update"/);
    writeFileSync(join(root, 'docs/implementation/set/data.md'), dataBefore);
    writeFileSync(join(root, '.io/runtime/test-commands.json'), JSON.stringify([{ command: 'npm test -- a.test.js', outcome: 'passed' }]));
    assert.doesNotMatch(await interfaceReviewLine(args), /While reviewers run/, 'a command that already ran here is not asked for again');
    writeFileSync(delta, 'x'.repeat(30000));
    assert.doesNotMatch(await interfaceReviewLine(args), /section "update"/, 'a large upstream change keeps one writer per section');
    rmSync(delta);
    assert.doesNotMatch(await interfaceReviewLine({ ...args, feedback: 'Upstream document scope is incomplete: x' }), /section "update"/);
    writeFileSync(join(root, 'docs/implementation/set/technology.md'), '# technology\n');
    await writeLedger(root, 'set', newLedger({ criteria: await reviewCriteriaDigest(root), texts, findings: [], executionId: 'before' }));
    assert.match(await interfaceReviewLine({ ...args, feedback: RERUN_FEEDBACK }), /start no interface_section_writer.*start no tactical_contract_reviewer/);
    assert.doesNotMatch(await interfaceReviewLine({ ...args, feedback: `${RERUN_FEEDBACK}\n\nUpstream documents changed since your previous completion` }), /start no interface_section_writer/);
    await writeLedger(root, 'set', newLedger({ criteria: await reviewCriteriaDigest(root), texts, findings: [finding], executionId: 'before' }));
    writeFileSync(join(root, 'docs/implementation/set/data.md'), '# data\n- the port can pass.\n');
    assert.deepEqual((await reviewStartPlan({ ...args, mode: 'interface' })).shardsToStart, [1]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
