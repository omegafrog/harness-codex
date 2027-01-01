// Tactical design that starts from a confirmed event storming result goes one part at a time: the user looks at each part before the
// next one builds on it. The record exists from the moment that result is written, so a design made without it is never held up.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { TACTICAL_DESIGN_PARTS } from './worktree-stages.mjs';

export const DESIGN_PARTS_GUIDE = '.harness/internal-skills/tactical-design/references/by-part.md';
const STAGE_GUIDE = '.harness/internal-skills/tactical-design/GUIDE.md';
// What each part is called for the user, the tables it fills under every context, and the guide sections that say how.
const PARTS = {
  'domain-model': { label: '도메인 모델', tables: ['도메인 모델', 'Aggregate', '규칙 책임'], sections: [], next: '모델을 어그리거트로 나눕니다.' },
  // What is saved as one is looked at on its own: a model made for one activity does not see what the others do to it.
  'aggregate-design': { label: '어그리거트 나누기', tables: ['Aggregate'], sections: [], next: '커맨드마다 어그리거트를 불러와 실행하고 저장하는 애플리케이션 서비스를 만듭니다.' },
  'application-service': { label: '애플리케이션 서비스', tables: ['Application Service', '사용 인터페이스'], sections: ['Section `application-service`'], next: '업무 경계를 맞추고 설계 전체를 검토합니다.' },
  'context-boundary': { label: '업무 경계와 전체 검토', tables: [], sections: ['Section `context-boundary`', 'Review and submission'], next: '' },
};
const ORDER = TACTICAL_DESIGN_PARTS.filter((id) => PARTS[id]), LAST = ORDER.at(-1);
export const MODEL_METHOD = '.harness/internal-skills/tactical-design/references/model-from-storm.md';
const recordPath = (root, planSetId) => join(root, '.io/runtime/stakeholders', planSetId, 'design-parts.json');
export function readDesignParts(root, planSetId) {
  try { const record = JSON.parse(readFileSync(recordPath(root, planSetId), 'utf8')); return Array.isArray(record?.done) ? record : null; } catch { return null; }
}
const save = (root, planSetId, record) => { const path = recordPath(root, planSetId); mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, `${JSON.stringify(record, null, 1)}\n`); };

// `storm` is the answer that confirmed the event storming result; another confirmation starts the parts anew.
export function startDesignParts(root, planSetId, storm) {
  if (readDesignParts(root, planSetId)?.storm !== storm) save(root, planSetId, { storm, done: [], whole: false });
}

// The part to do now, or null when no part has to wait for the user any more: the last one ends with the approval of the design.
export function openDesignPart(root, planSetId) {
  const record = planSetId ? readDesignParts(root, planSetId) : null;
  if (!record || record.whole) return null;
  // A part added later does not open again behind one that was done.
  const part = ORDER.slice(Math.max(-1, ...record.done.map((id) => ORDER.indexOf(id))) + 1)[0];
  return part && part !== LAST ? part : null;
}
export const designByPart = (root, planSetId) => existsSync(join(root, DESIGN_PARTS_GUIDE)) && openDesignPart(root, planSetId) !== null;

// The user looked at `part` and goes on; `whole`: without stopping again.
export function acceptDesignPart(root, planSetId, part, { whole = false } = {}) {
  if (openDesignPart(root, planSetId) !== part) throw new Error(`${part} is not the part that waits for the user (${openDesignPart(root, planSetId) ?? 'none'} is)`);
  const record = readDesignParts(root, planSetId);
  save(root, planSetId, { ...record, done: [...record.done, part], whole: whole || record.whole });
}

