import { readFile, realpath, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { resolve } from "node:path";
import { isHarnessSourceCheckout } from "./source-checkout.mjs";
import { discoverManagedAssetPaths } from "./update.mjs";

const LOCAL_GENERATED_EXCLUDES = [
  "/.harness-workflows/",
  "/.io/",
  "/.codex/runtime/io/",
  "/.harness/context-budget.json",
  "/.harness/harness.yaml",
  "/.harness/harness-lock.json",
  "/.harness/agents/execution.json",
  "/.harness/agents/implementation-guidance.md",
  "/.harness/agents/testing-guidance.md",
  "/docs/observability/victorialogs/",
  "/.codex/hooks.json",
  "/.agents/hooks.json",
  "/.agents/skills.json",
  "/.harness/installer-backups/",
  "/.claude/settings.local.json",
  "/.claude/installer-backups/",
  "/.github/pull_request_template.md",
  "/.github/workflows/harness-contracts.yml",
  "/skills-lock.json",
  // impeccable runtime files; its shared files (config.json, design.json, critique/ignore.md) stay visible.
  "/.impeccable/live/server.json",
  "/.impeccable/live/codex-worker.json",
  "/.impeccable/live/codex-worker.log",
  "/.impeccable/live/sessions/",
  "/.impeccable/live/previews/",
  "/.impeccable/live/annotations/",
  "/.impeccable/live/artifacts/",
  "/.impeccable/live/accept-receipts/",
  "/.impeccable/live/locks/",
  "/.impeccable/live/cache/",
  "/.impeccable/live/benchmarks/",
  "/.impeccable/live/manual-edit-apply-transaction.json",
  "/.impeccable/live/manual-edit-events.jsonl",
  "/.impeccable/live/manual-edit-evidence/",
  "/.impeccable/live/pending-manual-edits.json",
  "/.impeccable/live/deferred-svelte-component-accepts.json",
  "/.impeccable/history/",
  "/.impeccable/questions/",
  "/.impeccable/config.local.json",
  "/.impeccable/provider-smoke/",
  "/.impeccable/critique/*",
  "!/.impeccable/critique/ignore.md",
  "**/.impeccable/hook.cache.json",
  "**/.impeccable/hook.pending.json",
  "/.impeccable-live.json",
  "/.impeccable-live/",
];
const PROJECT_GITIGNORE_EXCLUDES = [
  "/.harness/agents/execution.json",
  "/.harness/agents/implementation-guidance.md",
  "/.harness/agents/testing-guidance.md",
  "/docs/observability/victorialogs/",
];
const PREVIOUS_BROAD_EXCLUDES = new Set([".agents/", ".codex/", ".harness/", ".harness/src/", "skills-lock.json"]);
const execFileAsync = promisify(execFile);

export async function protectLocalInstallArtifacts(projectRoot, sourceRoot) {
  const targetPath = await realpath(projectRoot);
  let gitRoot;
  try { gitRoot = await execFileAsync("git", ["-C", projectRoot, "rev-parse", "--show-toplevel"], { encoding: "utf8" }); }
  catch { return; }
  if (await realpath(gitRoot.stdout.trim()) !== targetPath) return;
  const harnessSourcePath = await realpath(sourceRoot);
  const sourceCheckout = await isHarnessSourceCheckout(harnessSourcePath, targetPath);
  const managedPaths = await discoverManagedAssetPaths(sourceRoot);
  const sourceOwnedPaths = new Set([...managedPaths.map((path) => `/${path}`), "/.harness/harness.yaml", "/.harness/context-budget.json", "/.harness/harness-lock.json", "/.codex/hooks.json", "/.claude/settings.local.json"]);
  const exclusions = [
    ...LOCAL_GENERATED_EXCLUDES.filter((entry) => !sourceCheckout || !sourceOwnedPaths.has(entry)),
    ...(sourceCheckout ? [] : managedPaths.map((path) => `/${path}`)),
  ];
  // .git/info/exclude has lower precedence than project .gitignore. Repeat
  // these generated paths at the end of .gitignore so stale negation rules
  // such as `!.harness/agents/**` cannot expose installed Harness artifacts.
  const gitignorePath = resolve(projectRoot, ".gitignore");
  const gitignore = await readFile(gitignorePath, "utf8").catch((error) => error.code === "ENOENT" ? "" : Promise.reject(error));
  const blockStart = "# BEGIN Harness-generated project artifacts";
  const blockEnd = "# END Harness-generated project artifacts";
  const withoutManagedBlock = gitignore.replace(new RegExp(`(?:^|\\n)${blockStart}\\n[\\s\\S]*?${blockEnd}(?:\\n|$)`, "g"), "\n").replace(/\n+$/, "");
  const managedBlock = `${blockStart}\n${PROJECT_GITIGNORE_EXCLUDES.join("\n")}\n${blockEnd}\n`;
  const nextGitignore = `${withoutManagedBlock}${withoutManagedBlock ? "\n\n" : ""}${managedBlock}`;
  if (nextGitignore !== gitignore) await writeFile(gitignorePath, nextGitignore, "utf8");
  let result;
  try { result = await execFileAsync("git", ["-C", projectRoot, "rev-parse", "--git-path", "info/exclude"], { encoding: "utf8" }); }
  catch { return; }
  const excludePath = resolve(projectRoot, (result.stdout || "").trim());
  const existing = await readFile(excludePath, "utf8").catch((error) => error.code === "ENOENT" ? "" : Promise.reject(error));
  const normalizedExisting = existing.split(/\r?\n/).filter((entry) => !PREVIOUS_BROAD_EXCLUDES.has(entry)).join("\n");
  const additions = exclusions.filter((entry) => !normalizedExisting.split(/\r?\n/).includes(entry));
  if (additions.length === 0 && normalizedExisting === existing) return;
  const prefix = normalizedExisting.length > 0 && !normalizedExisting.endsWith("\n") ? "\n" : "";
  await writeFile(excludePath, `${normalizedExisting}${prefix}${additions.length > 0 ? `# Harness project-local installation artifacts\n${additions.join("\n")}\n` : ""}`, "utf8");
}
