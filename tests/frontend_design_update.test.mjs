import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync, copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { designChanges, designUpdateOwed, designUpdateRejection, prepareDesignUpdate } from '../.harness/src/workflow/frontend-design-update.mjs';

const HEAD = '| 화면 | AS | 필요 응답 필드 | 근거 |\n|---|---|---|---|\n';
const REQ = '# R\n\n- **AC-01** 결과를 본다.\n- **AC-02** 실험을 비교한다.\n';
const TD = '# D\n\n| AS-01 | show results |\n| AS-02 | compare |\n';
const UI = `${HEAD}| 결과 | AS-01 | \`status\` | AC-01 |\n| 실험 | AS-02 | \`passRate\` | AC-02 |\n`;
const OLD_BRIEF = '# 브리프\n\n## 목표\n관리자가 평가를 본다.\n\n### 화면: 결과\n결과 화면은 실행 상태를 보여 준다.\n배치: 실패 행을 위에 둔다.\n강조: 상태가 앞선다.\n상태: 빈 목록은 표 자리에 둔다.\n\n### 화면: 실험\n실험 화면은 통과 비율을 비교한다.\n배치: 기준 옆에 변경을 둔다.\n강조: 차이 값이 앞선다.\n상태: 비교 불가는 값 자리에 둔다.\n';
// An update writes into the section of the screen it concerns.
const within = (brief, screen, text) => brief.replace(`### 화면: ${screen}\n`, `### 화면: ${screen}\n${text}\n`);
const submission = (content) => ({ status: 'completed', code: 'OK', result: { artifact_contents: content ? [{ name: 'frontend-design.md', kind: 'frontend_design_brief', content }] : [] } });

