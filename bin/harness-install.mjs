#!/usr/bin/env node

import { lstat, realpath, readdir, readFile, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { updateProject, writeHarnessLock } from "../.harness/src/installer/index.mjs";
import { protectLocalInstallArtifacts } from "../.harness/src/installer/local-exclude.mjs";
import { migrateLegacyHarnessConfig } from "../.harness/src/installer/config-location.mjs";
import { PUBLIC_SKILLS } from "../.harness/src/installer/public-skills.mjs";
import { isHarnessSourceCheckout } from "../.harness/src/installer/source-checkout.mjs";
import { inspectProjectReadiness } from '../.harness/src/workflow/project-readiness.mjs';
import { harnessWorktrees, readInstalledLock } from '../.harness/src/installer/linked-worktrees.mjs';

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function usage() {
  return `Usage: harness-codex <install|update|lock> [options]\n\nOptions:\n  --project <path>  Installation target (default: current directory)\n  --agents-only     Install only .codex/agents profiles\n  --skills-only     Install only Codex skills\n  --provider <codex|claude-code|all>  Agent provider to install (install default: all; update keeps the installed providers unless given)\n  --force           Back up and overwrite selected managed files (install; update always does)\n  --no-backup       Update managed files without saving local copies (update only)\n  -h, --help        Show this help\n`;
}

function parseArgs(argv) {
  const args = [...argv];
  const command = args.shift();
  if (command === "--help" || command === "-h") {
    return { help: true };
  }
  if (!["install", "update", "lock"].includes(command)) {
    throw new Error("expected `install`, `update`, or `lock` command");
  }

  const options = {
    project: process.cwd(),
    installAgents: true,
    installSkills: true,
    force: false,
    noBackup: false,
    provider: null,
  };

  while (args.length > 0) {
    const arg = args.shift();
    if (arg === "--project") {
      const value = args.shift();
      if (!value) throw new Error("--project requires a path");
      options.project = value;
    } else if (arg === "--agents-only") {
      if (command !== "install") throw new Error("--agents-only is only supported by install");
      options.installSkills = false;
    } else if (arg === "--skills-only") {
      if (command !== "install") throw new Error("--skills-only is only supported by install");
      options.installAgents = false;
    } else if (arg === "--provider") {
      if (command === "lock") throw new Error("--provider is only supported by install/update");
      const value = args.shift();
      if (!["codex", "claude-code", "all"].includes(value)) throw new Error("--provider must be codex, claude-code or all");
      options.provider = value;
    } else if (arg === "--force") {
      if (command === "lock") throw new Error("--force is only supported by install/update");
      options.force = true;
    } else if (arg === "--no-backup") {
      if (command !== "update") throw new Error("--no-backup is only supported by update");
      options.noBackup = true;
    } else if (arg === "--help" || arg === "-h") {
      return { help: true };
    } else {
      throw new Error(`unknown option: ${arg}`);
    }
  }

  if (command === "install" && !options.installAgents && !options.installSkills) {
    throw new Error("--agents-only and --skills-only cannot be combined");
  }
  return { ...options, command };
}

async function assertDirectory(path) {
  const info = await stat(path).catch(() => null);
  if (!info?.isDirectory()) throw new Error(`project directory not found: ${path}`);
}

async function assertContainedParent(projectRoot, path) {
  const rootPath = await realpath(projectRoot);
  let candidate = dirname(path);
  while (true) {
    try {
      const actual = await realpath(candidate);
      if (!actual.startsWith(`${rootPath}${pathSeparator}`) && actual !== rootPath) throw new Error(`installer path escapes project: ${path}`);
      return;
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      const parent = dirname(candidate);
      if (parent === candidate) throw new Error(`installer parent does not exist: ${path}`);
      candidate = parent;
    }
  }
}

async function assertSafeDirectory(projectRoot, path, label) {
  await assertContainedParent(projectRoot, path);
  const information = await lstat(path).catch((error) => error.code === "ENOENT" ? null : Promise.reject(error));
  if (!information) return;
  if (information.isSymbolicLink() || !information.isDirectory()) throw new Error(`${label} must be a real directory: ${path}`);
  const rootPath = await realpath(projectRoot);
  const actualPath = await realpath(path);
  if (!actualPath.startsWith(`${rootPath}${pathSeparator}`) && actualPath !== rootPath) throw new Error(`${label} escapes project: ${path}`);
}

const pathSeparator = process.platform === "win32" ? "\\" : "/";

async function verify(projectRoot, options) {
  if (options.installSkills) {
    const providers = options.provider || "all";
    const skillRoots = [...(providers !== "claude-code" ? [".codex/skills"] : []), ...(providers !== "codex" ? [".claude/skills"] : [])];
    for (const name of PUBLIC_SKILLS) {
      for (const directory of skillRoots) await stat(join(projectRoot, directory, name, "SKILL.md"));
    }
    if (providers !== "codex") await stat(join(projectRoot, ".claude", "harness", "providers", "claude-code.mjs"));
    const internalSkills = new Set(await readdir(join(projectRoot, ".harness", "internal-skills")));
    const lock = JSON.parse(await readFile(join(projectRoot, ".harness", "harness-lock.json"), "utf8"));
    for (const directory of skillRoots) {
      const exposed = await readdir(join(projectRoot, directory));
      const unexpected = exposed.find((name) => internalSkills.has(name) && !PUBLIC_SKILLS.includes(name)
        && lock.files?.[`${directory}/${name}/SKILL.md`]
        && [`.harness/internal-skills/${name}/GUIDE.md`, `.codex/skills/${name}/SKILL.md`].includes(lock.files[`${directory}/${name}/SKILL.md`].source_path));
      if (unexpected) throw new Error(`Internal Harness skill is publicly exposed: ${directory}/${unexpected}`);
    }
    await stat(join(projectRoot, ".harness", "internal-skills", "product-spec", "GUIDE.md"));
    await stat(join(projectRoot, ".harness", "internal-skills", "code-review", "GUIDE.md"));
    await stat(join(projectRoot, ".harness", "internal-skills", "frontend-design", "GUIDE.md"));
    await stat(join(projectRoot, ".harness", "internal-skills", "frontend-figma", "GUIDE.md"));
    await stat(join(projectRoot, ".harness", "internal-skills", "frontend-implement", "GUIDE.md"));
    await stat(join(projectRoot, ".harness", "internal-skills", "frontend-visual-review", "GUIDE.md"));
    await stat(join(projectRoot, ".harness", "internal-skills", "harness-maintenance", "GUIDE.md"));
    await stat(join(projectRoot, ".harness", "internal-skills", "plan-review", "GUIDE.md"));
    await stat(join(projectRoot, ".harness", "internal-skills", "contract-review", "GUIDE.md"));
    await stat(join(projectRoot, ".harness", "internal-skills", "stakeholder-analysis", "GUIDE.md"));
    await stat(join(projectRoot, ".harness", "internal-skills", "stakeholder-persona", "GUIDE.md"));
    await stat(join(projectRoot, ".harness", "internal-skills", "requirements-gap-review", "GUIDE.md"));
    for (const name of ["subdomain-candidates", "event-storming", "subdomain-classification", "bounded-context", "ubiquitous-language", "requirements-fix"]) {
      await stat(join(projectRoot, ".harness", "internal-skills", name, "GUIDE.md"));
    }
    await stat(join(projectRoot, ".harness", "internal-skills", "requirements-fix", "references", "template.md"));
    for (const name of ["domain-model", "aggregate-design", "application-service", "context-boundary"]) {
      await stat(join(projectRoot, ".harness", "internal-skills", name, "GUIDE.md"));
    }
    for (const name of ["interface", "tactical-technology", "tactical-ui", "tactical-api", "tactical-data", "tactical-code"]) {
      await stat(join(projectRoot, ".harness", "internal-skills", name, "GUIDE.md"));
    }
    await stat(join(projectRoot, ".harness", "internal-skills", "domain-model", "references", "template.md"));
  }
  if (options.installAgents) {
    for (const name of [
      "code_researcher.toml",
      "spec_reviewer.toml",
      "standards_reviewer.toml",
      "execution_runner.toml",
      "e2e_test_runner.toml",
      "implementation_agent.toml",
      "to_ticket.toml",
      "frontend_designer.toml",
      "frontend_implementation_agent.toml",
      "frontend_visual_reviewer.toml",
      "plan_reviewer.toml",
      "plan_ticket_reviewer.toml",
      "contract_reviewer.toml",
      "stakeholder_persona.toml",
      "requirements_gap_reviewer.toml",
      "tactical_designer.toml",
      "tactical_implementation_agent.toml",
      "ticket_implementer.toml",
    ]) {
      await stat(join(projectRoot, ".codex", "agents", name));
    }
  }
}

async function verifyManagedRuntime(projectRoot) {
  for (const path of [
    ".github/pull_request_template.md",
    ".harness/scripts/harness-workspace-preflight.mjs",
    ".harness/workflows/code-review.yaml",
    ".harness/workflows/frontend-design.yaml",
    ".harness/workflows/tactical-to-code.yaml",
    ".harness/src/workflow/stage-gates.mjs",
    ".harness/src/workflow/startup-state.mjs",
    ".harness/src/workflow/execution-state.mjs",
    ".harness/src/workflow/stage-input.mjs",
    ".harness/src/workflow/ticket-batch.mjs",
    ".harness/src/workflow/state-lock.mjs",
    ".harness/scripts/harness-ticket-integrate.mjs",
    ".harness/src/workflow/stage-reopen.mjs",
    ".harness/src/workflow/spec-review.mjs",
    ".harness/src/workflow/review-attempts.mjs",
    ".harness/src/workflow/review-liveness.mjs",
    ".harness/src/workflow/browser-environment.mjs",
    ".harness/src/wrapper/repair.mjs",
    ".harness/src/wrapper/review-recurrence.mjs",
    ".harness/src/observability/hook-timing.mjs",
    ".harness/src/workflow/execution-audit.mjs",
    ".harness/scripts/harness-execution-audit.mjs",
    ".harness/src/knowledge/evidence.mjs",
    ".harness/scripts/harness-plan-review.mjs",
    ".harness/scripts/harness-contract-review.mjs",
    ".harness/scripts/harness-stakeholder.mjs",
    ".harness/scripts/harness-domain-model-check.mjs",
    ".harness/src/workflow/domain-model-gate.mjs",
    ".harness/scripts/harness-design-freeze-check.mjs",
    ".harness/src/workflow/design-freeze-gate.mjs",
    ".harness/src/workflow/stakeholder-analysis-gate.mjs",
    ".harness/src/workflow/requirements-document-gate.mjs",
    ".harness/src/stakeholders/cards.mjs",
    ".harness/scripts/harness-write-guard.mjs",
    ".harness/src/workflow/contract-review.mjs",
    ".harness/scripts/harness-code-review.mjs",
    ".harness/scripts/harness-review-status.mjs",
    ".harness/src/workflow/plan-review.mjs",
    ".harness/src/workflow/plan-set-structure.mjs",
    ".harness/src/workflow/design-refs.mjs",
    ".harness/src/workflow/format-notes.mjs",
    ".harness/src/workflow/frontend-self-check.mjs",
    ".harness/schemas/input.schema.json",
    ".harness/schemas/return.schema.json",
    ".harness/schemas/flows/common.schema.json",
  ]) {
    await stat(join(projectRoot, path));
  }
}

async function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    console.error(usage());
    process.exitCode = 2;
    return;
  }

  if (options.help) {
    console.log(usage());
    return;
  }

  const projectRoot = resolve(options.project);
  await assertDirectory(projectRoot);
  if (options.command === "install" || options.command === "update") {
    const moved = await migrateLegacyHarnessConfig(projectRoot);
    if (moved.migrated) console.log(`Moved ${moved.from} to ${moved.to}`);
    await protectLocalInstallArtifacts(projectRoot, packageRoot);
  }
  if (await isHarnessSourceCheckout(packageRoot, projectRoot)) {
    console.log(`Harness source checkout uses repository-owned runtime: ${projectRoot}`);
    console.log(`Skipped ${options.command}; skills remain in .codex/skills and agent profiles in .codex/agents.`);
    return;
  }
  if (options.command === "install") {
    if (options.installSkills) await assertSafeDirectory(projectRoot, join(projectRoot, ".codex", "skills"), "skill target directory");
    if (options.installAgents) await assertSafeDirectory(projectRoot, join(projectRoot, ".codex", "agents"), "agent target directory");
    const fullInstall = options.installSkills && options.installAgents;
    const syncResult = await updateProject({ sourceRoot: packageRoot, targetRoot: projectRoot, initialize: true, force: options.force, provider: options.provider, scope: fullInstall ? "all" : options.installAgents ? "agents" : "skills" });
    await verify(projectRoot, options);
    if (fullInstall) await verifyManagedRuntime(projectRoot);
    console.log(`Project-local Harness installation complete: ${projectRoot}`);
    if (syncResult.added.length > 0) console.log(`Installed managed assets: ${syncResult.added.join(", ")}`);
    if (syncResult.updated.length > 0) console.log(`Updated managed assets: ${syncResult.updated.join(", ")}`);
    if (syncResult.skipped.length > 0) console.log(`Preserved: ${syncResult.skipped.map((entry) => `${entry.path} (${entry.status})`).join(", ")}`);
    if (syncResult.retired?.length) console.log(`Retired managed assets: ${syncResult.retired.join(", ")}`);
    if (syncResult.backup_directory) console.log(`Local backups: ${syncResult.backup_directory}`);
    if (syncResult.removed_lock_entries.length) console.log(`Retired lock entries: ${syncResult.removed_lock_entries.join(", ")}`);
    if (syncResult.removed_directories?.length) console.log(`Removed empty directories: ${syncResult.removed_directories.join(", ")}`);
    console.log("Updated .harness/harness-lock.json");
    if (fullInstall) await reportProjectReadiness(projectRoot, syncResult);
    if (fullInstall) console.log("Setup available: invoke $setup for Codex native choices; the skill uses harness-setup.mjs --answers to validate and apply submitted selections. Observability uses the same setup path.");
    if (fullInstall) await noteCodexUserHooks(projectRoot, options);
  } else if (options.command === "lock") {
    await writeHarnessLock({ sourceRoot: packageRoot, targetRoot: projectRoot });
    console.log(`Harness lock written: ${join(projectRoot, ".harness", "harness-lock.json")}`);
  } else {
    // update always matches the latest release for Harness-owned paths; local edits are backed up first.
    const result = await updateProject({ sourceRoot: packageRoot, targetRoot: projectRoot, force: true, noBackup: options.noBackup, provider: options.provider });
    await protectLocalInstallArtifacts(projectRoot, packageRoot);
    console.log(`Harness update complete: ${projectRoot}`);
    if (result.updated.length > 0) console.log(`Updated: ${result.updated.join(", ")}`);
    if (result.added.length > 0) console.log(`Added: ${result.added.join(", ")}`);
    if (result.backup_directory) console.log(`Local backups: ${result.backup_directory}`);
    if (result.retired?.length) console.log(`Retired managed assets: ${result.retired.join(", ")}`);
    if (result.removed_lock_entries.length) console.log(`Retired lock entries: ${result.removed_lock_entries.join(", ")}`);
    if (result.removed_directories?.length) console.log(`Removed empty directories: ${result.removed_directories.join(", ")}`);
    if (result.skipped.length > 0) console.log(`Preserved: ${result.skipped.map((entry) => `${entry.path} (${entry.status})`).join(", ")}`);
    reportLegacyGuidance(result);
    await updateLinkedWorktrees(projectRoot, options);
    await noteCodexUserHooks(projectRoot, options);
  }
}

