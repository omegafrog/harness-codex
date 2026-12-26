import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deprecatedMultiAgentFeature } from '../.codex/harness/providers/codex.mjs';
import { updateProject } from '../.harness/src/installer/update.mjs';
import { protectLocalInstallArtifacts } from '../.harness/src/installer/local-exclude.mjs';
import { runDoctor } from '../.harness/src/doctor/doctor.mjs';
import { SETUP } from './support/consumer-workflow.mjs';

const sourceRoot = fileURLToPath(new URL('../', import.meta.url));

// Codex 0.171 prints "`[features].multi_agent` is deprecated" on every invocation while that key exists in any config layer.
// The shapes below are the layouts a real ~/.codex/config.toml uses.
test('only the deprecated [features].multi_agent key is recognized, not its successors or comments', () => {
  assert.equal(deprecatedMultiAgentFeature('model = "gpt-6"\n\n[features]\nmulti_agent = true\nhooks = true\n'), true);
  assert.equal(deprecatedMultiAgentFeature('[features]\nhooks = true\n  multi_agent=false # off\n'), true);
  assert.equal(deprecatedMultiAgentFeature('features.multi_agent = true\n[projects."/x"]\ntrust_level = "trusted"\n'), true);
  assert.equal(deprecatedMultiAgentFeature('[features]\nhooks = true\n\n[projects."/x"]\nmulti_agent = true\n'), false, 'another table is not [features]');
  assert.equal(deprecatedMultiAgentFeature('[features]\nmulti_agent_v2 = true\n# multi_agent = true\n'), false);
  assert.equal(deprecatedMultiAgentFeature('[features.multi_agent_v2]\nmax_concurrent_threads_per_session = 4\n[agents]\nenabled = true\n'), false);
  assert.equal(deprecatedMultiAgentFeature(''), false);
});
