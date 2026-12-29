// Generated reading view: docs/specs/<plan-set-id>/biz/BIZ-nn.md puts one business capability's requirement text next to
// every tactical design and domain model row that cites it. requirements.md (and requirements.json) and tactical-design.md
// stay the source; the view is rewritten from them and never edited. Output depends only on their content.
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isReaderLayout } from './requirements-layout.mjs';
import { readRequirementsJson } from './requirements-json.mjs';
import { LEGACY_TACTICAL_DESIGN_DOCUMENT, TACTICAL_DESIGN_DOCUMENT } from './worktree-stages.mjs';

const HEADER = '> 생성 문서 — 직접 고치지 않는다; 정본은 requirements.md·tactical-design.md';
const ID = /\b(?:BIZ|AC|INV|EX|SC)-\d+\b/g;
const CLIP = 240;

const read = (path) => existsSync(path) ? readFileSync(path, 'utf8').replace(/\r\n/g, '\n') : null;
const withoutSources = (text) => text.replace(/[ \t]+—[ \t]*출처:.*$/gm, '');
const idsIn = (text) => [...new Set(text.match(ID) || [])];

function bizSections(markdown) {
  const found = new Map();
  let current = null;
  for (const line of (markdown || '').split('\n')) {
    const heading = /^###[ \t]+(BIZ-\d+)\b[ \t]*(.*)$/.exec(line);
    if (heading) {
      const [, title, subdomain = ''] = /^(.*?)(?:[ \t]*\((SD-[^)]*)\))?[ \t]*$/.exec(heading[2]);
      current = { id: heading[1], title, subdomain, lines: [] };
      if (!found.has(current.id)) found.set(current.id, current);
    } else if (/^#{1,3}[ \t]/.test(line)) current = null;
    else current?.lines.push(line);
  }
  return found;
}

