import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const created = new Set();
process.on('exit', () => { for (const dir of created) rmSync(dir, { recursive: true, force: true }); });

// Test workspaces live under os.tmpdir() and are removed when the test process exits, so nothing lands in the repo .io.
export async function tempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  created.add(dir);
  return dir;
}
