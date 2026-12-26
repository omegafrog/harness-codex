import { tempDir } from './support/temp-dir.mjs';
import { tmpdir } from 'node:os';
import './support/trusted-codex-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, writeFile, unlink } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { updateProject } from '../.harness/src/installer/update.mjs';
import { protectLocalInstallArtifacts } from '../.harness/src/installer/local-exclude.mjs';
import { runDoctor } from '../.harness/src/doctor/doctor.mjs';

test('existing implement-wrapper distributes sequential review and E2E approval through install and update', async () => {
  const sourceRoot = resolve('.');
  const root = await tempDir('harness-implement-consumer-');
  const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' });
  git('init', '-q');
  await protectLocalInstallArtifacts(root, sourceRoot);
  await updateProject({ sourceRoot, targetRoot: root, initialize: true });
  const read = (path) => readFile(resolve(root, path), 'utf8');
  const checkGuidance = async () => {
    for (const provider of ['.codex', '.claude']) {
      const entry = await read(`${provider}/skills/orchestrator/SKILL.md`);
      assert.doesNotMatch(entry, /\]\(references\//);
      const path = `${provider}/skills/orchestrator/references/implementation.md`;
      const guide = await read(path);
      // Follow the installed links, including transformed native skill paths.
      for (const match of guide.matchAll(/\]\(([^)]+\.md)\)/g)) {
        await readFile(resolve(root, dirname(path), match[1]));
      }
    }
    const wrapper = await read('.harness/internal-skills/implement-wrapper/GUIDE.md');
    const implementGuide = await read('.harness/internal-skills/implement/GUIDE.md');
    // Review must come from fresh reviewer stages, never the implementer itself.
    for (const match of wrapper.matchAll(/\]\(([^)]+\.md)\)/g)) {
      await readFile(resolve(root, '.harness/internal-skills/implement-wrapper', match[1]));
    }
    assert.match(await read('.harness/internal-skills/review-coordination/GUIDE.md'), /record-basis-result/);
    assert.match(await read('.harness/internal-skills/code-review/references/repair.md'), /basis_unverified/);
    const installedBasis = await import(`file://${resolve(root, '.harness/src/wrapper/basis-recheck.mjs')}?scope=${Date.now()}`);
    assert.equal(typeof installedBasis.prepareBasisRecheck, 'function');
    assert.equal(typeof installedBasis.recordBasisRecheck, 'function');
    for (const path of ['.codex/agents/e2e_test_runner.toml', '.claude/agents/e2e_test_runner.md']) {
      const runner = await read(path);
      assert.match(runner, /internal-skills\/e2e-test\/GUIDE\.md/);
      assert.doesNotMatch(runner, /skills\/e2e-test\/SKILL\.md/);
    }
    // The runner profile points at the GUIDE, which owns approval, no-auto-fix and rerun rules.
    const e2eGuide = await read('.harness/internal-skills/e2e-test/GUIDE.md');
    // Final E2E always runs in a fresh runner, and dispatch checks call real CLIs.
    assert.match(await read('.harness/internal-skills/implement-wrapper/GUIDE.md'), /harness-plan-review\.mjs check --root <workspace_root> --plan-set <plan-set-id> --phase dispatch --plan <plan-id>/);
    assert.match(await read('.harness/internal-skills/implement/GUIDE.md'), /harness-workspace-preflight\.mjs --workspace-root <workspace_root> --for-implementation --json/);
    const verificationPolicy = await read('.harness/internal-skills/e2e-test/references/verification-policy.md');
    // Scope control must reach installed runtimes and every provider's agent profile.
    const repair = await import(`file://${resolve(root, '.harness/src/wrapper/repair.mjs')}?scope=${Date.now()}`);
    const blocked = repair.planRepairRound({ reviews: [{ role: 'standards', state: 'failed', report: { findings: [{ id: 'SPEC-4', kind: 'implementation_defect', severity: 'major', summary: 'NFC', evidence: 'domain.ts:29' }] } }] });
    assert.equal(blocked.reason, 'unbacked_requirement');
    assert.equal(blocked.next_action, 'user-decision');
    // Profiles point at the GUIDE that owns the rule; the GUIDEs carry the result fields.
    for (const path of ['.codex/agents/implementation_agent.toml', '.claude/agents/implementation_agent.md']) assert.match(await read(path), /internal-skills\/implement\/GUIDE\.md/);
    assert.match(await read('.harness/internal-skills/implement/GUIDE.md'), /unplanned_additions/);
    for (const agent of ['standards_reviewer', 'spec_reviewer']) {
      for (const path of [`.codex/agents/${agent}.toml`, `.claude/agents/${agent}.md`]) assert.match(await read(path), /internal-skills\/code-review\/GUIDE\.md/);
    }
    assert.match(await read('.harness/internal-skills/code-review/GUIDE.md'), /unrequested_behavior/);
    assert.match(await read('.harness/internal-skills/code-review/references/repair.md'), /next_action: user-decision/);
    assert.ok(JSON.parse(await read('.harness/schemas/flows/common.schema.json')).properties.unplanned_additions);
    assert.match(await read('.claude/skills/orchestrator/references/implementation.md'), /user_questions\[\]\.question/);
    const specReview = await import(`file://${resolve(root, '.harness/src/workflow/spec-review.mjs')}?scope=${Date.now()}`);
    assert.deepEqual(specReview.intentIssues('INT-A\n- 목적: x\n- 충분한 수준: y\n- 출처: 사용자 답변\n- BR-1: 최대 10자다.').length, 1);
    await readFile(resolve(root, '.harness/src/workflow/stage-commit.mjs'));
    await readFile(resolve(root, '.harness/internal-skills/code-review/references/baseline.md'));
    assert.match(await read('.harness/internal-skills/implement/GUIDE.md'), /commit_request/);
    assert.deepEqual(specReview.decisionsWithoutDelegation('| PD-1 | x | 사용자가 위임 |'), ['PD-1']);
    assert.match(await read('.codex/skills/orchestrator/references/dispatch.md'), /harness\.mjs next/);
    const doctor = await runDoctor({ root, sourceRoot });
    assert.equal(doctor.diagnostics.some((item) => item.code === 'execution_asset_missing'), false);
  };
  await checkGuidance();
  const owned = {
    '.harness/agents/EXEC.md': 'project launch instructions',
    '.harness/agents/execution.json': '{"profiles":{}}',
    'docs/contracts/product.md': 'project contract',
    'app.js': 'project application change',
  };
  for (const [path, content] of Object.entries(owned)) {
    await mkdir(dirname(resolve(root, path)), { recursive: true });
    await writeFile(resolve(root, path), content);
  }
  // Model a prior managed release, so update must replace its guidance without force.
  const stalePaths = [
    '.harness/internal-skills/implement-wrapper/GUIDE.md',
    '.codex/skills/orchestrator/references/implementation.md',
    '.claude/skills/orchestrator/references/implementation.md',
    '.codex/agents/e2e_test_runner.toml',
    '.harness/internal-skills/review-coordination/GUIDE.md',
  ];
  const lock = JSON.parse(await read('.harness/harness-lock.json'));
  for (const path of stalePaths) {
    const content = 'previous managed release';
    await writeFile(resolve(root, path), content);
    lock.files[path].installed_sha256 = createHash('sha256').update(content).digest('hex');
    lock.files[path].upstream_sha256 = lock.files[path].installed_sha256;
  }
  await writeFile(resolve(root, '.harness/harness-lock.json'), JSON.stringify(lock));
  const updated = await updateProject({ sourceRoot, targetRoot: root });
  for (const path of stalePaths) {
    assert.ok(updated.updated.includes(path));
    if (path.includes('/skills/') || path.includes('/internal-skills/')) {
      assert.equal(await readFile(resolve(updated.backup_directory, path), 'utf8'), 'previous managed release');
    }
  }
  await checkGuidance();
  const status = git('status', '--short', '--untracked-files=all');
  for (const [path, content] of Object.entries(owned)) {
    // execution.json is project-owned but Git-ignored by the managed .gitignore block (EXEC.md install section); the rest stays visible.
    if (path === '.harness/agents/execution.json') git('check-ignore', '-q', path);
    else assert.ok(status.includes(path), path);
    assert.equal(await read(path), content);
  }
  for (const path of stalePaths) {
    assert.ok(!status.includes(path));
    assert.ok(git('check-ignore', '-v', path).includes(path));
  }
  const missing = '.harness/internal-skills/e2e-test/references/verification-policy.md';
  await unlink(resolve(root, missing));
  const doctor = await runDoctor({ root, sourceRoot });
  assert.ok(doctor.diagnostics.some((item) => item.code === 'execution_asset_missing' && item.path === resolve(root, missing)));
});
