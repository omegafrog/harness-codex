import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildAssignment } from '../.harness/src/workflow/stage-assignment.mjs';
import { writeOutputSchema } from '../.harness/src/workflow/output-schema.mjs';
import { answerBrief, answeredQuestions, discussionBrief, reviewSlice, revisionBrief, shownEntries } from '../.harness/src/workflow/requirements-brief.mjs';
import { rowsToRepair } from '../.harness/src/workflow/requirements-document-gate.mjs';
import { RERUN_FEEDBACK } from '../.harness/src/workflow/answer-text.mjs';
import { shownChanges } from '../.harness/src/workflow/stage-cli.mjs';

const biz = (n, body) => `### BIZ-0${n} 업무 ${n} (SD-01)\n\n**목적**: 목적 ${n}\n\n#### 핵심 규칙\n\n${body}\n`;
const DOC = `# 요구사항 명세\n\n## 2. 업무\n\n${biz(1, '##### INV-01 마감 시점\n월말 마감, EX-09 적용\n')}${biz(2, '##### INV-02 통지 대상\n담당자에게만 통지\n')}${biz(3, '##### EX-09 통지 실패\n- 상황: 통지 실패\n- 처리: 실패 표시\n')}${biz(4, '##### INV-04 보관\n7일 보관\n')}`;
const REVIEW = '# 검토\n\n### 6.5 업무 결정 점검\n\n| BIZ | 축 | 대상 | 판정 | 근거 |\n|---|---|---|---|---|\n| BIZ-01 | 결과 | 전체 | 확정 | INV-01 |\n| BIZ-04 | 결과 | 전체 | 확정 | INV-04 |\n\n## 7. 출처 기록\n\n| ID | 출처 | 참조 |\n|---|---|---|\n| INV-01 | 사용자 결정 | ISS-01 |\n| INV-04 | 사용자 결정 | ISS-02 |\n';
const ANALYSIS = '### ISS-01 마감\n\n**결정**: 월말에 마감한다\n\n### ISS-02 보관\n\n**결정**: 7일 보관한다\n';
const ANSWERS = [{ question_id: 'requirements-run-001-abc:1', answer: '말일 자정 (A): 말일 자정' }];

