import { execFile } from 'node:child_process';
import { lstat, mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { ORCHESTRATOR_COMPACT_TOKENS } from '../workflow/compaction-boundary.mjs';

const execFileAsync = promisify(execFile);
const KEY = 'model_auto_compact_token_limit';
const CONFIG = '.codex/config.toml';

// The key must sit before the first table header, or TOML would read it as part of that table.
const firstTable = (text) => { const match = /^[ \t]*\[/m.exec(text); return match ? match.index : text.length; };
export const hasCompactLimit = (text) => new RegExp(`^[ \\t]*${KEY}[ \\t]*=`, 'm').test(text.slice(0, firstTable(text)));
export function withCompactLimit(text, tokens = ORCHESTRATOR_COMPACT_TOKENS) {
  const at = firstTable(text);
  const head = text.slice(0, at), rest = text.slice(at);
  const lead = head.length && !head.endsWith('\n') ? '\n' : '';
  return `${head}${lead}${KEY} = ${tokens}\n${rest ? '\n' : ''}${rest}`;
}

// A workflow session and every helper it starts (children inherit the session's config) need no app connectors, plugins,
// image generation or goals, nor their instructions: each is resent on every model turn of every agent. Measured on a
// spawned helper: about 12.9k -> 10k first-turn input tokens. A value the user wrote for any of these keys is kept.
// tool_output_token_limit: what the model keeps of one tool output (10,000 tokens by default). It works only together with the first line that
// CODEX_OUTPUT_RULE (transforms.mjs) asks of every exec script; the session log shows the whole output even when the model did not get it.
export const TOOL_OUTPUT_TOKENS = 200000;
export const LEAN_TOP_LEVEL = { tool_output_token_limit: String(TOOL_OUTPUT_TOKENS), include_apps_instructions: 'false', include_collaboration_mode_instructions: 'false' };
export const LEAN_FEATURES = { apps: 'false', plugins: 'false', image_generation: 'false', goals: 'false' };
const hasTopLevel = (text, key) => new RegExp(`^[ \\t]*${key}[ \\t]*=`, 'm').test(text.slice(0, firstTable(text)));
const featuresTable = (text) => {
  const header = /^[ \t]*\[features\][ \t]*(?:#.*)?$/m.exec(text);
  if (!header) return null;
  const start = header.index + header[0].length;
  const next = /^[ \t]*\[/m.exec(text.slice(start));
  return { header: header.index, start, end: next ? start + next.index : text.length };
};
export function withLeanContext(text) {
  let out = text;
  const top = Object.entries(LEAN_TOP_LEVEL).filter(([key]) => !hasTopLevel(out, key) && !new RegExp(`^[ \\t]*${key}[ \\t]*=`, 'm').test(out));
  if (top.length) {
    // The keys go right after the last top-level line, so the blank line before the first table stays one blank line.
    const at = firstTable(out), head = out.slice(0, at).replace(/\s*$/, ''), rest = out.slice(at);
    out = `${head}${head ? '\n' : ''}${top.map(([key, value]) => `${key} = ${value}`).join('\n')}\n${rest ? '\n' : ''}${rest}`;
  }
  const table = featuresTable(out);
  const body = table ? out.slice(table.start, table.end) : '';
  const missing = Object.entries(LEAN_FEATURES).filter(([key]) => !new RegExp(`^[ \\t]*${key}[ \\t]*=`, 'm').test(body));
  if (!missing.length) return out;
  const lines = missing.map(([key, value]) => `${key} = ${value}`).join('\n');
  if (!table) return `${out}${out.length && !out.endsWith('\n') ? '\n' : ''}${out.length ? '\n' : ''}[features]\n${lines}\n`;
  return `${out.slice(0, table.start)}\n${lines}${out.slice(table.start)}`;
}

const git = (root, args) => execFileAsync('git', ['-C', root, ...args], { encoding: 'utf8' });

// A workflow worktree's main session is the orchestrator. Codex reads the key from a trusted project's .codex/config.toml.
// A limit the user wrote is kept; a config.toml the project tracks is project-owned and is never edited (that would dirty its
// worktree); a file this creates is excluded locally so `git status` stays clean. Other checkouts are not changed.
export async function syncCodexOrchestratorConfig(root) {
  if (!await lstat(join(root, '.io/worktree.json')).then(() => true, () => false)) return 'not_worktree';
  const path = join(root, CONFIG);
  const info = await lstat(path).catch((error) => error.code === 'ENOENT' ? null : Promise.reject(error));
  if (info && (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1)) return 'unsafe';
  const tracked = await git(root, ['ls-files', '--error-unmatch', '--', CONFIG]).then(() => true, () => false);
  if (tracked) return 'tracked';
  const text = info ? await readFile(path, 'utf8') : '';
  const next = withLeanContext(hasCompactLimit(text) ? text : withCompactLimit(text));
  if (next === text) return 'user_value';
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, next);
  if (!info) {
    const found = await git(root, ['rev-parse', '--git-path', 'info/exclude']).catch(() => null);
    if (found) {
      const exclude = resolve(root, found.stdout.trim());
      const existing = await readFile(exclude, 'utf8').catch((error) => error.code === 'ENOENT' ? '' : Promise.reject(error));
      if (!existing.split(/\r?\n/).includes(`/${CONFIG}`)) await writeFile(exclude, `${existing}${existing && !existing.endsWith('\n') ? '\n' : ''}/${CONFIG}\n`);
    }
  }
  return info ? 'updated' : 'created';
}
