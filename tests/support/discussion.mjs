// A stakeholder discussion in every state the tests need, built only through the public functions.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ROLE_IDS, recordCheck, recordReply, startDiscussion, writeSections } from '../../.harness/src/stakeholders/discussion.mjs';

export const INTENT = [['goal', '환불을 빨리 끝낸다'], ['must', '승인자만 환불한다'], ['wont', '부분 환불은 하지 않는다'], ['priority', '정확성이 속도보다 먼저다'], ['budget', '월 10만 원']]
  .map(([kind, text], index) => ({ id: `INT-0${index + 1}`, kind, text, source: '사용자 결정', ...(kind === 'goal' ? { measure: '하루 안에 끝난다' } : {}) }));
export const ANSWER = 'fixture-intent:1';
export const started = (request = '환불 기능', confirmed = ANSWER) => startDiscussion(null, { request, ideas: [{ name: request, quote: request, source: '요청 원문', offered: false, settled: [{ rule: 'INV-01', text: '승인자만 환불한다' }] }], topics_left_out: [], intent: { items: INTENT, ...(confirmed ? { confirmed_by: confirmed } : {}) } });
export const opinions = (ledger, stance = 'support') => ledger.ideas.map(({ id }) => ({ idea: id, stance, opinion: '쓰는 사람이 돈을 빨리 돌려받는다' }));
export const reflected = (ledger) => ledger.intent.items.map((item) => ({ intent_id: item.id, result: 'reflected', by: ['ISS-01'] }));

// A finished discussion in which no role had anything to propose.
export function quietDiscussion(request) {
  const ledger = started(request);
  for (const id of ROLE_IDS) recordReply(ledger, id, 1, { opinions: opinions(ledger), proposals: [] });
  recordCheck(ledger, { checks: reflected(ledger) });
  return ledger;
}

// Puts that discussion where the runner looks for it and returns the document with its sections.
export function withDiscussion(session, planSetId, document, ledger = quietDiscussion()) {
  const answers = join(session, 'runtime/executions/fixture-intent');
  const directory = join(session, 'runtime/stakeholders', planSetId);
  mkdirSync(answers, { recursive: true }); mkdirSync(directory, { recursive: true });
  writeFileSync(join(answers, 'decision-answers.json'), JSON.stringify([{ question_id: ANSWER, answer: '맞음' }]));
  writeFileSync(join(directory, 'discussion.json'), JSON.stringify(ledger));
  return writeSections(document, ledger);
}
