import { lstat, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';

// .agents/hooks.json holds named hooks; Harness owns the one with its own name and leaves the others as they are.
const NAME = 'harness-workflow';
const handler = (timeout) => ({ type: 'command', command: 'node ../.harness/scripts/harness-antigravity-hook.mjs', timeout });
export const antigravityHooks = () => ({ SessionStart: [handler(60)], Stop: [handler(300)] });

export async function syncAntigravityHooks(root) {
  if (!await lstat(join(root, '.agents/agents/workflow_stage.md')).then((info) => info.isFile(), () => false)) return { changed: false };
  const path = join(root, '.agents/hooks.json');
  const info = await lstat(path).catch((error) => error.code === 'ENOENT' ? null : Promise.reject(error));
  if (info && (!info.isFile() || info.nlink !== 1)) throw new Error('.agents/hooks.json must be a regular file');
  const config = info ? JSON.parse(await readFile(path, 'utf8')) : {};
  if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error('Invalid .agents/hooks.json');
  const wanted = antigravityHooks();
  if (JSON.stringify(config[NAME]) === JSON.stringify(wanted)) return { changed: false, path };
  await mkdir(join(root, '.agents'), { recursive: true });
  const next = `${path}.${randomUUID()}`;
  await writeFile(next, `${JSON.stringify({ ...config, [NAME]: wanted }, null, 2)}\n`, { mode: 0o600 });
  await rename(next, path);
  return { changed: true, path };
}