// Linked workflow worktrees hold their own copied Harness files, so the primary update carries them forward too.
async function updateLinkedWorktrees(projectRoot, options) {
  const worktrees = await harnessWorktrees(projectRoot);
  if (!worktrees || worktrees.primary !== await realpath(projectRoot)) return;
  for (const { path, record } of worktrees.linked) {
    if (record.state && record.state !== "active") {
      console.log(`Skipped linked worktree ${path}: worktree state is ${record.state}, not active`);
      continue;
    }
    if (!await readInstalledLock(path)) {
      console.log(`Skipped linked worktree ${path}: no installed Harness lock`);
      continue;
    }
    const result = await updateProject({ sourceRoot: packageRoot, targetRoot: path, force: true, noBackup: options.noBackup, provider: options.provider });
    await protectLocalInstallArtifacts(path, packageRoot);
    console.log(`Harness update complete for linked worktree: ${path}`);
    if (result.updated.length > 0) console.log(`  Updated: ${result.updated.join(", ")}`);
    if (result.added.length > 0) console.log(`  Added: ${result.added.join(", ")}`);
    if (result.backup_directory) console.log(`  Local backups: ${result.backup_directory}`);
    if (result.skipped.length > 0) console.log(`  Preserved: ${result.skipped.map((entry) => `${entry.path} (${entry.status})`).join(", ")}`);
  }
}

