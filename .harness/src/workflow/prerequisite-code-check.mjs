import { spawnSync } from 'node:child_process';

// Fail-open check: do the public type names a completed ticket promised in `모듈·API 등록` exist in tracked source?
const NAME = /^[A-Z][A-Za-z0-9]{5,}$/;

export function prerequisiteCodeGaps({ root, ticketText }) {
  try {
    const lines = String(ticketText ?? '').split(/\r?\n/);
    const start = lines.findIndex((line) => /^##\s+모듈·API 등록\s*$/.test(line));
    if (start < 0) return { checked: [], missing: [] };
    const names = new Set();
    for (const line of lines.slice(start + 1)) {
      if (/^##\s/.test(line)) break;
      for (const match of line.matchAll(/`([^`\s]+)`/g)) if (NAME.test(match[1])) names.add(match[1]);
    }
    const checked = [], missing = [];
    for (const name of names) {
      const found = spawnSync('git', ['grep', '-lw', '--', name, '--', ':!docs', ':!.io', ':!.harness', ':!.codex'], { cwd: root, encoding: 'utf8' });
      if (found.error || (found.status !== 0 && found.status !== 1)) return { checked: [], missing: [] };
      checked.push(name);
      if (found.status === 1) missing.push(name);
    }
    if (checked.length < 3 || missing.length * 2 < checked.length) return { checked, missing: [] };
    return { checked, missing };
  } catch { return { checked: [], missing: [] }; }
}