function requirementText(item, section) {
  // The reader layout is shown as written; a link to a rule of another business leads to requirements.md.
  if (isReaderLayout(`### ${section.id}\n${section.lines.join('\n')}`)) {
    const own = new Set(section.lines.map((line) => /^#{4,6}[ \t]+((?:INV|EX|AC)-\d+)\b/.exec(line)?.[1]).filter(Boolean));
    return section.lines.join('\n').replace(/\[((?:INV|EX|AC)-\d+)\b([^\]]*)\]\((#[^)]*)\)/g, (link, id, name, target) => (own.has(id) ? link : `[${id}${name}](../requirements.md${target})`)).trim();
  }
  if (!item) return withoutSources(section.lines.join('\n')).trim();
  const value = (text) => withoutSources(String(text ?? '')).trim();
  const purpose = section.lines.map((line) => /^- 업무 목적[ \t]*[:：][ \t]*(.+)$/.exec(line)?.[1]).find(Boolean);
  // requirements.json holds the exceptions and completion conditions only; the scenario and the rules are written in requirements.md.
  const written = (label) => {
    const start = section.lines.findIndex((line) => new RegExp(`^- ${label}[ \\t]*[:：]`).test(line));
    if (start < 0) return [];
    const length = section.lines.slice(start + 1).findIndex((line) => line.trim() && !/^[ \t]/.test(line));
    return withoutSources(section.lines.slice(start, length < 0 ? undefined : start + 1 + length).join('\n')).trimEnd().split('\n');
  };
  const list = (label, entries) => entries?.length ? [`- ${label}:`, ...entries.map((entry) => `  - ${value(entry).replace(/\n/g, '\n    ')}`)] : [];
  return [
    ...[['컨텍스트', item.context], ['업무 목적', purpose], ['업무 주체', item.actor]].filter(([label, text]) => text || label !== '업무 목적').map(([label, text]) => `- ${label}: ${value(text)}`),
    ...['정상 시나리오', '업무 규칙', '공통 규칙'].flatMap(written),
    ...list('예외 시나리오', item.exceptions),
    ...list('완료 조건', item.completion),
  ].join('\n');
}

// Rows and prose lines of a design document, each with the heading it sits under and that heading's anchor.
function designLines(markdown) {
  const lines = (markdown || '').split('\n');
  const slugs = new Map();
  const headings = [];
  const out = [];
  let fence = false;
  lines.forEach((line, index) => {
    if (/^[ \t]*(```|~~~)/.test(line)) { fence = !fence; return; }
    if (fence) return;
    const heading = /^(#{1,6})[ \t]+(.*?)[ \t]*$/.exec(line);
    if (heading) {
      const level = heading[1].length;
      const base = heading[2].toLowerCase().replace(/[^\p{L}\p{M}\p{N}_ -]/gu, '').replace(/ /g, '-');
      const seen = slugs.get(base) || 0;
      slugs.set(base, seen + 1);
      while (headings.length && headings.at(-1).level >= level) headings.pop();
      headings.push({ level, title: heading[2], anchor: seen ? `${base}-${seen}` : base });
    }
    const trail = headings.filter((item) => item.level > 1);
    const separator = /^\|[ \t:|-]+\|?[ \t]*$/;
    if (separator.test(line) || (line.startsWith('|') && separator.test(lines[index + 1] || ''))) return;
    const ids = idsIn(line);
    if (ids.length) out.push({ line: index + 1, text: line, ids, section: trail.map((item) => item.title).join(' › ') || '머리말', anchor: trail.at(-1)?.anchor || '', top: trail[0]?.title || '' });
  });
  return out;
}

function clip(line) {
  let text = line.startsWith('|') ? line.replace(/^\||\|[ \t]*$/g, '').split(/(?<!\\)\|/).map((cell) => cell.trim()).filter(Boolean).join(' · ') : line.replace(/^[ \t]*(?:#{1,6}|[-*]|\d+\.)[ \t]+/, '');
  text = text.replace(/<\/li>\s*<li>|<br\s*\/?>/g, '; ').replace(/<\/?(?:ul|ol|li|code|b|i|em|strong|p)>/g, '').trim();
  const chars = [...text];
  return chars.length > CLIP ? `${chars.slice(0, CLIP).join('').trimEnd()}…` : text;
}

function citations(rows, ids, file) {
  const out = [];
  let section = null;
  for (const row of rows) {
    const cited = row.ids.filter((id) => ids.has(id));
    if (!cited.length) continue;
    if (row.section !== section) {
      section = row.section;
      out.push('', `### [${section}](../${file}${row.anchor ? `#${row.anchor}` : ''})`, '');
    }
    out.push(`- L${row.line} (${cited.join(', ')}): ${clip(row.text)}`);
  }
  return out;
}

export function bizViewFiles(root, planSetId) {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(planSetId || '')) throw new Error('Invalid plan_set_id');
  const base = join(root, 'docs/specs', planSetId);
  const sections = bizSections(read(join(base, 'requirements.md')));
  let json = null;
  // An unreadable requirements.json is reported by its own checks; the view then shows the requirements.md sections.
  try { json = readRequirementsJson(root, planSetId); } catch {}
  const items = new Map((json?.items || []).map((item) => [item.id, item]));
  const ids = [...new Set([...items.keys(), ...sections.keys()])].sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
  if (!ids.length) return new Map();
  const tacticalFile = [TACTICAL_DESIGN_DOCUMENT, LEGACY_TACTICAL_DESIGN_DOCUMENT].find((name) => existsSync(join(base, name)));
  const tactical = designLines(tacticalFile ? read(join(base, tacticalFile)) : '');
  const model = tacticalFile === LEGACY_TACTICAL_DESIGN_DOCUMENT ? [] : designLines(read(join(base, LEGACY_TACTICAL_DESIGN_DOCUMENT)));

  const files = new Map();
  const index = [HEADER, '', '# 업무별 읽기 문서', '', '| 업무 | 제목 | 서브도메인 | 바운디드 컨텍스트 | 원문 |', '|---|---|---|---|---|'];
  for (const id of ids) {
    const section = sections.get(id) || { id, title: '', subdomain: '', lines: [] };
    const item = items.get(id);
    const text = requirementText(item, section);
    const own = new Set([id, ...idsIn(text).filter((other) => !other.startsWith('BIZ-'))]);
    const subdomain = section.subdomain || item?.context || '';
    // The contexts are those whose sections name the business itself; a shared invariant id alone does not place it there.
    const contexts = [...new Set(tactical.filter((row) => row.ids.includes(id) && /^BC\s/.test(row.top)).map((row) => row.top.replace(/^BC\s+/, '')))].join(', ') || '—';
    const design = citations(tactical, own, tacticalFile);
    const mentions = citations(model, own, LEGACY_TACTICAL_DESIGN_DOCUMENT);
    files.set(`${id}.md`, [
      HEADER, '', `# ${id}${section.title ? ` ${section.title}` : ''}`, '',
      `서브도메인: ${subdomain || '—'} · 바운디드 컨텍스트: ${contexts} · [업무 목록](README.md) · [요구사항 원문](../requirements.md)`,
      '', '## 요구사항', '', text,
      '', '## 전술 설계', ...(design.length ? design : ['', '이 업무를 인용한 전술 설계 항목이 아직 없다.']),
      ...(mentions.length ? ['', '## 도메인 모델', ...mentions] : []), '',
    ].join('\n'));
    index.push(`| [${id}](${id}.md) | ${section.title.replaceAll('|', '\\|') || '—'} | ${subdomain || '—'} | ${contexts} | [요구사항](../requirements.md)${tacticalFile ? ` · [전술 설계](../${tacticalFile})` : ''} |`);
  }
  files.set('README.md', `${index.join('\n')}\n`);
  return files;
}

// Writes the view and removes generated files of businesses that no longer exist. Files without the header stay.
export function writeBizView(root, planSetId) {
  const files = bizViewFiles(root, planSetId);
  const directory = `docs/specs/${planSetId}/biz`;
  const target = join(root, directory);
  const written = [], removed = [];
  if (files.size) mkdirSync(target, { recursive: true });
  for (const [name, content] of files) {
    if (read(join(target, name)) !== content) writeFileSync(join(target, name), content);
    written.push(`${directory}/${name}`);
  }
  for (const name of existsSync(target) ? readdirSync(target).sort() : []) {
    if (files.has(name) || !/^(?:BIZ-\d+|README)\.md$/.test(name) || !read(join(target, name)).startsWith(HEADER)) continue;
    rmSync(join(target, name));
    removed.push(`${directory}/${name}`);
  }
  return { files: written, removed };
}
