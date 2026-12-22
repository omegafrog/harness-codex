import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { providerTicketCode, providerTicketCodeNote } from '../.harness/src/workflow/provider-ticket-code.mjs';

test('a frontend ticket gets the source files its completed dependency committed', () => {
  const root = mkdtempSync(join(tmpdir(), 'ptc-'));
  const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: root, stdio: 'pipe' });
  git('init', '-q');
  for (const file of ['src/RagController.java', 'src/RagControllerTest.java', 'tests/rag.test.js', 'docs/x.md']) {
    mkdirSync(join(root, file, '..'), { recursive: true });
    writeFileSync(join(root, file), 'x');
  }
  git('add', '.');
  git('commit', '-qm', 'tactical-code: rag/rag-api');
  const readiness = [
    { plan_id: 'rag-api', status: 'completed', depends_on: [] },
    { plan_id: 'other', status: 'planned', depends_on: [] },
    { plan_id: 'rag-ui', status: 'planned', depends_on: ['rag-api', 'other'] },
  ];
  const code = providerTicketCode({ root, planSetId: 'rag', planId: 'rag-ui', readiness });
  assert.deepEqual(Object.keys(code), ['rag-api']);
  assert.ok(code['rag-api'].includes('src/RagController.java'));
  assert.ok(!code['rag-api'].some((path) => path.startsWith('docs/') || path.startsWith('tests/')));
  assert.match(providerTicketCodeNote(code), /provider_ticket_code/);
});
