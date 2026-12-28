// Digests of source files, reused while a file's stat identity (inode, size, mtime, ctime in nanoseconds) is unchanged, as git does for its
// index. Reviewer hooks hash the whole source several times and run side by side under a hook time limit. The digests are the ones
// `compute` gives; a cache that cannot be read or written only costs time.
import { lstatSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const FILE = 'runtime/source-digests.json';
// A file changed this recently may change again within the clock's resolution, so its digest is not stored.
const SETTLED_MS = 2000;
const memory = new Map();

export async function sourceDigests({ root, paths, compute, concurrency = 8 }) {
  const file = join(root, '.io', FILE);
  if (!memory.has(root)) {
    let stored = {};
    try { const read = JSON.parse(readFileSync(file, 'utf8')); if (read?.version === 1 && read.files && typeof read.files === 'object') stored = read.files; } catch { /* no cache yet */ }
    memory.set(root, stored);
  }
  const known = memory.get(root), next = {}, digests = new Map(), missing = [];
  for (const path of paths) {
    let key = null;
    try {
      const info = lstatSync(join(root, path), { bigint: true });
      if (info.isFile() && Date.now() - Number(info.ctimeMs) > SETTLED_MS) key = `${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
    } catch { /* compute decides what a missing file means */ }
    const hit = key && known[path]?.[0] === key ? known[path] : null;
    if (hit) { digests.set(path, hit[1]); next[path] = hit; } else missing.push([path, key]);
  }
  for (let index = 0; index < missing.length; index += concurrency) {
    await Promise.all(missing.slice(index, index + concurrency).map(async ([path, key]) => {
      const digest = await compute(path);
      digests.set(path, digest);
      if (key) next[path] = [key, digest];
    }));
  }
  memory.set(root, next);
  if (missing.some(([, key]) => key)) {
    try {
      const draft = `${file}.${process.pid}`;
      writeFileSync(draft, JSON.stringify({ version: 1, files: next }), { mode: 0o600 });
      renameSync(draft, file);
    } catch { /* recomputed next time */ }
  }
  return digests;
}
