import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { roleEnvironment, runRole } from '../.harness/src/providers/codex-role-runner.mjs';
import { loadRoleRunner } from '../.harness/src/providers/role-runner.mjs';
import { AGGREGATE_GUIDE } from '../.harness/src/workflow/aggregate-design.mjs';
import { MODEL_METHOD } from '../.harness/src/workflow/design-parts.mjs';
import { roleMessages, runRoles } from '../.harness/src/stakeholders/run-roles.mjs';
import { writeExecutionInput } from '../.harness/src/workflow/execution-input.mjs';

const run = promisify(execFile);
const script = new URL('../.harness/scripts/harness-stakeholder-discussion.mjs', import.meta.url).pathname;
const INTENT = [['INT-01', 'goal'], ['INT-02', 'must'], ['INT-03', 'wont'], ['INT-04', 'priority'], ['INT-05', 'budget']].map(([id, kind]) => ({ id, kind, text: `${id} 내용`, measure: '확인 방법', source: '요청' }));
const IDEAS = [{ name: '환불 요청', quote: '환불', source: '요청', excerpt: '환불', offered: false, settled: [] }];

// Stands for `codex exec`: answers as the role of its prompt and logs when it ran. FAKE names what goes wrong.
const FAKE = `#!/usr/bin/env node
import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
let prompt = ''; for await (const chunk of process.stdin) prompt += chunk;
const input = JSON.parse(prompt.match(/<input>\\n([\\s\\S]*?)\\n<\\/input>/)[1]);
const id = input.persona_id ?? 'check', round = input.round ?? 0, log = process.env.FAKE_LOG;
appendFileSync(log, JSON.stringify({ id, round, at: 'start', t: Date.now(), args: process.argv.slice(2), sent_back: prompt.includes('<sent_back>'), document: /<document path="[^"]*">\\n# 용어/.test(prompt) }) + '\\n');
await new Promise((done) => setTimeout(done, 400));
if (process.env.FAKE === 'down') { console.error('not logged in'); process.exit(1); }
let reply = round === 1 ? { persona_id: id, opinions: input.ideas.map(({ id: idea }) => ({ idea, stance: 'support', opinion: '환불이 쉬워진다.' })), proposals: id === 'LENS-DOMAIN' ? [{ statement: '환불은 7일 안에만 받는다.', intent_id: 'INT-01', ideas: ['IDEA-01'], changes: [], reason: '기한이 있어야 한다.', options: [], cost: '늦은 요청은 거절된다.', risk: '기한 없는 요청이 쌓인다.', standard: null }] : [] }
  : round ? { persona_id: id, round, summary: '동의한다.', positions: input.issues.map(({ issue_id }) => ({ issue_id, stance: 'agree', option_id: round === 2 && id === 'LENS-TECH' ? 'O2' : 'O1', reason: '역할에 맞다.', amended_statement: null, harm: null, release: null, mandatory: null, gain: '얻는 것', concession: '내주는 것' })) }
  : { checks: input.intent.map((item) => ({ intent_id: item.id, result: 'reflected', by: [], what: null })) };
let text = JSON.stringify(reply);
if (process.env.FAKE === 'prose' && id === 'LENS-TECH' && !existsSync(log + '.sent')) { writeFileSync(log + '.sent', ''); text = '생각해 보겠습니다.'; }
appendFileSync(log, JSON.stringify({ id, round, at: 'end', t: Date.now() }) + '\\n');
for (const event of [{ type: 'thread.started', thread_id: 't-' + id + round }, { type: 'item.completed', item: { type: 'agent_message', text } }, { type: 'turn.completed', usage: { input_tokens: 10, cached_input_tokens: 4, output_tokens: 2 } }]) console.log(JSON.stringify(event));
`;

