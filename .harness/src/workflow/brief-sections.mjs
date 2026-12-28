// The brief keeps one section per screen of ui.md, so an update edits that section instead of adding another one about it.
const HEADING = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/;
const SCREEN = /^화면:\s*(.+)$/;
const flat = (text) => String(text ?? '').replace(/\s+/g, ' ').trim();

// { screens: [{ name, text }], headings: [every other heading] }; a screen section runs to the next heading of its level or above.
export function briefSections(brief) {
  const screens = [], headings = [];
  let open = null, fence = null;
  for (const line of String(brief ?? '').split('\n')) {
    const mark = /^\s{0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (mark) { if (!fence) fence = mark; else if (mark[0] === fence[0] && mark.length >= fence.length) fence = null; }
    const heading = fence || mark ? null : HEADING.exec(line);
    if (heading) {
      const name = SCREEN.exec(heading[2])?.[1];
      if (name || open && heading[1].length <= open.level) open = null;
      if (name) { open = { level: heading[1].length, name: flat(name), lines: [] }; screens.push(open); }
      else if (!open) headings.push(flat(heading[2]));
    }
    if (open) open.lines.push(line);
  }
  return { screens: screens.map(({ name, lines }) => ({ name, text: flat(lines.join('\n')) })), headings };
}

export const hasScreenSections = (brief) => briefSections(brief).screens.length > 0;

// screens: names in ui.md; affected: those this update may change; previous: the brief it updates, or null for a new one.
export function sectionProblems({ brief, previous, screens, affected }) {
  const now = briefSections(brief), problems = [];
  const known = new Map(screens.map((name) => [flat(name), name]));
  const count = (name) => now.screens.filter((item) => item.name === name).length;
  for (const [key, name] of known) if (count(key) !== 1) problems.push(`the brief has ${count(key)} sections titled "화면: ${name}"; it needs exactly one, holding everything about that screen`);
  for (const name of new Set(now.screens.map((item) => item.name))) if (!known.has(name)) problems.push(`section "화면: ${name}" names no screen of ui.md`);
  if (!previous) return problems;
  const old = briefSections(previous), may = new Set(affected.map(flat));
  const added = [...new Set(now.headings.filter((title) => !old.headings.includes(title)))];
  if (added.length) problems.push(`an update adds no section of its own (${added.map((title) => `"${title}"`).join(', ')}): change the sentences in the section of the screen, or in the existing common section`);
  for (const { name, text } of old.screens) {
    const same = now.screens.find((item) => item.name === name);
    if (same && known.has(name) && !may.has(name) && same.text !== text) problems.push(`section "화면: ${name}" changed, but no listed change concerns that screen: restore it, or name the screen with a reason in other_screens`);
  }
  return problems;
}