function sectionRanges(root, titles) {
  const lines = readFileSync(join(root, STAGE_GUIDE), 'utf8').split('\n'), heads = lines.flatMap((line, at) => (/^## /.test(line) ? [at] : []));
  return titles.map((title) => { const from = heads.find((at) => lines[at] === `## ${title}`), to = heads.find((at) => at > from) ?? lines.length; if (from === undefined) throw new Error(`${STAGE_GUIDE} has no section "${title}"`); return `${from + 1}-${to}`; });
}
// What the worker does now: one part and a stop, or everything that is left.
export function designPartStep(root, planSetId) {
  const part = openDesignPart(root, planSetId), record = readDesignParts(root, planSetId);
  const todo = part ? [part] : ORDER.filter((id) => !record?.done.includes(id));
  return { parts: todo, guide: STAGE_GUIDE, read_lines: sectionRanges(root, todo.flatMap((id) => PARTS[id].sections)),
    next: part ? `do this part only, then \`pause --part ${part}\`` : 'do these parts to the end and submit the design as the guide says' };
}

// The tables of one part out of the whole design, for the user to look at.
export function partDocument(design, part) {
  const contexts = design.split(/^(?=## )/m).filter((block) => /^## /.test(block)).map((block) => [block.split('\n')[0], block.split(/^(?=### )/m).filter((table) => PARTS[part].tables.some((title) => table.split('\n')[0].trim() === `### ${title}`))]).filter(([, tables]) => tables.length);
  return contexts.length ? `# ${PARTS[part].label}\n\n${contexts.map(([head, tables]) => `${head}\n\n${tables.map((table) => table.trim()).join('\n\n')}\n`).join('\n')}` : null;
}

// Rule ids in the tables of the part that the requirements do not hold any more.
export const staleIds = (text, requirements) => [...new Set(String(text).match(/\b(?:BIZ|INV|EX|AC)-\d+\b/g) ?? [])].filter((id) => !new RegExp(`\\b${id}\\b`).test(requirements));

// Some contexts have their aggregates and the user wants to see them before the rest is made.
export function aggregateQuestion(executionId, seen, left, documentPath) {
  const shared = { evidence: [], excludes: [] };
  return [{ question_id: `${executionId}:1`, title: `${seen.join(', ')} 영역의 어그리거트대로 나머지 영역도 나눌까요? 문서: ${documentPath}`,
    context: { settled_rules: [`아직 나누지 않은 영역: ${left.join(', ')}`], why_now: '같은 방식으로 나머지 영역을 나누기 때문에 먼저 확인받습니다.' }, options: [
      { id: 'go_on', label: '나머지 영역도 나누기', consequence: '남은 영역을 같은 방식으로 나누고 다시 멈춥니다.', effect: '전체 어그리거트를 보여주고 멈춥니다.', example: `다음 영역은 ${left[0]}입니다.`, ...shared },
      { id: 'change_first', label: '바꿀 곳을 지정하고 결과를 다시 보기', consequence: '지정한 곳만 고친 뒤 결과를 다시 보여줍니다.', effect: '지정한 곳만 바뀝니다.', example: '어그리거트 이름과 바꿀 내용을 적습니다.', ...shared },
    ], recommended_option_id: 'go_on', rationale: '이 영역의 모든 어그리거트에 함께 저장할 이유가 있습니다.', decision_kind: null }];
}

// Some activities have their model and the user wants to see it before the rest is made.
export function modelQuestion(executionId, seen, left, documentPath) {
  const shared = { evidence: [], excludes: [] };
  return [{ question_id: `${executionId}:1`, title: `${seen.join(', ')} 도메인 모델대로 나머지 업무의 모델도 만들까요? 문서: ${documentPath}`,
    context: { settled_rules: [`아직 모델이 없는 업무: ${left.join(', ')}`], why_now: '같은 방식으로 나머지 업무를 만들기 때문에 먼저 확인받습니다.' }, options: [
      { id: 'go_on', label: '나머지 업무의 모델도 만들기', consequence: '남은 업무의 모델을 같은 방식으로 만들고 다시 멈춥니다.', effect: '전체 도메인 모델을 보여주고 멈춥니다.', example: `다음 업무는 ${left[0]}입니다.`, ...shared },
      { id: 'change_first', label: '바꿀 곳을 지정하고 결과를 다시 보기', consequence: '지정한 곳만 고친 뒤 결과를 다시 보여줍니다.', effect: '지정한 곳만 바뀝니다.', example: '모델 이름과 바꿀 내용을 적습니다.', ...shared },
    ], recommended_option_id: 'go_on', rationale: '이 업무의 규칙과 커맨드가 모두 모델에 들어갔습니다.', decision_kind: null }];
}

export function partQuestion(executionId, part, documentPath) {
  const following = PARTS[ORDER[ORDER.indexOf(part) + 1]], shared = { evidence: [], excludes: [] };
  return [{ question_id: `${executionId}:1`, title: `${PARTS[part].label} 결과로 다음 순서를 진행할까요? 문서: ${documentPath}`,
    context: { settled_rules: [`다음 순서: ${following.label}`], why_now: '다음 순서가 이 결과 위에서 만들어지기 때문에 먼저 확인받습니다.' }, options: [
      { id: 'go_on', label: '다음 순서만 진행', consequence: `${following.label}까지만 설계하고 다시 멈춥니다.`, effect: '다음 결과를 보여주고 멈춥니다.', example: PARTS[part].next, ...shared },
      { id: 'go_whole', label: '멈추지 않고 설계 끝까지 진행', consequence: '남은 순서를 이어서 마치고 설계 전체를 한 번에 보여줍니다.', effect: '중간 확인 없이 설계 전체가 나옵니다.', example: '설계 검토까지 마친 문서를 승인합니다.', ...shared },
      { id: 'change_first', label: '바꿀 곳을 지정하고 결과를 다시 보기', consequence: '지정한 곳만 고친 뒤 결과를 다시 보여줍니다.', effect: '지정한 곳만 바뀝니다.', example: '모델 이름과 바꿀 내용을 적습니다.', ...shared },
    ], recommended_option_id: 'go_on', rationale: '이 부분의 검사를 통과했습니다.', decision_kind: null }];
}