async function workspace(t, provider = 'codex') {
  const root = await mkdtemp(join(tmpdir(), 'run-roles-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bin = join(root, 'bin'), log = join(root, 'fake.log'), ledger = join(root, '.io/runtime/stakeholders/p/discussion.json'), executions = join(root, '.io/runtime/executions/e');
  await mkdir(bin); await mkdir(executions, { recursive: true });
  await writeFile(join(bin, 'package.json'), '{"type":"module"}');
  await writeFile(join(bin, 'codex'), FAKE); await chmod(join(bin, 'codex'), 0o755);
  await run('git', ['init', '-q', root]);
  await writeFile(join(root, 'CONTEXT.md'), '# 용어\n');
  await run('git', ['-C', root, 'add', 'CONTEXT.md']);
  await run('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'base']);
  await writeExecutionInput(root, { schema_version: 1, execution_id: 'e', skill: 'discover', scope: '환불', input_refs: [], context: { workspace: { persona_binding: { skill: 'stakeholder-persona', provider, model: 'm', reasoning_effort: 'high' } } } }, 'p');
  await writeFile(join(executions, 'answers.json'), JSON.stringify([{ question_id: 'e:1', answer: '맞음 (confirm)' }]));
  const file = async (name, value) => { await writeFile(join(root, name), JSON.stringify(value)); return join(root, name); };
  const cli = async (fake, command, ...args) => JSON.parse((await run(process.execPath, [script, command, '--ledger', ledger, '--execution-id', 'e', ...args], { cwd: root, env: { ...process.env, PATH: `${bin}${delimiter}${process.env.PATH}`, FAKE_LOG: log, FAKE: fake ?? '' } })).stdout);
  await cli(null, 'start', '--root', root, '--input', await file('start.json', { request: '환불', specs: [], ideas: IDEAS, topics_left_out: [], intent: { items: INTENT } }));
  await writeFile(ledger, JSON.stringify({ ...JSON.parse(await readFile(ledger, 'utf8')), interview: { moments: [], items: [], answers: [], asked: [], confirmed_by: 'd:1' } })); // the user was interviewed before
  const confirm = async (fake) => cli(fake, 'confirm', '--input', await file('confirm.json', { source: 'e:1' }));
  const ran = async () => (await readFile(log, 'utf8').catch(() => '')).split('\n').filter(Boolean).map((line) => JSON.parse(line));
  return { root, cli, file, confirm, ran, executions, ledger: async () => JSON.parse(await readFile(ledger, 'utf8')) };
}
const option = (n) => ({ option_id: `O${n}`, label: `안 ${n}`, statement: `환불 규칙 ${n}을 쓴다.`, gain: `이점 ${n}`, cost: `비용 ${n}`, risk: `위험 ${n}`, example: `7일째 요청에 규칙 ${n}을 쓴다.`, takes: [] });
const ISSUES = { issues: [{ issue_id: 'ISS-01', name: '환불 기한', question: '환불 기한을 어떻게 둘까요?', intent_ids: ['INT-01'], ideas: ['IDEA-01'], concerns: [], proposals: ['LENS-DOMAIN-1'], options: [option(1), option(2)] }], not_discussed: [], concerns_settled: [] };

test('confirm, issues and decide run the roles of every round at once and the intent check', async (t) => {
  const w = await workspace(t);
  const first = await w.confirm();
  assert.deepEqual([first.confirmed, first.missing.filter((item) => /라운드/.test(item)), Object.keys(first.results).length], [true, [], 4], JSON.stringify(first));
  let log = await w.ran();
  assert.ok(Math.max(...log.filter((x) => x.at === 'start').map((x) => x.t)) < Math.min(...log.filter((x) => x.at === 'end').map((x) => x.t)), 'the four roles run at the same time');
  assert.ok(log.filter((x) => x.at === 'start').every((x) => x.document && x.args.includes('read-only') && x.args.includes('hooks')), 'documents are in the prompt; the role reads only and runs no workflow hook');
  const plan = await w.cli(null, 'issues', '--input', await w.file('issues.json', ISSUES));
  assert.deepEqual([plan.missing, plan.individual.length + plan.bundle.length], [[], 1], JSON.stringify(plan));
  log = (await w.ran()).filter((x) => x.at === 'start');
  assert.deepEqual([1, 2, 3].map((round) => log.filter((x) => x.round === round).length), [4, 4, 4], 'the split choice went on to round 3 without another call');
  await writeFile(join(w.executions, 'answers.json'), JSON.stringify([{ question_id: 'e:2', answer: 'O1' }]));
  const decided = await w.cli(null, 'decide', '--input', await w.file('decide.json', { decisions: [{ issue_id: 'ISS-01', option_id: 'O1', source: 'e:2' }] }));
  assert.deepEqual([decided.undecided, decided.intent_check], [[], { status: 'recorded', open: [] }]);
  assert.equal((await w.ledger()).checks.length, INTENT.length);
  const record = (await readFile(join(w.executions, 'subagents.jsonl'), 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
  assert.ok(record.filter((line) => line.event === 'SubagentStop').every((line) => line.usage.total_input === 10));
  // A decision recorded while the interview waits for its confirmation leaves the question to the user in place, and checks nothing yet.
  const questions = join(w.executions, 'issue-questions.json'), path = join(w.root, '.io/runtime/stakeholders/p/discussion.json');
  await writeFile(path, JSON.stringify({ ...await w.ledger(), interview: { moments: [], items: [], answers: [], asked: [], rounds: 1, summary: 'e:3' } }));
  await writeFile(questions, '[{"question_id":"e:3"}]');
  const again = await w.cli(null, 'decide', '--input', await w.file('decide.json', { decisions: [{ issue_id: 'ISS-01', option_id: 'O2', source: 'e:2' }] }));
  assert.deepEqual(again, { undecided: [] });
  assert.equal(await readFile(questions, 'utf8'), '[{"question_id":"e:3"}]');
});

test('a message that is no answer is sent back once, and only that role runs again', async (t) => {
  const w = await workspace(t);
  const first = await w.confirm('prose');
  assert.deepEqual(first.missing.filter((item) => /라운드/.test(item)), [], JSON.stringify(first));
  const log = (await w.ran()).filter((x) => x.at === 'start');
  assert.deepEqual([log.length, log.at(-1).id, log.at(-1).sent_back], [5, 'LENS-TECH', true]);
  assert.equal(Object.keys(first.results).length, 4, 'the answers of the others are shown too');
  assert.ok(first.results['LENS-DOMAIN'].proposals[0].statement);
  const plan = await w.cli(null, 'plan');
  assert.deepEqual([plan.results, plan.concerns], [first.results, first.concerns], 'a worker that takes over sees the same');
});

test('without a runner, or when it fails, the worker gets the input files to start the roles itself', async (t) => {
  const other = await workspace(t, 'claude-code');
  const handed = await other.confirm();
  assert.equal(Object.keys(handed.inputs).length, 4);
  assert.match(handed.next, /stakeholder_persona/);
  assert.deepEqual(await other.ran(), []);
  const down = await workspace(t);
  const failed = await down.confirm('down');
  assert.deepEqual([Object.keys(failed.inputs).length, failed.not_answered[0].error], [4, 'not logged in']);
  const again = await down.cli(null, 'run', '--round', '1');
  assert.deepEqual(again.missing.filter((item) => /라운드/.test(item)), [], 'run goes on where it stopped');
});

test('a role process does not inherit the conversation of the worker', async () => {
  assert.deepEqual(roleEnvironment({ PATH: 'x', HOME: 'h', CODEX_HOME: 'c', CODEX_THREAD_ID: '1', HARNESS_SESSION_DIR: '2', CLAUDECODE: '3' }), { PATH: 'x', HOME: 'h', CODEX_HOME: 'c' });
  assert.equal(await loadRoleRunner('claude-code'), null);
});

test('many jobs run a few at a time and come back in their order', async () => {
  const { runRoles } = await import('../.harness/src/stakeholders/run-roles.mjs'), directory = await mkdtemp(join(tmpdir(), 'roles-'));
  let now = 0, most = 0;
  const load = async () => ({ runRole: async ({ prompt }) => { most = Math.max(most, now += 1); await new Promise((done) => setTimeout(done, 5)); now -= 1; return { text: prompt.match(/"job":"(j\d+)"/)[1] }; } });
  const jobs = await Promise.all(Array.from({ length: 20 }, async (_, index) => { const input = join(directory, `j${index}.json`); await writeFile(input, JSON.stringify({ job: `j${index}` })); return { name: `j${index}`, input }; }));
  const done = await runRoles({ jobs, binding: { provider: 'x', model: 'm' }, directory, load });
  assert.deepEqual([done.map((job) => job.text), most], [jobs.map((job) => job.name), 8]);
});

test('what other calls get too goes out as a message of its own, and in the prompt when it is too long for that', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'role-messages-')), file = join(root, 'job.json'), bin = join(root, 'bin'), log = join(root, 'seen.json');
  t.after(() => rm(root, { recursive: true, force: true }));
  const input = { guide: '.harness/internal-skills/event-storming/references/roles.md', task: 'read', sections: ['read', 'words'], picture: '그림', job: 'read-LENS-TECH-BIZ-01', role: '카드' };
  await writeFile(file, JSON.stringify(input));
  const first = await roleMessages(file), again = await roleMessages(file, { problems: ['빠짐'], text: '{}' });
  assert.match(first.shared, /<guide>[\s\S]*"picture":"그림"/);
  assert.doesNotMatch(first.shared, /LENS-TECH|카드/);
  assert.match(first.prompt, /"job":"read-LENS-TECH-BIZ-01","role":"카드"/);
  assert.equal(again.shared, first.shared);
  assert.match(again.prompt, /<sent_back>[\s\S]*- 빠짐/);
  // Every guide a command gives to a role reaches it, with the sections asked for; another one is no silent general guide.
  for (const [guide, section] of [[AGGREGATE_GUIDE, 'make'], [AGGREGATE_GUIDE, 'review'], [MODEL_METHOD, 'models']]) {
    await writeFile(file, JSON.stringify({ guide, sections: [section], classes: '모델', job: 'x' }));
    assert.match((await roleMessages(file)).shared, new RegExp(`<guide>[\\s\\S]*## \`${section}\``), guide);
  }
  await writeFile(file, JSON.stringify({ guide: 'unknown.md', sections: [], job: 'x' }));
  await assert.rejects(roleMessages(file), /unknown\.md is not registered/);
  await mkdir(bin);
  await writeFile(join(bin, 'package.json'), '{"type":"module"}');
  await writeFile(join(bin, 'codex'), `#!${process.execPath}\nimport { writeFileSync } from 'node:fs';\nlet text = ''; for await (const chunk of process.stdin) text += chunk;\nwriteFileSync(${JSON.stringify(log)}, JSON.stringify({ text, apart: process.argv.filter((arg) => arg.startsWith('developer_instructions=')) }));\nfor (const event of [{ type: 'thread.started', thread_id: 't' }, { type: 'item.completed', item: { type: 'agent_message', text: 'ok' } }]) console.log(JSON.stringify(event));\n`);
  await chmod(join(bin, 'codex'), 0o755);
  const sent = async (shared) => { assert.equal((await runRole({ shared, prompt: '내 것', model: 'm', effort: 'low', cwd: root, timeoutMs: 20000, env: { ...process.env, PATH: `${bin}${delimiter}${process.env.PATH}` } })).text, 'ok'); return JSON.parse(await readFile(log, 'utf8')); };
  assert.deepEqual(await sent('같이 "읽는" 것'), { text: '내 것', apart: [`developer_instructions=${JSON.stringify('같이 "읽는" 것')}`] });
  const long = await sent('가'.repeat(40_000));
  assert.deepEqual([long.apart.length, long.text.endsWith('가\n\n내 것')], [0, true]);
});

test('a role that corrects or looks again goes on in its conversation and is told only what is new', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'role-goes-on-')), calls = [], file = (name) => join(root, `${name}.json`);
  t.after(() => rm(root, { recursive: true, force: true }));
  let gone = false;
  const load = async () => ({ continues: true, runRole: async (call) => { calls.push(call); return gone && call.resume ? { agent_id: null, text: null, error: 'no such conversation' } : { agent_id: 't1', text: '{}', usage: { total_input: 1 }, session: { id: 't1', usage: {} }, error: null }; } });
  const go = async (job) => { calls.length = 0; await runRoles({ jobs: [{ input: file(job.name), ...job }], binding: { provider: 'codex', model: 'm' }, directory: root, load }); return calls.map((call) => ({ id: call.resume?.id, text: `${call.shared ?? ''}${call.prompt}` })); };
  const input = (name, more) => writeFile(file(name), JSON.stringify({ guide: AGGREGATE_GUIDE, sections: ['make'], classes: '큰 모델', ...more, job: name }));
  await input('made-BIZ-01', {}); await input('made-BIZ-01-2', { sections: ['make', 'change'], findings: ['새 지적'] }); await input('made-BIZ-012', {});
  assert.match((await go({ name: 'made-BIZ-01' }))[0].text, /큰 모델/);
  const [back] = await go({ name: 'made-BIZ-01', sent_back: { problems: ['빠짐'], text: '긴 답', part: true } });
  assert.equal(back.id, 't1');
  assert.match(back.text, /- 빠짐/);
  assert.doesNotMatch(back.text, /큰 모델|긴 답/);
  const [next] = await go({ name: 'made-BIZ-01-2', follows: 'made-BIZ-01' });
  assert.match(next.text, /## `change`[\s\S]*새 지적/);
  assert.doesNotMatch(next.text, /큰 모델|## `make`/);
  assert.equal((await go({ name: 'made-BIZ-012', follows: 'made-BIZ-0' }))[0].id, undefined, 'another work is no earlier one');
  gone = true;
  const both = await go({ name: 'made-BIZ-01-2', follows: 'made-BIZ-01' });
  assert.deepEqual([both.length, both[1].id, /큰 모델/.test(both[1].text)], [2, undefined, true], 'a lost conversation begins anew with everything');
});
