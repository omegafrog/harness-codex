import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { confirmIntent, intentConfirmed, roundInput, writeSections } from '../.harness/src/stakeholders/discussion.mjs';
import { unconfirmedIntentDecision } from '../.harness/src/stakeholders/start-guard.mjs';
import { refreshDiscussionSections } from '../.harness/src/workflow/stakeholder-analysis-gate.mjs';
import { declaredAnswers } from '../.harness/src/workflow/answer-text.mjs';
import { ownSectionErrors } from '../.harness/src/workflow/output-schema.mjs';
import { started } from './support/discussion.mjs';

const unconfirmed = () => { const ledger = started('환불 기능', null); ledger.intent.items.find((item) => item.kind === 'budget').unknown = true; return ledger; };

test('the answer on the intent fills the unknown item, corrects a named one and confirms the rest', () => {
  const ledger = unconfirmed();
  const budget = ledger.intent.items.find((item) => item.kind === 'budget').id;
  assert.throws(() => roundInput(ledger, 'LENS-TECH', 1), /confirm --input/);
  assert.throws(() => confirmIntent(ledger, { source: 'run-1:1', changes: [] }), /still unknown/);
  assert.throws(() => confirmIntent(ledger, { source: '사용자', changes: [] }), /source must be/);
  const done = confirmIntent(ledger, { source: 'run-1:1', changes: [{ id: budget, text: '구독 한도 안' }, { id: 'INT-02', text: '승인자만 환불하고 다시 실패하면 보류한다' }] });
  assert.ok(intentConfirmed(done));
  assert.equal(done.intent.items.find((item) => item.id === 'INT-02').text, '승인자만 환불하고 다시 실패하면 보류한다');
  assert.equal(roundInput(done, 'LENS-FINANCE', 1).intent.find((item) => item.id === budget).text, '구독 한도 안');
  assert.ok(!intentConfirmed(ledger), 'the record before the answer is not changed');
});

test('choosing to change something needs the words of the change', () => {
  const questions = [{ question_id: 'run-1:1', title: '의도 확인', options: [{ id: 'confirm', label: '맞음' }, { id: 'revise', label: '고칠 내용이 있음' }] }];
  assert.match(declaredAnswers(questions, { choices: [{ question_id: 'run-1:1', option_id: 'revise' }] }).clarification, /own words/);
  assert.equal(declaredAnswers(questions, { choices: [{ question_id: 'run-1:1', option_id: 'revise', text: '채우고 확정' }] }).answers[0].answer, '고칠 내용이 있음 (revise): 채우고 확정');
  assert.ok(declaredAnswers(questions, { choices: [{ question_id: 'run-1:1', option_id: 'confirm' }] }).answers);
});

test('a merged stage cannot wait for its own section, and can hand back to an earlier stage', () => {
  const blocked = (owner_stage) => ({ status: 'blocked', code: 'DEPENDENCY_INCOMPLETE', result: { code: 'DEPENDENCY_INCOMPLETE', owner_stage } });
  assert.equal(ownSectionErrors('discover', blocked('stakeholder-analysis'))[0].rule, 'own_section_dependency');
  assert.equal(ownSectionErrors('requirements', blocked('stakeholder-analysis')), null);
  assert.equal(ownSectionErrors('tactical-code', blocked('tactical-code')), null);
});

test('no role starts before the intent is confirmed, and differing sections are written again by code', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'intent-guard-')); t.after(() => rmSync(root, { recursive: true, force: true }));
  const io = join(root, '.io');
  for (const path of ['runtime/orchestrator', 'runtime/stakeholders/plan-a', 'plan-a/discover/run-2']) mkdirSync(join(io, path), { recursive: true });
  writeFileSync(join(io, 'runtime/orchestrator/state.json'), JSON.stringify({ stages: { discover: { status: 'running', execution_id: 'run-2' } } }));
  const save = (ledger) => writeFileSync(join(io, 'runtime/stakeholders/plan-a/discussion.json'), JSON.stringify(ledger));
  const spawn = (agent_type) => ({ hook_event_name: 'PreToolUse', tool_name: 'spawn_agent', tool_input: { agent_type }, cwd: root });
  const before = unconfirmed(); save(before);
  assert.match(unconfirmedIntentDecision(spawn('stakeholder_persona')), /confirm/);
  assert.equal(unconfirmedIntentDecision(spawn('workflow_stage')), null);
  const after = confirmIntent(before, { source: 'run-1:1', changes: [{ id: before.intent.items.find((item) => item.unknown).id, text: '월 10만원' }] });
  save(after);
  assert.equal(unconfirmedIntentDecision(spawn('stakeholder_persona')), null);

  const document = join(root, 'docs/specs/plan-a/stakeholder-analysis.md');
  mkdirSync(join(root, 'docs/specs/plan-a'), { recursive: true });
  writeFileSync(document, `${writeSections('# 분석\n', before)}\n## 요청과 범위\n\n작업자가 쓴 글\n`);
  const refresh = () => refreshDiscussionSections({ root, input: { session_directory: io }, planSetId: 'plan-a', draftExecutionId: 'run-2' });
  assert.equal(await refresh(), true);
  assert.match(readFileSync(document, 'utf8'), /사용자 확인: run-1:1[\s\S]*작업자가 쓴 글/);
  assert.equal(await refresh(), false);
});
