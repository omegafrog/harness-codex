import { readdir } from 'node:fs/promises';
import { join } from 'node:path';

export async function findRollout(directory, sessionId) {
  const entries = await readdir(directory, { withFileTypes: true }).catch((error) => error.code === 'ENOENT' ? [] : Promise.reject(error));
  for (const entry of entries.sort((a, b) => b.name.localeCompare(a.name))) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) { const found = await findRollout(path, sessionId); if (found) return found; }
    else if (entry.isFile() && entry.name.startsWith('rollout-') && entry.name.endsWith(`-${sessionId}.jsonl`)) return path;
  }
  return null;
}
