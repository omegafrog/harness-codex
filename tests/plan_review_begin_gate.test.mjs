import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { snapshotPlanSet, updatePlanReview } from '../.harness/src/workflow/plan-review.mjs';
import { inspectReviewHistory } from '../.harness/src/workflow/review-attempts.mjs';
import { recordPlanTicketReview, startPlanTicketReview, ticketInputs, ticketReviewStatus } from '../.harness/src/workflow/plan-ticket-review.mjs';

const ticketBody = (id) => `# ${id}\n\n## 의존한 결정\n\n- \`node\` 사용\n\n## 의존성\n\n선행 ticket: 없음.\n\n## 완료 기준\n\n- \`done\`\n`;
const setup = async ({ tickets = null, design = '# tactical design\n' } = {}) => {
  const root = await mkdtemp(join(tmpdir(), 'plan-begin-gate-'));
  execFileSync('git', ['init', '-q', root]);
  for (const dir of ['docs/plans/set', 'docs/specs/set', '.codex', '.harness', '.io/runtime/to-ticket/drafts']) await mkdir(join(root, dir), { recursive: true });
  await writeFile(join(root, 'docs/specs/set/requirements.md'), '# requirements\n');
  await writeFile(join(root, 'docs/specs/set/tactical-design.md'), design);
  await writeFile(join(root, 'docs/plans/set/plans.md'), ['# Plans', '', '| 계획 ID | 제목 | 의존성 |', '|---|---|---|', '| [a](a.md) | 요약 | 없음 |', '', '설명 문장.'].join('\n'));
  await writeFile(join(root, 'docs/plans/set/a.md'), `---\nstatus: planned\n---\n${ticketBody('a')}`);
  if (tickets) await writeFile(join(root, 'docs/plans/set/tickets.json'), JSON.stringify(tickets));
  return root;
};
const withEnv = async (root, fn) => {
  const saved = { id: process.env.HARNESS_STAGE_EXECUTION_ID, root: process.env.HARNESS_WORKSPACE_ROOT };
  process.env.HARNESS_STAGE_EXECUTION_ID = 'exec1'; process.env.HARNESS_WORKSPACE_ROOT = root;
  try { return await fn(); } finally {
    for (const [key, value] of [['HARNESS_STAGE_EXECUTION_ID', saved.id], ['HARNESS_WORKSPACE_ROOT', saved.root]]) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  }
};
const record = async (root, verdict, agentId, findings = []) => {
  const snapshot = await snapshotPlanSet({ root, planSetId: 'set', executionId: 'exec1' });
  const start = { tickets: ['a'], ticket_inputs: { a: ticketInputs(snapshot, 'a') } };
  await recordPlanTicketReview({ root, planSetId: 'set', executionId: 'exec1', start, resultText: JSON.stringify({ verdict, findings }), agentId });
};
const major = [{ ticket: 'a', severity: 'major', description: 'wrong signature', evidence: 'design row 3' }];

