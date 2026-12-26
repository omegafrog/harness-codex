import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

// Digest of the files that define what a tactical-contract reviewer checks (GUIDE.md and every references/ file, which
// includes the checklist rows and design-granularity). A carried result is valid only under equal criteria.
// Read from the workspace root's installed .harness/internal-skills. Unreadable criteria give a unique value, so nothing carries.
const DIR = '.harness/internal-skills/tactical-contract-review';
export async function reviewCriteriaDigest(root) {
  try {
    if (!existsSync(join(root, DIR))) return 'absent'; // no criteria installed: nothing can differ
    const refs = (await readdir(join(root, DIR, 'references'))).sort().map((name) => `references/${name}`);
    const h = createHash('sha256');
    for (const rel of ['GUIDE.md', ...refs]) h.update(`${rel}\n${await readFile(join(root, DIR, rel), 'utf8')}\n`);
    return h.digest('hex');
  } catch { return `unreadable:${Math.random()}`; }
}
