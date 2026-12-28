import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { acceptedMock, screenMockErrors, screenMockState } from '../.harness/src/workflow/screen-mock.mjs';
import { assertQuestionPreviews } from '../.harness/src/workflow/questions.mjs';
import { declaredAnswers } from '../.harness/src/workflow/answer-text.mjs';
import { compactQuestions } from '../.harness/src/workflow/stage-cli.mjs';

const PAGE = 'runtime/executions/f1/screen-mock/index.html';
const question = (session, over = {}) => ({ question_id: 'f1:1', decision_kind: 'screen_mock', title: `시안을 확인해 주세요: ${join(session, PAGE)}`, recommended_option_id: 'build', rationale: '검색 결과가 먼저 보인다.',
  options: [{ id: 'build', label: '이 시안대로 만든다' }, { id: 'revise', label: '시안을 고쳐 다시 본다' }], ...over });

async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'screen-mock-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const session = join(root, '.io');
  await mkdir(join(root, 'docs/plans/p'), { recursive: true });
  await mkdir(join(session, PAGE, '..'), { recursive: true });
  await writeFile(join(session, PAGE), '<!doctype html>');
  const ticket = (status, body) => writeFile(join(root, 'docs/plans/p/T.md'), `---\nstatus: ${status}\n---\n${body}\n`);
  await ticket('planned', '# 화면');
  return { root, session, ticket, state: (accepted) => screenMockState({ root, session, planSetId: 'p', planId: 'T', accepted }) };
}

test('screens are not finished before the user accepts the mock, and the acceptance lasts until the ticket text changes', async (t) => {
  const { session, ticket, state } = await fixture(t);
  assert.deepEqual(state(), { status: 'required' });
  assert.equal(screenMockErrors({ context: { screen_mock: state() } }, { status: 'completed' }).length, 1);
  assert.deepEqual(screenMockErrors({ context: { screen_mock: state() } }, { status: 'action_required' }), []);

  const asked = question(session), answer = (option_id, text) => declaredAnswers([asked], { choices: [{ question_id: 'f1:1', option_id, text }] }).answers;
  assert.equal(acceptedMock([asked], answer('revise', '버튼을 위로')), null);
  const accepted = acceptedMock([asked], answer('build', '좋아'));
  assert.deepEqual(accepted, { pages: [PAGE], option_id: 'build' });
  assert.equal(state(accepted).status, 'accepted');
  await ticket('in_progress', '# 화면');
  assert.deepEqual(state(), { status: 'accepted', option_id: 'build', pages: [PAGE] });
  assert.deepEqual(screenMockErrors({ context: { screen_mock: state() } }, { status: 'completed' }), []);
  await ticket('planned', '# 화면과 새 값');
  assert.deepEqual(state(), { status: 'required' });
});

test('a mock question shows a real page, and its answer must say whether the user accepted it', async (t) => {
  const { session } = await fixture(t);
  await assertQuestionPreviews({ session, question: question(session) });
  await assert.rejects(assertQuestionPreviews({ session, question: question(session, { title: '시안을 확인해 주세요' }) }), /must name the HTML mock/);
  await assert.rejects(assertQuestionPreviews({ session, question: question(session, { title: '확인: .io/runtime/executions/f1/none.html' }) }), /does not exist/);
  await assert.rejects(assertQuestionPreviews({ session, question: question(session, { options: [{ id: 'build', label: 'a' }, { id: 'other', label: 'b' }] }) }), /id revise/);
  assert.match(declaredAnswers([question(session)], { choices: [{ question_id: 'f1:1', text: '좋아' }] }).clarification, /option_id revise/);
  assert.deepEqual(compactQuestions([question(session)], { session })[0].mock_pages, [join(session, PAGE)]);
});