test('begin is refused while a ticket review has open findings, uses no round and records no attempt', async () => {
  const root = await setup();
  try {
    await withEnv(root, async () => {
      await record(root, 'revise', 'r1', major);
      await assert.rejects(updatePlanReview({ root, planSetId: 'set', action: 'begin' }), (error) => /no review round was used/.test(error.message) && /wrong signature/.test(error.message) && /start 1 plan_ticket_reviewer for one second opinion/.test(error.message));
      assert.deepEqual((await inspectReviewHistory({ root, scope: 'plan-set' })).attempts ?? [], []);
      // a second opinion that passes lifts the block
      await record(root, 'pass', 'r2');
      assert.ok((await updatePlanReview({ root, planSetId: 'set', action: 'begin' })).attempt_id);
    });
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('a second opinion that revises keeps the block; three edited revisions let begin through', async () => {
  const root = await setup();
  try {
    await withEnv(root, async () => {
      await record(root, 'revise', 'r1', major);
      await record(root, 'revise', 'r2', major);
      await assert.rejects(updatePlanReview({ root, planSetId: 'set', action: 'begin' }), /every open ticket already has two opinions/);
      for (const n of [2, 3]) {
        await writeFile(join(root, 'docs/plans/set/a.md'), `---\nstatus: planned\n---\n${ticketBody('a')}\nedit ${n}\n`);
        await record(root, 'revise', `e${n}`, major);
        if (n === 2) await assert.rejects(updatePlanReview({ root, planSetId: 'set', action: 'begin' }), /wrong signature/);
      }
      assert.ok((await updatePlanReview({ root, planSetId: 'set', action: 'begin' })).attempt_id);
    });
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('begin refuses an oversize ticket that is not implemented, before any ticket reviewer', async () => {
  const design = '| AS id | method |\n|---|---|\n| AS-01 | A.a() |\n| AS-02 | A.b() |\n| AS-03 | A.c() |\n';
  const tickets = { schema_version: 1, plan_set_id: 'set', tickets: [{ id: 'a', title: 't', biz_ids: ['BIZ-01'], depends_on: [], done_when: ['done'], application_services: ['AS-01', 'AS-02', 'AS-03'] }] };
  const root = await setup({ design, tickets });
  try {
    await withEnv(root, async () => {
      await assert.rejects(updatePlanReview({ root, planSetId: 'set', action: 'begin' }), /TICKETS_TOO_LARGE/);
    });
  } finally { await rm(root, { recursive: true, force: true }); }
});

const stored = (root) => join(root, '.io/runtime/reviews/plan-set-tickets/a.json');
const start = (root, agentId) => startPlanTicketReview({ root, session: join(root, '.io'), executionId: 'exec1', planSetId: 'set', agentId, snapshotPlanSet });
const status = async (root) => ticketReviewStatus({ root, snapshot: await snapshotPlanSet({ root, planSetId: 'set', executionId: 'exec1' }) });

test('a reviewer of an edited ticket and a second reviewer both get the earlier findings', async () => {
  const root = await setup();
  try {
    await withEnv(root, async () => {
      assert.doesNotMatch((await start(root, 'r1')).context, /Earlier blocking findings/);
      await record(root, 'revise', 'r1', major);
      const second = await start(root, 'r2');
      assert.deepEqual(second.fields.tickets, ['a']);
      assert.match(second.context, /Earlier blocking findings on a[\s\S]*wrong signature/);
      await writeFile(join(root, 'docs/plans/set/a.md'), `---\nstatus: planned\n---\n${ticketBody('a')}\nedit\n`);
      assert.match((await start(root, 'r3')).context, /Earlier blocking findings on a[\s\S]*wrong signature/);
    });
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('a third reviewer of an unchanged ticket cannot overturn two revise opinions', async () => {
  const root = await setup();
  try {
    await withEnv(root, async () => {
      await record(root, 'revise', 'r1', major);
      await record(root, 'revise', 'r2', major);
      await record(root, 'pass', 'r3');
      assert.equal((await status(root)).reviewed[0].verdict, 'revise');
    });
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('an incomplete review in between keeps the streak and the findings, and an old stored result still blocks', async () => {
  const root = await setup();
  try {
    await withEnv(root, async () => {
      await record(root, 'revise', 'r1', major);
      // a result written before opinions and revise_streak existed
      const { opinions, revise_streak, streak_ticket_sha, ...old } = JSON.parse(await readFile(stored(root), 'utf8'));
      assert.deepEqual([opinions, revise_streak], [1, 1]);
      await writeFile(stored(root), JSON.stringify(old));
      await assert.rejects(updatePlanReview({ root, planSetId: 'set', action: 'begin' }), /wrong signature/);
      await writeFile(join(root, 'docs/plans/set/a.md'), `---\nstatus: planned\n---\n${ticketBody('a')}\nedit\n`);
      await record(root, 'incomplete', 'r2');
      assert.deepEqual((await status(root)).pending, ['a']);
      assert.match((await start(root, 'r3')).context, /wrong signature/);
      await record(root, 'revise', 'r3', major);
      assert.equal((await status(root)).reviewed[0].revise_streak, 2);
    });
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('begin of a reopened to-ticket execution records an out-of-scope change as a note and does not refuse', async () => {
  const root = await setup();
  try {
    const git = (...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: root });
    git('add', '.'); git('commit', '-qm', 'base');
    const { writeExecutionInput } = await import('../.harness/src/workflow/execution-input.mjs');
    const { stageExecutionPaths } = await import('../.harness/src/workflow/session-output.mjs');
    await writeExecutionInput(root, { execution_id: 'exec1', skill: 'to-ticket', context: { plan_set_id: 'set', reopen_scope: { ids: ['AS-03'] } } }, 'set');
    const dir = stageExecutionPaths(root, 'exec1', { create: true }).directory;
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'document-baseline.json'), JSON.stringify({ files: {} }));
    await writeFile(join(root, 'docs/plans/set/a.md'), `---\nstatus: planned\n---\n${ticketBody('a')}\nunrelated edit\n`);
    await withEnv(root, async () => {
      await updatePlanReview({ root, planSetId: 'set', action: 'begin' }).catch((e) => assert.doesNotMatch(e.message, /Reopen scope check failed/));
      const { readFormatNotes } = await import('../.harness/src/workflow/format-notes.mjs');
      const notes = readFormatNotes(root, 'exec1').filter((n) => n.gate === 'reopen_scope_check');
      assert.ok(notes.some((n) => n.code === 'REOPEN_SCOPE_EXCEEDED' && /docs\/plans\/set\/a\.md:/.test(n.why)));
    });
  } finally { await rm(root, { recursive: true, force: true }); }
});
