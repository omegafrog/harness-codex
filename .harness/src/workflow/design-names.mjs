// Shared name helpers for tactical design rows (used by the contract review and the reopen scope).
export const esc = (v) => v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
export const ID_TOKEN = /(?<![A-Za-z0-9_-])[A-Z][A-Z0-9]{0,7}-\d+[A-Za-z0-9]*(?![A-Za-z0-9_-])/g;

// Names a row declares for an id: "Type.method" and *Port/*Service type names on the lines that carry the id.
export function declaredNames(lines, id) {
  const re = new RegExp(`(?<![A-Za-z0-9_-])${esc(id)}(?![A-Za-z0-9_-])`);
  const names = new Set();
  for (const line of lines) {
    if (!re.test(line) || (line.match(ID_TOKEN)?.[0] !== id)) continue;
    // Only the row's first service/port name is its own declaration; later names are collaborators it calls.
    for (const m of [line.match(/\b([A-Z][A-Za-z0-9]*(?:Service|Port|Gateway|Repository))(?:\.([a-z][A-Za-z0-9]*))?/)].filter(Boolean)) names.add(m[2] ? `${m[1]}.${m[2]}` : m[1]);
    if (names.size) break;
  }
  return [...names];
}

const GENERIC_METHODS = new Set(['find', 'save', 'search', 'get', 'evaluate', 'start', 'run', 'handle', 'execute', 'process']);
export const distinctiveMethod = (m) => !GENERIC_METHODS.has(m) && (m.length >= 10 || (m.match(/[A-Z]/g) || []).length >= 2);
