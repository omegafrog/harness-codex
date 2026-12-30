import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { DESIGN_PARTS_GUIDE, acceptDesignPart, designByPart, designPartStep, openDesignPart, partDocument, partQuestion, staleIds, startDesignParts } from '../.harness/src/workflow/design-parts.mjs';
import { evaluateTacticalDesignGate } from '../.harness/src/workflow/domain-model-gate.mjs';
import { questionContextProblems } from '../.harness/src/workflow/questions.mjs';

const GUIDE = '.harness/internal-skills/tactical-design/GUIDE.md';
const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' });
function workspace() {
  const primary = mkdtempSync(join(tmpdir(), 'parts-')), root = join(primary, 'linked');
  git(primary, 'init', '-q'); git(primary, 'commit', '-qm', 'a', '--allow-empty'); git(primary, 'worktree', 'add', '-qb', 'feature/x', root);
  const put = (path, text) => { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), text); };
  put('.io/worktree.json', JSON.stringify({ plan_set_id: 'p1' })); put(DESIGN_PARTS_GUIDE, 'x'); put(GUIDE, readFileSync(GUIDE, 'utf8'));
  mkdirSync(join(root, '.io/runtime/executions/e1'), { recursive: true });
  return { root, put };
}

test('the design stops after each part until the user goes on, and only when it started from event storming', async () => {
  const { root } = workspace(), gate = () => evaluateTacticalDesignGate({ root, input: { skill: 'tactical-design', context: { plan_set_id: 'p1', design_by_part: true } }, envelope: { status: 'completed', code: 'OK' } });
  assert.equal(designByPart(root, 'p1'), false, 'a design without that record is never held up');
  startDesignParts(root, 'p1', 'r:1');
  assert.equal(openDesignPart(root, 'p1'), 'domain-model');
  assert.equal((await gate()).errors[0].code, 'DESIGN_PART_OPEN');
  const step = designPartStep(root, 'p1'), [from, to] = step.read_lines[0].split('-').map(Number), lines = readFileSync(join(root, GUIDE), 'utf8').split('\n').slice(from - 1, to);
  assert.deepEqual([step.parts, step.read_lines.length, lines[0], lines.filter((line) => /^## /.test(line)).length], [['domain-model'], 1, '## Section `domain-model`', 1]);
  assert.throws(() => acceptDesignPart(root, 'p1', 'aggregate-design'), /domain-model is/);
  acceptDesignPart(root, 'p1', 'domain-model');
  assert.equal(openDesignPart(root, 'p1'), 'aggregate-design');
  startDesignParts(root, 'p1', 'r:1');
  assert.equal(openDesignPart(root, 'p1'), 'aggregate-design', 'the same confirmation keeps what was accepted');
  acceptDesignPart(root, 'p1', 'aggregate-design', { whole: true });
  assert.equal(designByPart(root, 'p1'), false);
  assert.deepEqual(designPartStep(root, 'p1').parts, ['application-service', 'context-boundary']);
  assert.notEqual((await gate()).errors[0].code, 'DESIGN_PART_OPEN');
  startDesignParts(root, 'p1', 'r:2');
  assert.equal(openDesignPart(root, 'p1'), 'domain-model', 'a new result starts the parts anew');
});

test('the last part has no stop of its own, and each question explains itself', () => {
  const { root } = workspace();
  startDesignParts(root, 'p1', 'r:1');
  for (const part of ['domain-model', 'aggregate-design', 'application-service']) {
    assert.deepEqual(questionContextProblems(partQuestion('r-1', part, '/x/design.md')[0]), []);
    acceptDesignPart(root, 'p1', part);
  }
  assert.equal(openDesignPart(root, 'p1'), null);
  assert.deepEqual(designPartStep(root, 'p1').parts, ['context-boundary']);
});

test('the user sees the tables of the part alone', () => {
  const design = '# 전술 설계\n\n머리말\n\n## BC a\n\n### 도메인 모델\n\n| A |\n\n### Aggregate\n\n| B |\n\n## BC b\n\n### 도메인 모델\n\n| C |\n\n## 구현 의존 방향\n\n끝\n';
  assert.equal(partDocument(design, 'domain-model'), '# 도메인 모델\n\n## BC a\n\n### 도메인 모델\n\n| A |\n\n## BC b\n\n### 도메인 모델\n\n| C |\n');
  assert.equal(partDocument('# 전술 설계\n', 'domain-model'), null);
  assert.deepEqual(staleIds('INV-01, INV-02, INV-02', '##### INV-01 규칙\n##### INV-020 규칙'), ['INV-02']);
});

test('the command names the part, refuses to stop on errors, and records the answer', () => {
  const { root, put } = workspace(), script = join(process.cwd(), '.harness/scripts/harness-design-part.mjs');
  const run = (...args) => spawnSync(process.execPath, [script, ...args, '--execution-id', 'e1'], { cwd: root, encoding: 'utf8' });
  startDesignParts(root, 'p1', 'r:1');
  put('.io/runtime/stakeholders/p1/event-storming/storm.json', JSON.stringify({ gaps: [{ kind: 'design', biz: 'BIZ-01', refs: ['INV-01'], case: '재시도', problem: '횟수' }] }));
  assert.deepEqual(JSON.parse(run('next').stdout).left_to_the_design, ['BIZ-01 (INV-01): 재시도 — 횟수']);
  const refused = run('pause', '--part', 'domain-model');
  assert.equal(refused.status, 1);
  assert.equal(JSON.parse(refused.stdout).errors[0].code, 'DOCUMENT_MISSING');
  assert.ok(!existsSync(join(root, '.io/runtime/executions/e1/issue-questions.json')));
  assert.deepEqual(JSON.parse(run('accept', '--part', 'domain-model').stdout).parts, ['aggregate-design']);
});