async function project(t) {
  const root = await mkdtemp(join(tmpdir(), 'design-update-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const put = async (path, text) => { await mkdir(dirname(join(root, path)), { recursive: true }); await writeFile(join(root, path), text); };
  const docs = async ({ req = REQ, td = TD, ui = UI } = {}) => { await put('docs/specs/p/requirements.md', req); await put('docs/specs/p/tactical-design.md', td); await put('docs/implementation/p/ui.md', ui); };
  const git = (args, date) => execFileSync('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { stdio: 'ignore', env: { ...process.env, GIT_COMMITTER_DATE: date, GIT_AUTHOR_DATE: date } });
  const design = async (id, brief, feedback) => {
    const dir = `.io/runtime/executions/${id}`;
    await put(`${dir}/artifacts/frontend-design.md`, brief);
    await put(`${dir}/result.json`, JSON.stringify({ artifacts: [{ base: 'session', path: `runtime/executions/${id}/artifacts/frontend-design.md`, kind: 'frontend_design_brief' }] }));
    if (feedback) await put(`${dir}/feedback.json`, JSON.stringify({ feedback }));
  };
  const listPath = (id) => join(root, `.io/runtime/executions/${id}/design-changes.json`);
  const list = async (id) => JSON.parse(await readFile(listPath(id), 'utf8'));
  const fill = async (id, answer) => { const value = await list(id); value.entries = value.entries.map((entry) => ({ ...entry, ...answer(entry) })); await writeFile(listPath(id), JSON.stringify(value)); };
  const start = (executionId, entry) => prepareDesignUpdate({ root, planSetId: 'p', executionId, entry });
  const submit = (executionId, content) => { if (content) useImpeccable(root, executionId, '결과 화면은 실행 상태를 보여 준다.', { content }); return bare(executionId, content); };
  const bare = (executionId, content) => designUpdateRejection({ root, planSetId: 'p', executionId, raw: submission(content) });
  return { root, put, docs, git, design, list, fill, start, submit, bare };
}
const SKILL_REF = '.harness/internal-skills/frontend-design/vendor/impeccable/reference';
const RULES = Object.fromEntries(['shape.md', 'mode-operate.md'].map((name) => [name, readFileSync(join(SKILL_REF, name), 'utf8').split('\n').find((line) => line.length > 60 && !line.startsWith('#')).trim()]));
// What a designer that used Impeccable leaves behind: the wrapper's run log and its decisions.
const ASPECT = { 배치: 'layout', 강조: 'emphasis', 상태: 'states' };
function useImpeccable(root, id, quote, { run = true, reason = 'r', content = '' } = {}) {
  mkdirSync(join(root, SKILL_REF), { recursive: true });
  for (const name of Object.keys(RULES)) copyFileSync(join(SKILL_REF, name), join(root, SKILL_REF, name));
  if (run) appendFileSync(join(root, '.io/runtime/impeccable-runs.jsonl'), `${JSON.stringify({ at: new Date().toISOString(), verb: 'context', status: 0 })}\n`);
  writeFileSync(join(root, `.io/runtime/executions/${id}/impeccable-use.json`), JSON.stringify({ decisions: [...Object.entries(RULES).map(([playbook, rule_quote]) => ({ playbook, rule_quote, brief_quote: quote, reason })), ...screenDecisions(content)] }));
}
const screenDecisions = (content) => content.split(/^### 화면: /m).slice(1).flatMap((part) => [...part.matchAll(/^(배치|강조|상태): .+$/gm)].map(([line, word]) => (
  { screen: part.split('\n')[0], aspect: ASPECT[word], playbook: 'mode-operate.md', rule_quote: RULES['mode-operate.md'], brief_quote: line, reason: `${line} 때문` })));
const completed = (id, started, attempts = []) => ({ status: 'completed', execution_id: id, started_at: started, updated_at: started, attempts });

test('a change list names only what changed behind the screens, one entry per rule', () => {
  const { entries, newIds } = designChanges({ requirements: REQ, design: TD, ui: UI }, {
    requirements: REQ.replace('결과를 본다.', '결과를 본다. 원본 청크 내용과 순위를 본다.') + '- **AC-03** 새 기준.\n',
    design: TD.replace('compare |', 'compare; report token cost |'), ui: UI.replace('`passRate`', '`passRate`; 토큰 합으로 비용을 비교한다.'),
  });
  assert.deepEqual(entries.map((entry) => entry.source), ['ui.md: 실험', 'AC-01', 'AS-02']);
  assert.match(entries[1].sentence, /원본 청크/);
  assert.deepEqual(entries[1].screens, ['결과']);
  assert.match(entries[2].sentence, /line\(s\) 4/);
  assert.deepEqual(newIds, ['AC-03']);
});

test('a design older than the check is compared with the documents committed when it was made, not with an unproven later update', async (t) => {
  const p = await project(t);
  p.git(['init', '-q']);
  await p.docs();
  p.git(['add', 'docs']); p.git(['commit', '-qm', 'old'], '2026-01-01T00:00:00Z');
  await p.docs({ req: REQ.replace('결과를 본다.', '결과를 본다. 원본 청크 내용과 순위를 본다.') });
  p.git(['commit', '-qam', 'new'], '2026-01-05T00:00:00Z');
  await p.design('d-old', OLD_BRIEF);
  await p.design('d-update', OLD_BRIEF, 'Update mode: compare it yourself');
  const old = completed('d-old', '2026-01-02T00:00:00Z'), update = completed('d-update', '2026-01-06T00:00:00Z', [old]);
  const owed = (entry) => designUpdateOwed({ root: p.root, planSetId: 'p', entry });
  assert.equal(owed(update), true);
  assert.equal(owed(old), false);
  const note = p.start('d-now', update);
  assert.match(note, /since d-old/);
  assert.match(note, /d-update/);
  assert.deepEqual((await p.list('d-now')).entries.map((entry) => entry.source), ['AC-01']);
  // Redone once: a design started under the check is judged at submission, never by this rule.
  await p.design('d-now', OLD_BRIEF, 'x');
  assert.equal(owed(completed('d-now', '2026-01-07T00:00:00Z', [update])), false);
});

test('a brief is sent back until every change is quoted from it or explained, and only an accepted one becomes the next baseline', async (t) => {
  const p = await project(t);
  await p.docs();
  assert.equal(p.start('d1', null), null);
  assert.equal(p.submit('d1', OLD_BRIEF), null);
  await p.design('d1', OLD_BRIEF);
  const first = completed('d1', '2026-01-01T00:00:00Z');
  assert.match(p.start('same', first), /No source of the design changed since d1/);

  await p.docs({ req: REQ.replace('결과를 본다.', '결과를 본다. 원본 청크 내용과 순위를 본다.') });
  assert.match(p.start('d2', first), /Screens: 결과\./);
  assert.match(p.submit('d2', OLD_BRIEF).problems[0], /AC-01: neither/);
  await p.fill('d2', () => ({ brief_quote: '결과 화면은 원본 청크를 보여 준다.' }));
  assert.match(p.submit('d2', OLD_BRIEF).problems[0], /not text of the submitted brief/);
  await p.fill('d2', () => ({ brief_quote: '결과 화면은 실행 상태를 보여 준다.' }));
  assert.match(p.submit('d2', OLD_BRIEF).problems[0], /already in the previous brief/);

  // The rejected design is not a baseline: the same change is still owed by the next one.
  await p.design('d2', OLD_BRIEF, 'x');
  assert.match(p.start('d3', completed('d2', '2026-01-02T00:00:00Z', [first])), /since d1/);
  const brief = within(OLD_BRIEF, '결과', '결과 화면은 청크 원문과 순위를 단계별로 보여 준다.');
  // Dropping entries from the file does not drop them from the check.
  await writeFile(join(p.root, '.io/runtime/executions/d3/design-changes.json'), JSON.stringify({ entries: [] }));
  assert.equal(p.submit('d3', brief).problems.length, 1);
  await p.fill('d3', () => ({ brief_quote: '청크 원문과 순위를  단계별로' }));
  assert.match(p.submit('d3', `${brief}- 1. AC-01 — brief_quote: 청크 원문과 순위를 단계별로`).problems[0], /change list itself/);
  await p.put('.io/runtime/executions/d3/artifacts/frontend-design.md', 'an earlier draft');
  assert.match(p.submit('d3', brief).problems[0], /differs from the submitted brief/);
  await p.put('.io/runtime/executions/d3/artifacts/frontend-design.md', brief);
  assert.equal(p.submit('d3', brief), null);
  await p.design('d3', brief, 'x');
  assert.match(p.start('d4', completed('d3', '2026-01-03T00:00:00Z', [first])), /No source of the design changed since d3/);
});

test('the worker edits its own copy, and a checked brief whose recording failed is taken over with its answers', async (t) => {
  const p = await project(t);
  await p.docs();
  p.start('d1', null); p.submit('d1', OLD_BRIEF); await p.design('d1', OLD_BRIEF);
  const first = completed('d1', '2026-01-01T00:00:00Z');
  await p.docs({ req: REQ.replace('결과를 본다.', '결과를 본다. 원본 청크 내용과 순위를 본다.') });
  const draft = (id) => readFile(join(p.root, `.io/runtime/executions/${id}/design-brief-draft.md`), 'utf8');
  p.start('d2', first);
  assert.equal(await draft('d2'), OLD_BRIEF);
  const brief = within(OLD_BRIEF, '결과', '결과 화면은 청크 원문과 순위를 보여 준다.');
  await p.fill('d2', () => ({ brief_quote: '청크 원문과 순위를 보여 준다' }));
  assert.equal(p.submit('d2', brief), null);
  await p.put('.io/runtime/executions/d2/output.json', JSON.stringify(submission(brief)));
  const failed = { status: 'failed', execution_id: 'd2' };
  assert.match(p.start('d3', { status: 'cancelled', execution_id: 'd2b', attempts: [first, failed] }), /1 answer\(s\) come from d2/);
  assert.equal(await draft('d3'), brief);
  assert.equal(p.submit('d3', brief), null);
});

test('a screen row the design itself changes in ui.md must be in the brief too; a result without a brief is not checked', async (t) => {
  const p = await project(t);
  await p.docs();
  p.start('d1', null); p.submit('d1', OLD_BRIEF); await p.design('d1', OLD_BRIEF);
  p.start('d2', completed('d1', '2026-01-01T00:00:00Z'));
  await p.docs({ ui: UI.replace('`passRate`', '`passRate`; 토큰 합으로 비용을 비교한다.') });
  assert.equal(p.submit('d2', null), null);
  assert.match(p.submit('d2', OLD_BRIEF).problems[0], /ui\.md: 실험/);
  await p.fill('d2', () => ({ reason: '화면 문구가 그대로다.' }));
  assert.equal(p.submit('d2', OLD_BRIEF), null);
});

test('a brief needs a context run of this execution and playbook rules that exist, for a new design and an update alike', async (t) => {
  const p = await project(t);
  await p.docs();
  p.start('d1', null);
  const quote = '결과 화면은 실행 상태를 보여 준다.';
  assert.match(p.bare('d1', OLD_BRIEF).problems.join('\n'), /Impeccable was not used[\s\S]*impeccable-use\.json is missing/);
  useImpeccable(p.root, 'd1', quote, { run: false, content: OLD_BRIEF });
  assert.deepEqual(p.bare('d1', OLD_BRIEF).problems.length, 1);
  await p.put('.io/runtime/impeccable-runs.jsonl', `${JSON.stringify({ at: '2020-01-01T00:00:00Z', verb: 'context', status: 0 })}\n`);
  assert.match(p.bare('d1', OLD_BRIEF).problems[0], /was not used/);
  useImpeccable(p.root, 'd1', '브리프에 없는 문장이다.', { content: OLD_BRIEF });
  assert.match(p.bare('d1', OLD_BRIEF).problems[0], /not text of the submitted brief/);
  const use = join(p.root, '.io/runtime/executions/d1/impeccable-use.json');
  await writeFile(use, JSON.stringify({ decisions: [{ playbook: 'mode-operate.md', rule_quote: 'a rule that this playbook never states', brief_quote: quote }, { playbook: '../../x.md', rule_quote: 'x', brief_quote: quote }] }));
  assert.match(p.bare('d1', OLD_BRIEF).problems.join('\n'), /not text of that playbook[\s\S]*no such playbook[\s\S]*no decision from shape\.md/);
  useImpeccable(p.root, 'd1', quote, { content: OLD_BRIEF });
  assert.equal(p.bare('d1', OLD_BRIEF), null);
  await p.design('d1', OLD_BRIEF);
  await p.docs({ req: REQ.replace('결과를 본다.', '결과를 본다. 순위를 본다.') });
  p.start('d2', completed('d1', '2026-01-01T00:00:00Z'));
  await p.fill('d2', () => ({ reason: '이미 보인다.' }));
  useImpeccable(p.root, 'd2', quote, { reason: '' });
  assert.match(p.bare('d2', OLD_BRIEF).problems[0], /already in the previous brief/);
});

test('an accepted design is not reopened to use Impeccable; only a later change reaches it', async (t) => {
  const p = await project(t);
  await p.docs();
  p.start('d1', null); p.submit('d1', OLD_BRIEF); await p.design('d1', OLD_BRIEF);
  const basePath = '.io/runtime/executions/d1/design-base.json';
  const { impeccable, ...older } = JSON.parse(await readFile(join(p.root, basePath), 'utf8'));
  assert.equal(impeccable, true);
  await p.put(basePath, JSON.stringify(older));
  const first = completed('d1', '2026-01-01T00:00:00Z');
  assert.equal(designUpdateOwed({ root: p.root, planSetId: 'p', entry: first }), false);
  await p.docs({ req: REQ.replace('결과를 본다.', '결과를 본다. 순위를 본다.') });
  const note = p.start('d2', first);
  assert.match(note, /Screens: 결과\./);
  assert.doesNotMatch(note, /every screen/);
});

test('a brief has one section per screen, and an update changes only the sections its changes concern', async (t) => {
  const p = await project(t);
  await p.docs();
  p.start('d1', null);
  assert.match(p.submit('d1', '결과 화면은 실행 상태를 보여 준다.').problems.join('\n'), /0 sections titled "화면: 결과"[\s\S]*0 sections titled "화면: 실험"/);
  assert.match(p.submit('d1', `${OLD_BRIEF}\n### 화면: 결과\n또 다른 설명\n\n### 화면: 없는 화면\nx\n`).problems.join('\n'), /2 sections titled "화면: 결과"[\s\S]*없는 화면" names no screen/);
  assert.equal(p.submit('d1', OLD_BRIEF), null);
  await p.design('d1', OLD_BRIEF);
  const first = completed('d1', '2026-01-01T00:00:00Z');
  await p.docs({ req: REQ.replace('결과를 본다.', '결과를 본다. 순위를 본다.') });
  p.start('d2', first);
  const ranked = within(OLD_BRIEF, '결과', '결과 화면은 순위를 보여 준다.');
  await p.fill('d2', () => ({ brief_quote: '결과 화면은 순위를 보여 준다' }));
  assert.match(p.submit('d2', `${ranked}\n## 갱신 범위\n순위를 추가했다.\n`).problems.join('\n'), /adds no section of its own \("갱신 범위"\)/);
  const both = within(ranked, '실험', '실험 화면도 바꿨다.');
  assert.match(p.submit('d2', both).problems.join('\n'), /"화면: 실험" changed, but no listed change/);
  const path = join(p.root, '.io/runtime/executions/d2/design-changes.json');
  const declared = await p.list('d2');
  await writeFile(path, JSON.stringify({ ...declared, other_screens: [{ screen: '실험', reason: '피드백이 요청했다.' }] }));
  assert.equal(p.submit('d2', both), null);
  await writeFile(path, JSON.stringify(declared));
  assert.equal(p.submit('d2', ranked), null);
});

test('every new screen section needs its own layout, emphasis and state decisions with a reason, and a changed one at least one', async (t) => {
  const p = await project(t);
  await p.docs();
  p.start('d1', null); p.submit('d1', OLD_BRIEF); await p.design('d1', OLD_BRIEF);
  const first = completed('d1', '2026-01-01T00:00:00Z');
  prepareDesignUpdate({ root: p.root, planSetId: 'p', executionId: 'f1', entry: first, fresh: true });
  const use = (id) => join(p.root, `.io/runtime/executions/${id}/impeccable-use.json`);
  const slots = JSON.parse(await readFile(use('f1'), 'utf8')).decisions;
  assert.deepEqual(slots.map((item) => `${item.screen} ${item.aspect}`), ['결과 layout', '결과 emphasis', '결과 states', '실험 layout', '실험 emphasis', '실험 states']);
  await p.fill('f1', (entry) => ({ brief_quote: entry.screens[0] === '결과' ? '결과 화면은 실행 상태를 보여 준다.' : '실험 화면은 통과 비율을 비교한다.' }));
  useImpeccable(p.root, 'f1', '관리자가 평가를 본다.', { content: OLD_BRIEF });
  const good = JSON.parse(await readFile(use('f1'), 'utf8')).decisions;
  const problems = async (change) => { const decisions = structuredClone(good); change(decisions); await writeFile(use('f1'), JSON.stringify({ decisions })); return p.bare('f1', OLD_BRIEF)?.problems.join('\n') ?? null; };
  const [layout, states, other] = [2, 4, 5];
  assert.match(await problems((d) => { d[states].rule_quote = d[states].brief_quote = d[states].reason = ''; }), /^"화면: 결과": no decision for states$/);
  assert.match(await problems((d) => { d[layout].reason = ' '; }), /"화면: 결과" layout: reason is empty/);
  assert.match(await problems((d) => { d[layout].brief_quote = '기준 옆에 변경을 둔다.'; }), /not in the section of that screen/);
  assert.match(await problems((d) => { d[layout].brief_quote = '결과 화면은 실행 상태를 보여 준다.'; }), /only states what ui\.md requires/);
  assert.match(await problems((d) => { d[states].brief_quote = d[layout].brief_quote; }), /each needs its own decision/);
  assert.match(await problems((d) => { d[other].reason = d[layout].reason; }), /same reason is given for "화면: 결과"/);
  assert.equal(await problems(() => {}), null);

  await p.docs({ req: REQ.replace('결과를 본다.', '결과를 본다. 순위를 본다.') });
  p.start('d2', first);
  const ranked = within(OLD_BRIEF, '결과', '순위 열을 상태 옆에 둔다.');
  await p.fill('d2', () => ({ brief_quote: '순위 열을 상태 옆에 둔다.' }));
  useImpeccable(p.root, 'd2', '관리자가 평가를 본다.');
  assert.deepEqual(p.bare('d2', ranked).problems, ['"화면: 결과": no decision for at least one']);
  useImpeccable(p.root, 'd2', '관리자가 평가를 본다.', { content: '### 화면: 결과\n배치: 실패 행을 위에 둔다.\n' });
  assert.equal(p.bare('d2', ranked), null);
});

test('a brief written before the per-screen layout can still be updated in its own shape', async (t) => {
  const p = await project(t);
  await p.docs();
  const legacy = '# 브리프\n\n결과 화면은 실행 상태를 보여 준다.\n';
  p.start('d1', null); p.submit('d1', OLD_BRIEF); await p.design('d1', legacy);
  await p.docs({ req: REQ.replace('결과를 본다.', '결과를 본다. 순위를 본다.') });
  const note = p.start('d2', completed('d1', '2026-01-01T00:00:00Z'));
  assert.match(note, /never add a section about the update/);
  assert.doesNotMatch(note, /one section per screen/);
  await p.fill('d2', () => ({ brief_quote: '결과 화면은 순위도 보여 준다' }));
  assert.equal(p.submit('d2', `${legacy}결과 화면은 순위도 보여 준다.\n`), null);
});

test('a brief written from scratch ignores the earlier one but must cover every statement of ui.md, also after a cancelled attempt', async (t) => {
  const p = await project(t);
  await p.docs();
  const legacy = '# 브리프\n\n낡은 설명.\n';
  p.start('d1', null); p.submit('d1', OLD_BRIEF); await p.design('d1', legacy);
  const first = completed('d1', '2026-01-01T00:00:00Z');
  const fresh = (id, entry, on = true) => prepareDesignUpdate({ root: p.root, planSetId: 'p', executionId: id, entry, fresh: on });
  assert.match(fresh('d2', first), /from scratch[\s\S]*lists the 2 statement/);
  // The user's wish survives a cancelled attempt.
  assert.match(fresh('d3', { status: 'cancelled', execution_id: 'd2', attempts: [first] }, false), /from scratch/);
  const problems = p.submit('d3', legacy).problems.join('\n');
  assert.match(problems, /ui\.md: 결과: neither/);
  assert.match(problems, /0 sections titled "화면: 결과"/);
  await p.fill('d3', (entry) => ({ brief_quote: entry.screens[0] === '결과' ? '실행 상태를 보여 준다' : '통과 비율을 비교한다' }));
  assert.equal(p.submit('d3', OLD_BRIEF), null);
  await p.design('d3', OLD_BRIEF, 'x');
  // The new brief is the next baseline, and later updates are ordinary ones.
  assert.match(fresh('d4', completed('d3', '2026-01-03T00:00:00Z', [first]), false), /No source of the design changed since d3/);
});