function reportLegacyGuidance(result) {
  const copied = result?.copied_guidance || [];
  if (copied.length) console.log(`Copied project guidance: ${copied.join(', ')}`);
  if (result?.retired_legacy_guidance?.length) console.log(`Removed legacy guidance identical to .harness/agents:${result.retired_legacy_guidance.join(', ')}`);
  if (result?.diverged_legacy_guidance?.length) console.log(`Legacy guidance differs from .harness/agents and was kept; merge then delete: ${result.diverged_legacy_guidance.join(', ')}`);
  if (copied.includes('.harness/agents/EXEC.md')) console.log('Commit .harness/agents/EXEC.md: it is project-owned and Git-visible.');
}

async function reportProjectReadiness(projectRoot, syncResult) {
  reportLegacyGuidance(syncResult);
  const readiness = await inspectProjectReadiness({ workspace_root: projectRoot });
  console.log(readiness.status === 'pass' ? 'Project readiness: ready' : `Project readiness: ${readiness.reason}. ${readiness.violations.join(', ')}`);
}

// Codex user-level hooks live in ~/.codex, which an update never edits; setup registers them and /hooks trusts them.
async function noteCodexUserHooks(projectRoot, options) {
  try {
    const config = await readFile(join(projectRoot, ".harness", "harness.yaml"), "utf8").catch(() => "");
    if (options.provider === "claude-code" || /^\s*provider:\s*claude-code\s*$/m.test(config)) return;
    const { inspectCodexHookTrust } = await import(new URL("../.codex/harness/providers/codex.mjs", import.meta.url).href);
    const trust = await inspectCodexHookTrust();
    if (trust.retired_startup) console.log("A retired Harness orchestrator hook remains in the Codex user hooks. Run $setup with the Codex provider after updating any other Harness checkout that still uses this hook.");
    if (trust.write_guard !== "trusted") console.log(`Codex user hook "Guarding Harness orchestrator writes" is ${trust.write_guard}: run $setup (codex provider) to register it, then trust it in /hooks, so the orchestrator main session cannot edit product code, tests or contracts.`);
  } catch { /* the notice is advisory; Doctor reports the same state */ }
}

main().catch((error) => {
  console.error(`Installation failed: ${error.message}`);
  process.exitCode = 1;
});
