// Pure helpers: map changed lines to the section path they belong to, for Markdown and for non-Markdown files.
export const ID_PATTERN = /\b(?:AS|BIZ|INV|EX|AC|CON|NG|HS|EVT|ADD|E2E)-\d+\b/g;
export const FILE_SECTION = '(file)';
const PREAMBLE = '(preamble)';
const splitLines = (text) => {
  const lines = String(text ?? '').split(/\r?\n/);
  if (lines.at(-1) === '') lines.pop();
  return lines;
};

// Section path per line: heading chain from the top ("## A > ### B"). Fence lines and fenced content belong to the enclosing section.
export function sectionPaths(text) {
  const lines = Array.isArray(text) ? text : splitLines(text);
  const stack = [];
  const seen = new Map();
  let fence = null;
  let current = PREAMBLE;
  return lines.map((line) => {
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (marker && (!fence || (marker[1][0] === fence[0] && marker[1].length >= fence.length))) { fence = fence ? null : marker[1]; return current; }
    if (fence) return current;
    const heading = /^ {0,3}(#{1,6})\s+\S/.exec(line);
    if (!heading) return current;
    const level = heading[1].length;
    while (stack.length && stack.at(-1).level >= level) stack.pop();
    stack.push({ level, text: line.trim() });
    const path = stack.map((item) => item.text).join(' > ');
    const count = (seen.get(path) ?? 0) + 1;
    seen.set(path, count);
    current = count > 1 ? `${path} #${count}` : path;
    return current;
  });
}

export const linesSections = (path, text) => {
  const lines = splitLines(text);
  return { lines, names: /\.md$/i.test(path) ? sectionPaths(lines) : lines.map(() => FILE_SECTION) };
};

// hunks: [{ before: [start, count], after: [start, count] }] from `git diff -U0`.
export function documentChangeMap({ path, before, after, hunks }) {
  const old = linesSections(path, before ?? '');
  const now = linesSections(path, after ?? '');
  const sections = new Map();
  const entry = (name) => sections.get(name) ?? sections.set(name, { section: name, removed: [], added: [] }).get(name);
  const ids = new Set();
  const take = (side, key, [start, count]) => {
    for (let i = start - 1; count > 0 && i < start - 1 + count && i < side.lines.length; i += 1) {
      entry(side.names[i])[key].push(side.lines[i]);
      for (const id of side.lines[i].match(ID_PATTERN) ?? []) ids.add(id);
    }
  };
  for (const hunk of hunks) { take(old, 'removed', hunk.before); take(now, 'added', hunk.after); }
  const status = before == null ? 'added' : after == null ? 'deleted' : 'modified';
  return { path, status, sections: [...sections.values()], ids: [...ids] };
}
