import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { frontendSelfCheckErrors } from '../.harness/src/workflow/frontend-self-check.mjs';
import { writeOutputSchema } from '../.harness/src/workflow/output-schema.mjs';

const full = () => ({ widths: [390, 768, 1280, 1440], data_states: ['long_korean_name', 'long_id', 'empty_value', 'rows_200', 'empty_list', 'error_response', 'slow_response'], impeccable_detect_ran: true, fixed: [], not_run: [], screenshots: ['main-1440.png', 'main-390.png'], video: 'flow.webm' });
const done = (self_check) => ({ status: 'completed', result: self_check === undefined ? {} : { self_check } });

let evidence;
const check = (raw) => frontendSelfCheckErrors(raw, { directory: evidence });

test.before(async () => {
  evidence = await mkdtemp(join(tmpdir(), 'evidence-'));
  for (const name of ['main-1440.png', 'main-390.png', 'flow.webm']) await writeFile(join(evidence, name), 'x');
  await writeFile(join(evidence, 'empty.webm'), '');
});
test.after(() => rm(evidence, { recursive: true, force: true }));

test('frontend evidence gate', async () => {
  assert.deepEqual(check(done({ ...full(), screenshots: [join(evidence, 'main-1440.png'), 'main-390.png'] })), []);
  assert.equal(check(done({ ...full(), screenshots: [] })).length, 1);
  assert.equal(check(done({ ...full(), screenshots: ['main-1440.png'] })).length, 1);
  assert.equal(check(done({ ...full(), screenshots: ['nope-1440.png', 'nope-390.png'] })).length, 1);
  const { video, ...noVideo } = full();
  assert.equal(check(done(noVideo)).length, 1);
  assert.equal(check(done({ ...full(), video: 'empty.webm' })).length, 1);
  assert.equal(check(done({ ...full(), video: 'nope.webm' })).length, 1);
});

test('frontend self-check gate', () => {
  assert.deepEqual(check(done(full())), []);
  assert.equal(check(done()).length, 1);
  assert.equal(check(done({ ...full(), widths: [390, 768, 1280] })).length, 1);
  assert.equal(check(done({ ...full(), data_states: ['long_id'] })).length, 1);
  assert.equal(check(done({ ...full(), impeccable_detect_ran: false })).length, 1);
  assert.equal(check(done({ ...full(), not_run: [{ check: 'rows_200', reason: 'x' }] })).length, 1);
  assert.deepEqual(check({ status: 'blocked', code: 'ENVIRONMENT_UNAVAILABLE', result: {} }), []);
});

test('output schema requires self_check only for frontend-implement', async () => {
  const root = new URL('../', import.meta.url).pathname;
  const dir = await mkdtemp(join(tmpdir(), 'self-check-'));
  try {
    const load = async (skill) => { const path = join(dir, `${skill}.json`); await writeOutputSchema({ root, input: { execution_id: `${skill}-1`, skill }, prefix: '', path }); return JSON.parse(await readFile(path, 'utf8')).properties.result; };
    const fe = await load('frontend-implement');
    assert.ok(fe.required.includes('self_check') && fe.properties.self_check);
    const tc = await load('tactical-code');
    assert.ok(!tc.required.includes('self_check') && !tc.properties.self_check);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