async function workspace(t, question = { title: '마감 시각은 언제인가요?', gap_ref: { biz: 'BIZ-01', gap: 1 }, options: [{ id: 'A', label: '말일 자정', consequence: '자정에 마감', effect: '목록에 표시' }] }) {
  const root = await mkdtemp(join(tmpdir(), 'brief-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const spec = join(root, 'docs/specs/p1'), asked = join(root, '.io/runtime/executions/requirements-run-001-abc');
  await mkdir(spec, { recursive: true }); await mkdir(asked, { recursive: true });
  await writeFile(join(spec, 'requirements.md'), DOC); await writeFile(join(spec, 'requirements-review.md'), REVIEW);
  await writeFile(join(asked, 'result.json'), JSON.stringify({ questions: [question] }));
  return root;
}

test('an answer comes with the activity it concerns, what that is tied to and its review rows, and only the names of the rest', async (t) => {
  const root = await workspace(t), brief = answerBrief({ root, planSetId: 'p1', answers: ANSWERS });
  for (const part of ['마감 시각은 언제인가요?', '자정에 마감', '### BIZ-01', '##### EX-09 통지 실패', '| BIZ-01 | 결과', '| INV-01 | 사용자 결정']) assert.ok(brief.includes(part), part);
  const [own, names] = brief.split('## Rules of the other activities (names only)');
  for (const part of ['BIZ-04', 'INV-04', '담당자에게만']) assert.ok(!own.includes(part), part);
  assert.match(names, /- BIZ-04 INV-04 /);
  assert.doesNotMatch(names, /담당자에게만/);
});

test('a question without an activity, an unknown one or a missing document takes the ordinary way', async (t) => {
  assert.equal(answerBrief({ root: await workspace(t, { title: '범위는?', options: [] }), planSetId: 'p1', answers: ANSWERS }), null);
  const root = await workspace(t);
  assert.equal(answerBrief({ root, planSetId: 'p1', answers: [{ question_id: 'requirements-run-009-xyz:1', answer: 'A' }] }), null);
  assert.equal(answerBrief({ root, planSetId: 'other', answers: ANSWERS }), null);
});

test('a question in plain words is about the activity whose point is still open', async (t) => {
  const root = await workspace(t, { title: '한도는 누가 주나요?', options: [] });
  await writeFile(join(root, 'docs/specs/p1/requirements-review.md'), REVIEW.replace('| BIZ-04 | 결과 | 전체 | 확정 |', '| BIZ-04 | 결과 | 전체 | 미정 |'));
  assert.match(answerBrief({ root, planSetId: 'p1', answers: ANSWERS }).split('## Rules of the other')[0], /### BIZ-04/);
});

test('what a discussion settled after the document was written comes with the rules it changes, and nothing when it settled nothing', async (t) => {
  const root = await workspace(t), path = join(root, 'docs/specs/p1/stakeholder-analysis.md'), git = (...args) => assert.equal(spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: root }).status, 0);
  const said = (issues, rows) => `## 사용자 결정\n\n${issues.map(([id, text]) => `### ${id} 이름\n\n**결정**: ${text}\n\n- 물은 것: 질문\n\n`).join('')}## 사용자 의도\n\n${rows.map((row, at) => `| ${at + 1} | ${row} | 바꾼다 | 말 | e:${at} |`).join('\n')}\n\n## 끝\n`;
  await writeFile(path, said([['ISS-01', '월말 마감'], ['ISS-02', '7일 보관']], ['마감한다']));
  git('init', '-q'); git('add', '-A'); git('commit', '-qm', 'done');
  assert.equal(discussionBrief({ root, planSetId: 'p1' }), null);
  await writeFile(path, said([['ISS-01', '월말 마감'], ['ISS-03', '30일 보관']], ['새로 이어 간다', '마감한다']));
  const [own, names] = discussionBrief({ root, planSetId: 'p1' }).split('## Rules of the other activities');
  for (const part of ['30일 보관', '| 1 | 새로 이어 간다', 'no longer valid: ISS-02', '### BIZ-04', '7일 보관']) assert.ok(own.includes(part), part);
  for (const part of ['월말 마감', '| 2 | 마감한다', '물은 것']) assert.ok(!own.includes(part), part);
  assert.match(names, /BIZ-01 INV-01/);
});

test('the reviewer of a few changed rules gets them with the decisions they cite, however many activities changed', async (t) => {
  const root = await workspace(t), slice = (list) => reviewSlice({ text: DOC, review: REVIEW, analysis: ANALYSIS, biz: list, ids: ['INV-01'], answered: answeredQuestions(root, ANSWERS) });
  for (const part of ['Changed entries: INV-01', '##### EX-09', 'ISS-01: 월말에 마감한다', 'answer of the user: 말일 자정']) assert.ok(slice(['BIZ-01']).includes(part), part);
  assert.doesNotMatch(slice(['BIZ-01']), /ISS-02|BIZ-04/);
  const wide = slice(['BIZ-01', 'BIZ-02', 'BIZ-03']);
  for (const part of ['Changed activities: BIZ-01, BIZ-02, BIZ-03', 'answer of the user: 말일 자정', 'return `unsupported` and `conflicts`']) assert.ok(wide.includes(part), part);
});

test('a run that only brings answers gets the short guide and the brief instead of the guide, references and checklist', async (t) => {
  const root = await workspace(t), source = process.cwd(), directory = join(root, 'x');
  await mkdir(directory); await mkdir(join(root, '.harness/internal-skills/requirements/references'), { recursive: true });
  const { cp } = await import('node:fs/promises');
  await cp(join(source, '.harness/internal-skills'), join(root, '.harness/internal-skills'), { recursive: true });
  const feedback_path = join(directory, 'feedback.json');
  const build = async (context, { feedback = null, answers = !feedback } = {}) => {
    if (feedback) await writeFile(feedback_path, JSON.stringify({ feedback }));
    const input = { schema_version: 1, execution_id: 'requirements-run-002-abc', skill: 'requirements', scope: 's', input_refs: [], context: { stage_id: 'requirements', plan_set_id: 'p1', ...context } };
    const input_path = join(directory, 'input.json'), schema_path = join(directory, 'schema.json'), answers_path = join(directory, 'answers.json');
    await writeFile(input_path, JSON.stringify(input)); await rm(answers_path, { force: true }); if (answers) await writeFile(answers_path, JSON.stringify(ANSWERS)); await rm(schema_path, { force: true });
    await writeOutputSchema({ root: source, input, prefix: 'runtime/executions/requirements-run-002-abc', path: schema_path, provider: 'codex' });
    return buildAssignment(root, { stage_id: 'requirements', execution_id: input.execution_id, guide: join(root, '.harness/internal-skills/requirements/GUIDE.md'), input_path, schema_path, answers_path, ...(feedback ? { feedback_path } : {}) }, { provider: 'codex', helpers: [{ agent_type: 'requirements_gap_reviewer', model: 'm', effort: 'high' }] });
  };
  const text = await build({});
  assert.match(text, /<guide>\n# requirements: 좁은 변경/);
  assert.match(text, /<change_brief>\n## Answers[\s\S]*### BIZ-01/);
  assert.match(text, /agent_type "requirements_gap_reviewer"/);
  assert.doesNotMatch(text, /<reference |<checklist/);
  const named = await build({ user_revision: true }, { feedback: 'INV-01은 말일 자정으로 바꿔' });
  assert.match(named, /<change_brief>\n## Activities the request names[\s\S]*### BIZ-01/);
  assert.match(named, /User revision — .*말일 자정/);
  assert.doesNotMatch(named, /<reference |<checklist|<focus>/);
  assert.match(await build({ user_revision: true }, { feedback: '보관하는 날을 늘려' }), /<change_brief>\n## The request names no rule/);
  assert.doesNotMatch(await build({ user_revision: true }, { feedback: RERUN_FEEDBACK }), /<change_brief>/, 'a plain rerun does the whole stage');
  await writeFile(join(root, 'docs/specs/p1/stakeholder-analysis.md'), '## 사용자 결정\n\n### ISS-77 새 결정\n\n**결정**: O1\n');
  assert.doesNotMatch(await build({ user_revision: true }, { feedback: 'INV-01은 말일 자정으로 바꿔' }), /<change_brief>/, 'a discussion result that is not written down has to be read');
});

test('a rewritten document is announced by the number of its changed rules, a small change by its lines', () => {
  assert.deepEqual(shownChanges(['a', 'b']), ['a', 'b']);
  assert.match(shownChanges(Array(31).fill('x'))[0], /^규칙 31개/);
});

test('a revision that names an unknown entry, or most activities, takes the ordinary way; a file name is no entry', async (t) => {
  const root = await workspace(t), brief = (request) => revisionBrief({ root, planSetId: 'p1', request });
  assert.ok(brief('INV-01을 고쳐').includes('### BIZ-01'));
  assert.match(brief('INV-01을 고쳐'), /## Rules of the other activities \(names only\)\n\n- BIZ-0[2-9] (?:INV|EX|AC)-\d+ /);
  assert.doesNotMatch(brief('INV-01을 고쳐').split('## Rules of the other activities')[1], /BIZ-01 /);
  assert.match(brief('예시: /i/requirements-BIZ-03-예시.md 처럼 바꿔'), /^## The request names no rule/);
  assert.equal(brief('INV-01, INV-02, EX-09를 고쳐'), null);
  assert.equal(brief('INV-77을 고쳐'), null);
});

test('a request that quotes a line finds its rule, and one that names nothing gets the names to pick from', async (t) => {
  const root = await workspace(t), brief = (request) => revisionBrief({ root, planSetId: 'p1', request });
  assert.match(brief('"담당자에게만 통지"를 "모두에게 통지"로 바꿔'), /## Activities the request names[\s\S]*##### INV-02/);
  const names = brief('통지를 모두에게 보내게 해');
  for (const part of ['names no rule', '- BIZ-02 INV-02', '- BIZ-04 INV-04']) assert.ok(names.includes(part), part);
  assert.ok(!names.includes('담당자에게만'));
  assert.match(shownEntries({ root, planSetId: 'p1', draftRoot: null, ids: ['INV-02'] }), /담당자에게만 통지/);
  assert.equal(shownEntries({ root, planSetId: 'p1', draftRoot: null, ids: ['INV-77'] }), null);
});

test('the reviewer waits for rows the author can repair, not for an open one', () => {
  const axes = ['입력·출처', '결과', '대상 판정', '대상 없음', '실패', '중복·재실행', '권한·공개', '보존·되돌림'];
  const doc = (over = {}) => `### BIZ-01 정산 (SD-01)\n\n#### 핵심 규칙\n\n##### INV-01 마감\n- 월말 마감\n\n#### 예외\n\n##### EX-01 실패\n- 처리: 표시\n\n### 6.5 업무 결정 점검\n\n| BIZ | 축 | 대상 | 판정 | 근거 |\n|---|---|---|---|---|\n${axes.map((axis) => over[axis] ?? `| BIZ-01 | ${axis} | ${/입력|실패/.test(axis) ? '장부' : '전체'} | 확정 | ${axis === '실패' ? 'EX-01' : 'INV-01'} |`).join('\n')}\n`;
  assert.deepEqual(rowsToRepair(doc()), []);
  const missing = { '입력·출처': '| BIZ-01 | 입력·출처 | 장부 | 확정 | INV-01 |\n| BIZ-01 | 입력·출처 | 환율 | 확정 | INV-01 |' };
  assert.match(rowsToRepair(doc(missing))[0].message, /must cover the same 대상/);
  assert.deepEqual(rowsToRepair(doc({ ...missing, 결과: '| BIZ-01 | 결과 | 전체 | 미정 | - |' })), []);
});
