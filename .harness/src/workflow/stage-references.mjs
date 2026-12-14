// References a stage reads on every run, inlined into the Claude worker prompt as `<reference path="...">` blocks so the worker
// spends no call reading them. Only references a GUIDE always needs are listed; conditional ones (legacy templates, diagram
// rules a stage draws only sometimes) and the persona card/contract (passed to the persona by path) stay on disk.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export const MAX_INLINED_REFERENCE_BYTES = 32 * 1024;
const SKILLS = '.harness/internal-skills';
const REQUIREMENTS_TEMPLATE = `${SKILLS}/requirements-fix/references/template.md`;
const COVERAGE = `${SKILLS}/requirements-fix/references/coverage.md`;
const DEEPENING = `${SKILLS}/domain-model/references/deepening.md`;
const TACTICAL_TEMPLATE = `${SKILLS}/domain-model/references/template.md`;
// `shallow` ends the section at the next heading of any level (the requirements header sits above the numbered sections).
const header = { heading: '^# 요구사항 명세', shallow: true };
const rules = '^## 작성 규칙';
const requirements = (...sections) => ({ path: REQUIREMENTS_TEMPLATE, sections: [rules, ...sections] });
const tactical = [{ path: DEEPENING }, { path: TACTICAL_TEMPLATE, omit: ['^## 구형 문서'] }];

export const STAGE_REFERENCES = {
  // discover: stakeholder analysis, subdomain candidates, terms, event storming and classification in one run.
  discover: [{ path: `${SKILLS}/stakeholder-analysis/references/output-template.md` },
    requirements(header, '^### 요구사항 초안', '^## 1\\. 서브도메인', '^### BIZ-01', '^## 3\\. 용어', '^## 4\\.', '^## 5\\.'),
    { path: `${SKILLS}/event-storming/references/diagrams.md` }],
  // requirements: fixes requirements.md and the bounded contexts in one run.
  requirements: [requirements('^## 2\\. 업무', '^## 6\\. 공통', '^### 1\\.1 바운디드 컨텍스트'), { path: COVERAGE }],
  'domain-model': tactical,
  'aggregate-design': tactical,
  'application-service': tactical,
  'context-boundary': tactical,
  'tactical-design': tactical,
  'tactical-technology': [{ path: `${SKILLS}/tactical-technology/references/template.md` }],
  'tactical-api': [{ path: `${SKILLS}/tactical-api/references/template.md` }],
  'tactical-data': [{ path: `${SKILLS}/tactical-data/references/template.md` }],
  interface: ['tactical-technology', 'tactical-api', 'tactical-data'].map((name) => ({ path: `${SKILLS}/${name}/references/template.md` })),
  // The GUIDE's first implementation step reads this before any code change; inlined, it costs no call.
  'tactical-code': [{ path: `${SKILLS}/implement/references/ponytail.md` }],
};

const headingOf = (line) => { const match = /^(#{1,6})[ \t]+\S/.exec(line); return match ? match[1].length : 0; };

// Headings inside code fences count too: the templates draw the document shape in a fence.
// A section runs from a matching heading to the next heading of the same or a higher level (any level when `shallow`).
// Patterns that match nothing, or no pattern at all, keep the whole file so nothing is lost; `omit` then drops sections.
export function extractSections(text, sections = [], omit = []) {
  const lines = String(text).split('\n');
  const levels = lines.map(headingOf);
  const select = (patterns) => {
    const keep = new Set();
    for (const entry of patterns) {
      const { heading, shallow = false } = typeof entry === 'string' ? { heading: entry } : entry;
      const pattern = new RegExp(heading);
      for (let i = 0; i < lines.length; i += 1) {
        if (!levels[i] || !pattern.test(lines[i])) continue;
        let end = i + 1;
        while (end < lines.length && !(levels[end] && (shallow || levels[end] <= levels[i]))) end += 1;
        for (let j = i; j < end; j += 1) keep.add(j);
      }
    }
    return keep;
  };
  let kept = select(sections);
  if (!kept.size) kept = new Set(lines.keys());
  for (const index of select(omit)) kept.delete(index);
  const out = [];
  let gap = false;
  for (let i = 0; i < lines.length; i += 1) {
    if (!kept.has(i)) { gap = out.length > 0; continue; }
    if (gap) out.push('…');
    gap = false;
    out.push(lines[i]);
  }
  return out.join('\n').trim();
}

// -> the `<reference>` block lines of a stage; [] when the stage has none, a file is missing, or the total would pass the cap.
export function referenceBlocks(root, stage, { limit = MAX_INLINED_REFERENCE_BYTES } = {}) {
  const blocks = [];
  let bytes = 0;
  for (const { path, sections, omit } of STAGE_REFERENCES[stage] ?? []) {
    const file = join(root, path);
    if (!existsSync(file)) continue;
    const body = extractSections(readFileSync(file, 'utf8'), sections, omit);
    bytes += Buffer.byteLength(body);
    blocks.push(`<reference path="${path}">`, body, '</reference>');
  }
  return bytes > limit ? [] : blocks;
}

// The checklist shared by the stage writer and the reviewers. It is not a `<reference>`: the reference cap and the Codex
// downgrade never drop it; a test keeps each stage's block within MAX_CHECKLIST_BYTES.
export const MAX_CHECKLIST_BYTES = 4 * 1024;
export const CHECKLIST_PATH = `${SKILLS}/tactical-contract-review/references/checklist.md`;

// -> the `<checklist>` block lines of a stage (its rules and rows); [] when the file is missing or no row names the stage.
export function checklistBlock(root, stage) {
  const file = join(root, CHECKLIST_PATH);
  if (!existsSync(file)) return [];
  const text = readFileSync(file, 'utf8');
  const rows = text.split('\n').filter((line) => line.startsWith('| C-')).map((line) => line.split('|').slice(1, -1).map((cell) => cell.trim()))
    .filter(([, stages]) => stages.split(', ').includes(stage))
    .map(([id, , question, enforced, deferred]) => `- ${id}: ${question} (enforced by ${enforced}; DEFERRED: ${deferred})`);
  if (!rows.length) return [];
  return [`<checklist path="${CHECKLIST_PATH}">`, extractSections(text, ['^## Rules']), ...rows, '</checklist>'];
}
