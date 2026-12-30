import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gapReviewEvidenceErrors, standingRules } from '../.harness/src/workflow/requirements-document-gate.mjs';

const VIEW = '정산 자료는 관리자만 열람';
const doc = (rule, extra = '') => `# 요구사항 명세\n\n## 2. 업무\n\n### BIZ-01 정산 (SD-01)\n\n**목적**: 월 정산\n\n#### 핵심 규칙\n\n##### INV-01 자료 열람\n${rule}\n${extra}\n## 7. 출처 기록\n\n| ID | 출처 | 참조 |\n|---|---|---|\n| INV-01 | 사용자 결정 | - |\n`;

async function repository(t) {
  const root = await mkdtemp(join(tmpdir(), 'standing-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const spec = join(root, 'docs/specs/p1'), run = join(root, '.io/runtime/executions/requirements-run-002-abc');
  await mkdir(spec, { recursive: true }); await mkdir(run, { recursive: true });
  await writeFile(join(spec, 'requirements.md'), doc(`- ${VIEW}, 순위 확인 가능`));
  await writeFile(join(spec, 'stakeholder-analysis.md'), '| INT-07 | 열람 권한 규칙은 추가하지 않는다 |\n');
  const git = (...args) => assert.equal(spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: root }).status, 0);
  git('init', '-q'); git('add', 'docs'); git('commit', '-qm', 'done');
  const finding = async (quote) => {
    await writeFile(join(run, 'subagents.jsonl'), `${JSON.stringify({ event: 'SubagentStop', agent_id: 'r', agent_type: 'requirements_gap_reviewer', result: JSON.stringify({ rows: [], gaps: [], missing_inputs: [], lost: [{ id: 'INT-07', quote, what: '열람 권한 규칙이 있다' }] }) })}\n`);
  };
  const messages = async (requirements) => (await gapReviewEvidenceErrors({ root, executionId: 'requirements-run-002-abc', requirements, planSetId: 'p1' })).map(({ message }) => message).join('\n');
  return { root, spec, finding, messages };
}

test('a rewrite tells the reviewer which rules stood before and what the user decided in them', async (t) => {
  const { root } = await repository(t), now = doc(`- ${VIEW}\n- 순위 표시`, '\n##### INV-02 새 규칙\n- 매월 마감\n');
  const { ids, reworded } = standingRules({ root, planSetId: 'p1', requirements: now });
  assert.deepEqual(ids, ['INV-01']);
  assert.deepEqual(reworded.map(({ id, now: held }) => [id, held]), [['INV-01', ['INV-01']]]);
  assert.match(reworded[0].before, /순위 확인 가능/);
  assert.deepEqual(standingRules({ root, planSetId: 'other', requirements: now }), { ids: [], reworded: [] });
});

test('a sentence completed under the same decisions is no breach of them; a new one is, and so is an old one after the decisions change', async (t) => {
  const { spec, finding, messages } = await repository(t), now = doc(`- ${VIEW}\n- 순위 확인 가능\n- 담당자도 열람`);
  await finding(VIEW);
  assert.doesNotMatch(await messages(now), /INT-07/);
  await finding('담당자도 열람');
  assert.match(await messages(now), /INT-07 of stakeholder-analysis\.md/);
  await finding(VIEW);
  await writeFile(join(spec, 'stakeholder-analysis.md'), '| INT-07 | 누구나 열람한다 |\n');
  assert.match(await messages(now), /INT-07 of stakeholder-analysis\.md/);
});
