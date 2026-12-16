import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { coversPublicPrerequisiteEdges, publicPrerequisiteEdges, verifyPublicPrerequisites } from '../.harness/src/workflow/ticket-test-check.mjs';
import { validate } from '../.harness/src/workflow/tickets-json.mjs';

const proof = { producer: 'producer', symbol: 'SearchPort.searchForEvaluation', test: { runner: 'node-test', file: 'test/edge.test.mjs', name: 'public caller uses the real adapter' } };
function plan(edge = proof) {
  return { schema_version: 1, plan_set_id: 'ps', tickets: [
    { id: 'producer', title: 'producer', biz_ids: ['BIZ-01'], depends_on: [], done_when: ['responds'] },
    { id: 'consumer', title: 'consumer', biz_ids: ['BIZ-02'], depends_on: ['producer'], done_when: ['uses port'], public_prerequisites: [edge] },
  ] };
}
function repo(t, ledger = plan(), files = {}) {
  const root = mkdtempSync(join(tmpdir(), 'public-edge-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-C', root, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { encoding: 'utf8' });
  const write = (path, contents, mode) => { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), contents, { mode }); };
  git('init', '-q');
  write('docs/plans/ps/tickets.json', JSON.stringify(ledger));
  for (const [file, contents] of Object.entries(files)) write(file, contents, file.endsWith('gradlew') ? 0o700 : undefined);
  git('add', '-A'); git('commit', '-qm', 'approved plan');
  const run = (producerIds = ['producer'], commitPaths = [proof.test.file]) => verifyPublicPrerequisites({ root, planSetId: 'ps', producerIds, commitPaths });
  return { root, git, write, run };
}

test('public proof is optional and names a real direct dependency with an allowlisted runner', () => {
  assert.deepEqual(validate(plan()), []);
  const legacy = plan();
  delete legacy.tickets[1].public_prerequisites;
  assert.deepEqual(validate(legacy), []);
  assert.match(validate(plan({ ...proof, producer: 'not-a-dependency' }))[0].why, /direct producer/);
  assert.match(validate(plan({ ...proof, test: { ...proof.test, runner: 'sh' } }))[0].why, /malformed/);
  assert.match(validate(plan({ ...proof, test: { ...proof.test, file: '../outside.mjs' } }))[0].why, /malformed/);
});

test('comment, unrelated pass and skipped test are not producer proof; executed public call passes', (t) => {
  const { run, write } = repo(t, plan(), { 'src/producer.mjs': 'export const SearchPort = { searchForEvaluation: (q) => [q] };\n' });
  const prefix = "import test from 'node:test';\nimport assert from 'node:assert/strict';\n";
  for (const body of [
    "// public caller uses the real adapter\n",
    "test('unrelated', () => {});\n",
    "test.skip('public caller uses the real adapter', () => {});\n",
    "test('public caller uses the real adapter', () => { throw new Error('fails'); });\n",
  ]) {
    write(proof.test.file, prefix + body);
    assert.equal(run().errors[0].code, 'PUBLIC_PREREQUISITE_TEST_FAILED');
  }
  assert.deepEqual(run(['consumer']), { errors: [], evidence: [] });
  write(proof.test.file, prefix + "import { SearchPort } from '../src/producer.mjs';\ntest('public caller uses the real adapter', () => { assert.deepEqual(SearchPort.searchForEvaluation('q'), ['q']); });\n");
  const result = run();
  assert.deepEqual(result.errors, []);
  assert.ok(coversPublicPrerequisiteEdges(result.evidence, publicPrerequisiteEdges(plan())));
  assert.equal(coversPublicPrerequisiteEdges(result.evidence, [{ ...result.evidence[0], symbol: 'SearchPort.changed' }]), false);
  write('src/producer.mjs', 'export const SearchPort = {};\n');
  assert.equal(run().errors[0].code, 'PUBLIC_PREREQUISITE_CANDIDATE_UNVERIFIABLE');
  assert.equal(run(['producer'], [proof.test.file, 'src/producer.mjs']).errors[0].code, 'PUBLIC_PREREQUISITE_TEST_FAILED');
});

test('nested Gradle wrapper gets only the module test, offline; skipped or stale JUnit output is not proof', { skip: process.platform === 'win32' }, (t) => {
  const file = 'src/search/src/test/java/pkg/SearchTest.java';
  const name = 'pkg.SearchTest.search';
  const edge = { ...proof, test: { runner: 'gradle-test', file, name } };
  const report = 'search/build/test-results/test/TEST-pkg.SearchTest.xml';
  const wrapper = '#!/bin/sh\nset -eu\n[ "$*" = "--offline --no-daemon --console=plain :search:test --rerun --tests pkg.SearchTest.search" ]\nmkdir -p search/build/test-results/test\ncase "$(cat search/src/test/java/pkg/SearchTest.java)" in\n  fresh) printf \'<testsuite><testcase classname="pkg.SearchTest" name="search()"/></testsuite>\' > ' + report + ' ;;\n  skipped) printf \'<testsuite><testcase classname="pkg.SearchTest" name="search()"><skipped/></testcase></testsuite>\' > ' + report + ' ;;\nesac\n';
  const { run, write } = repo(t, plan(edge), { 'src/gradlew': wrapper, '.gitignore': '/src/search/build/\n' });
  write(file, 'fresh');
  assert.equal(run(['producer'], [file]).evidence.length, 1);
  write(file, 'stale');
  assert.equal(run(['producer'], [file]).errors[0].code, 'PUBLIC_PREREQUISITE_TEST_FAILED');
  write(file, 'skipped');
  assert.equal(run(['producer'], [file]).errors[0].code, 'PUBLIC_PREREQUISITE_TEST_FAILED');
});
