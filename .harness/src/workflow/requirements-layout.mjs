// How requirements.md presents a business: purpose and actors first, then `#### 흐름`, `#### 핵심 규칙`, `#### 완료 조건` and `#### 예외`, with
// one heading per rule (`##### INV-01 이름`) and its text below. The checks and the later stages read one line per rule, so they read the
// document through asFieldLines(). Older documents already have that shape and pass through unchanged.
const BIZ = /^###[ \t]+BIZ-\d+\b/;
const COMMON = /^###[ \t]+공통 규칙[ \t]*$/;
// Rules of several topics take one heading per topic, `#### 핵심 규칙: 주제`; together they are one field.
const SECTION = /^####[ \t]+(?:(흐름|핵심 규칙|완료 조건|예외)|(핵심 규칙)[ \t]*[:：][ \t]*\S.*?)[ \t]*$/;
const LABELS = { 흐름: '정상 시나리오', '핵심 규칙': '업무 규칙', '완료 조건': '완료 조건', 예외: '예외 시나리오' };
const RULE = /^#{4,6}[ \t]+((?:INV|EX|AC)-\d+)\b[ \t]*(.*?)[ \t]*$/;
const LINK = /\[((?:BIZ|INV|EX|AC)-\d+)\b[^\]]*\]\(#[^)]*\)/g;
// The runner writes this list; without its links the section is empty.
const LIST = /^(##[ \t]+업무 목록[ \t]*\n)[\s\S]*?(?=^#{1,2}[ \t]|(?![\s\S]))/m;
const LEAD = /^(?:\*\*|####[ \t]+)(목적|주체)(?:\*\*)?[ \t]*(?:[:：][ \t]*(.*))?$/;
const FENCE = /^[ \t]*(?:```|~~~)/;

// A citation as the worker writes it: the bare id.
export const withoutRuleLinks = (text) => (typeof text === 'string' ? text.replace(LIST, '$1\n').replace(LINK, '$1') : text);

const bullet = (line) => line.trim().replace(/^[-*+][ \t]+/, '');
// The text under a rule heading in one line; a table row repeats its column names.
const cellsOf = (line) => line.trim().replace(/^\||\|$/g, '').split(/(?<!\\)\|/).map((cell) => cell.trim());
function joined(lines) {
  let columns = null;
  return lines.flatMap((line) => {
    if (!line.trim().startsWith('|')) { columns = null; return line.trim() ? [bullet(line)] : []; }
    if (!columns) { columns = cellsOf(line); return []; }
    return /^[\s|:-]+$/.test(line) ? [] : [cellsOf(line).map((cell, at) => (columns[at] ? `${columns[at]}: ${cell}` : cell)).join(', ')];
  }).join('; ');
}

// The parts of requirements.md written in this layout: [{ start, end, common, rules: [{ id, name, at, end }] }], line indexes.
function parts(lines) {
  const found = [];
  let fence = false, part = null, rule = null;
  const endRule = (at) => { if (rule) rule.end = at; rule = null; };
  const endPart = (at) => { endRule(at); if (part) part.end = at; part = null; };
  lines.forEach((line, at) => {
    if (FENCE.test(line)) fence = !fence;
    if (fence) return;
    if (/^#{1,3}[ \t]/.test(line)) {
      endPart(at);
      if (BIZ.test(line) || COMMON.test(line)) found.push(part = { start: at, end: lines.length, common: COMMON.test(line), marked: false, rules: [] });
      return;
    }
    if (!part) return;
    const heading = RULE.exec(line);
    if (heading) { endRule(at); part.rules.push(rule = { id: heading[1], name: heading[2], at, end: lines.length }); part.marked = true; }
    // A bold line of its own names a group of rules; it belongs to none of them.
    else if (/^#{1,6}[ \t]/.test(line) || /^\*\*[^*]+\*\*[ \t]*$/.test(line)) { endRule(at); if (SECTION.test(line) || LEAD.test(line)) part.marked = true; }
    else if (LEAD.test(line)) part.marked = true;
  });
  endPart(lines.length);
  return found.filter((item) => item.marked);
}

export const isReaderLayout = (text) => typeof text === 'string' && /^(?:#{4,6}[ \t]|\*\*(?:목적|주체)\*\*)/m.test(text) && parts(text.split('\n')).length > 0;

// The same document with one field or rule per line. Every line keeps its number, so a location found here is one in the file.
export function asFieldLines(lines) {
  const source = lines.map((line) => line.replace(LINK, '$1')), out = [...source];
  for (const part of parts(source)) {
    let inside = false;
    const opened = new Set();
    for (let at = part.start + 1; at < part.end; at += 1) {
      const section = SECTION.exec(source[at]), lead = LEAD.exec(source[at]);
      if (section) {
        const label = LABELS[section[1] ?? section[2]];
        out[at] = section[2] && opened.has(label) ? '' : `- ${label}:`;
        opened.add(label); inside = true;
      }
      else if (lead) {
        let end = at + 1;
        while (end < part.end && (!source[end].trim() || /^[ \t]*[-*+][ \t]/.test(source[end]))) end += 1;
        const items = source.slice(at + 1, end).filter((line) => line.trim()).map(bullet);
        out[at] = `- 업무 ${lead[1]}: ${[lead[2], ...items].filter(Boolean).join('; ')}`;
        for (let next = at + 1; next < end; next += 1) out[next] = '';
        at = end - 1;
      } else if (/^\*\*[^*]+\*\*[ \t]*$/.test(source[at])) out[at] = '';
      // A line of a section that belongs to no rule, such as `없음 — 이유` or `- 공통 규칙: EX-90`, stays inside that section.
      else if (inside && /^(?:[-*+][ \t]+|(?:해당 )?없음[ \t]+[—–-])/.test(source[at])) out[at] = `  - ${bullet(source[at])}`;
      else if (/^\d+[.)][ \t]/.test(source[at])) out[at] = `  ${source[at]}`;
    }
    for (const rule of part.rules) {
      const body = joined(source.slice(rule.at + 1, rule.end));
      out[rule.at] = `${part.common ? '' : '  '}- ${rule.id}${rule.name ? ` ${rule.name}` : ''}${body ? `${rule.name ? ':' : ''} ${body}` : ''}`;
      for (let at = rule.at + 1; at < rule.end; at += 1) out[at] = '';
    }
  }
  return out;
}
export const fieldForm = (text) => (isReaderLayout(text) ? asFieldLines(text.split('\n')).join('\n') : text);

const slug = (heading) => heading.toLowerCase().replace(/[^\p{L}\p{M}\p{N}_ -]/gu, '').replace(/ /g, '-');

// Every citation of a rule becomes a link that shows the rule's name, so a reader sees what the id is about. The names come from the
// headings, so a renamed rule renames its citations. Idempotent.
export function withRuleLinks(text) {
  if (!isReaderLayout(text)) return text;
  const lines = withoutRuleLinks(text).split('\n'), found = parts(lines);
  const names = new Map(found.flatMap((part) => part.rules).filter((rule) => rule.name).map((rule) => [rule.id, rule.name]));
  const targets = new Map([...names].map(([id, name]) => [id, `${id} ${name}`]));
  for (const line of lines) {
    const biz = /^###[ \t]+(BIZ-\d+)[ \t]+(.*?)[ \t]*$/.exec(line);
    if (biz) { names.set(biz[1], biz[2].replace(/[ \t]*\(SD-\d+\)$/, '')); targets.set(biz[1], `${biz[1]} ${biz[2]}`); }
  }
  if (!names.size) return lines.join('\n');
  // The name a writer put after the id is taken into the link.
  const cited = new RegExp([...names].map(([id, name]) => `\\b${id}\\b(?: ${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')})?`).join('|'), 'g');
  const link = (value) => value.replace(cited, (found) => {
    const id = /^[A-Z]+-\d+/.exec(found)[0];
    return `[${id} ${names.get(id)}](#${slug(targets.get(id))})`;
  });
  // Every section a reader follows; the user's own words (`>`) and the review records (6.5, 6.6, 7) keep their bare ids.
  let fence = false, open = false;
  for (const [at, line] of lines.entries()) {
    if (FENCE.test(line)) fence = !fence;
    if (fence) continue;
    if (/^#{1,3}[ \t]/.test(line)) open = !/^#[ \t]|^#{2,3}[ \t]+(?:6\.[56]|7\.)/.test(line);
    if (!open || /^#{1,6}[ \t]|^[ \t]*>/.test(line)) continue;
    lines[at] = line.split(/(`[^`]*`)/).map((piece, index) => (index % 2 ? piece : link(piece))).join('');
  }
  const list = [...names.keys()].filter((id) => id.startsWith('BIZ-')).map((id) => `- ${link(id)}`);
  return lines.join('\n').replace(LIST, (_, heading) => `${heading}\n${list.join('\n')}\n\n`);
}

// What the layout needs before a reader or a later stage can use it: [{ id, why }].
export function layoutProblems(text) {
  const lines = withoutRuleLinks(String(text ?? '')).split('\n'), problems = [], seen = new Set();
  let fence = false, biz = null, common = false;
  const marked = parts(lines);
  for (const line of lines) {
    if (FENCE.test(line)) fence = !fence;
    if (fence) continue;
    if (/^#{1,3}[ \t]/.test(line)) {
      biz = /^###[ \t]+(BIZ-\d+)\b/.exec(line)?.[1] ?? null; common = COMMON.test(line);
      continue;
    }
    const listed = biz || common ? /^[ \t]*[-*+][ \t]+(?:(?:업무 규칙|예외 시나리오|완료 조건)[ \t]*[:：][ \t]*)?((?:INV|EX|AC)-\d+)[ \t]+[^\s,·)]/.exec(line)?.[1] : null;
    if (listed && !seen.has(listed)) problems.push({ id: listed, why: 'is a list item; give it a heading `##### ' + `${listed} 짧은 이름` + '` with its text below' });
    if (listed) seen.add(listed);
  }
  for (const [at, line] of lines.entries()) {
    const id = /^###[ \t]+(BIZ-\d+)\b/.exec(line)?.[1];
    if (id && !marked.some((part) => part.start === at)) problems.push({ id, why: 'does not use the section headings `#### 핵심 규칙`, `#### 완료 조건`, `#### 예외`' });
  }
  // A heading cut in two, or a line that holds nothing but ids, is a trace of an edit gone wrong.
  let open = false;
  for (const [at, line] of lines.entries()) {
    if (FENCE.test(line)) open = !open;
    if (open) continue;
    if (/^#{1,6}[ \t]+[\d.]+[ \t]*$/.test(line)) problems.push({ id: `line ${at + 1}`, why: `is a heading without a title ("${line.trim()}"); put the title back on this line and the text that slipped below it into its entry` });
    if (/^(?:[A-Z]{2,5}-\d+[ \t,·]*)+$/.test(line.trim())) problems.push({ id: `line ${at + 1}`, why: `holds only an id (${line.trim()}); say what it means there, or cite it in section 7 of requirements-review.md` });
  }
  for (const rule of marked.flatMap((part) => part.rules)) {
    if (!rule.name) problems.push({ id: rule.id, why: 'has no short name after its id in the heading' });
    if (!joined(lines.slice(rule.at + 1, rule.end))) problems.push({ id: rule.id, why: 'has no text below its heading' });
  }
  return problems;
}
