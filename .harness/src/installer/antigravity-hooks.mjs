import { lstat, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';

// .agents/hooks.json holds named hooks and .agents/skills.json a list of folders with skills. Harness owns one entry in each and leaves the
// others as they are. The skills themselves stay in .codex/skills: a copy in .agents/skills would show every skill twice in Codex.
const NAME = 'harness-workflow', SKILLS = '.codex/skills';
const handler = (timeout) => ({ type: 'command', command: 'node ../.harness/scripts/harness-antigravity-hook.mjs', timeout });
export const antigravityHooks = () => ({ SessionStart: [handler(60)], Stop: [handler(300)] });

async function merge(root, name, change) {
  const path = join(root, '.agents', name);
  const info = await lstat(path).catch((error) => error.code === 'ENOENT' ? null : Promise.reject(error));
  if (info && (!info.isFile() || info.nlink !== 1)) throw new Error(`.agents/${name} must be a regular file`);
  const config = info ? JSON.parse(await readFile(path, 'utf8')) : {};
  if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error(`Invalid .agents/${name}`);
  const wanted = change(config);
  if (JSON.stringify(wanted) === JSON.stringify(config)) return false;
  await mkdir(join(root, '.agents'), { recursive: true });
  const next = `${path}.${randomUUID()}`;
  await writeFile(next, `${JSON.stringify(wanted, null, 2)}\n`, { mode: 0o600 });
  await rename(next, path);
  return true;
}

export async function syncAntigravityHooks(root) {
  if (!await lstat(join(root, '.agents/agents/workflow_stage.md')).then((info) => info.isFile(), () => false)) return { changed: false };
  const hooks = await merge(root, 'hooks.json', (config) => ({ ...config, [NAME]: antigravityHooks() }));
  const skills = await merge(root, 'skills.json', (config) => (config.entries ?? []).some((entry) => entry?.path === SKILLS) ? config : { ...config, entries: [...(config.entries ?? []), { path: SKILLS }] });
  return { changed: hooks || skills };
}
