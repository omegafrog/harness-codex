#!/usr/bin/env node
// Generates docs/architecture/enforcement-rules.md from tests/enforcement-rules.json (ADR-016 D12).
// Usage: node scripts/enforcement-map.mjs [--check]
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const REGISTRY_PATH = 'tests/enforcement-rules.json';
export const OUTPUT_PATH = 'docs/architecture/enforcement-rules.md';
// ADR-016 D13: guide = steers before the action, sensor = observes after it; computational = code, inferential = model/review judgement.
export const CONTROL_KINDS = Object.freeze(['guide', 'sensor']);
export const CONTROL_METHODS = Object.freeze(['computational', 'inferential']);
const defaultRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export function loadRegistry(root = defaultRoot) {
  return JSON.parse(readFileSync(join(root, REGISTRY_PATH), 'utf8'));
}

export function validateRegistry(registry, root = defaultRoot) {
  const errors = [];
  const seen = new Set();
  for (const rule of registry.rules ?? []) {
    const where = rule.id ?? '(no id)';
    if (!/^ENF-\d{3}$/.test(rule.id ?? '')) errors.push(`${where}: id must match ENF-NNN`);
    if (seen.has(rule.id)) errors.push(`${where}: duplicate id`);
    seen.add(rule.id);
    for (const field of ['section', 'rule', 'enforcement']) {
      if (typeof rule[field] !== 'string' || !rule[field].trim()) errors.push(`${where}: ${field} is required`);
    }
    const control = rule.control ?? {};
    if (!CONTROL_KINDS.includes(control.kind)) errors.push(`${where}: control.kind must be one of ${CONTROL_KINDS.join('|')}`);
    if (!CONTROL_METHODS.includes(control.method)) errors.push(`${where}: control.method must be one of ${CONTROL_METHODS.join('|')}`);
    for (const field of ['checks', 'tests']) {
      if (!Array.isArray(rule[field])) { errors.push(`${where}: ${field} must be an array`); continue; }
      for (const path of rule[field]) {
        if (field === 'tests' && !/^tests\/[\w.-]+\.test\.mjs$/.test(path)) errors.push(`${where}: test ${path} is not a tests/*.test.mjs file`);
        if (!existsSync(join(root, path))) errors.push(`${where}: ${field.slice(0, -1)} ${path} does not exist`);
      }
    }
  }
  return errors;
}

const cell = (text) => String(text).replace(/(?<!\\)\|/g, '\\|').replace(/\n/g, ' ');
const list = (paths) => (paths.length ? paths.map((p) => `\`${p}\``).join('<br>') : '-');

export function renderRules(registry) {
  const out = [
    '# 규칙 → 검사 → 테스트',
    '',
    `<!-- 생성 파일. 직접 고치지 말고 \`${REGISTRY_PATH}\`를 고친 뒤 \`node scripts/enforcement-map.mjs\`를 실행한다. -->`,
    '',
    '색인은 [enforcement.md](enforcement.md)에 있다. 검사 열은 규칙을 강제하는 코드, 테스트 열은 회귀 테스트다. `-`는 의미적 리뷰나 지침에만 남은 규칙이다. 통제 열은 ADR-016 D13 분류다: guide는 행동 전에 이끌고 sensor는 행동 뒤에 확인한다. computational은 코드, inferential은 모델·리뷰 판단이다.',
  ];
  let section;
  for (const rule of registry.rules) {
    if (rule.section !== section) {
      section = rule.section;
      out.push('', `## ${section}`, '', '| ID | 규칙 | 통제 | enforcement | 검사 | 테스트 | 남는 판단/한계 |', '|---|---|---|---|---|---|---|');
    }
    out.push(`| ${rule.id} | ${cell(rule.rule)} | ${rule.control.kind}·${rule.control.method} | ${cell(rule.enforcement)} | ${list(rule.checks)} | ${list(rule.tests)} | ${cell(rule.limit ?? '-')} |`);
  }
  return `${out.join('\n')}\n`;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const registry = loadRegistry();
  const errors = validateRegistry(registry);
  if (errors.length) { console.error(errors.join('\n')); process.exit(1); }
  const target = join(defaultRoot, OUTPUT_PATH);
  const rendered = renderRules(registry);
  if (process.argv.includes('--check')) {
    const current = existsSync(target) ? readFileSync(target, 'utf8') : '';
    if (current !== rendered) { console.error(`${OUTPUT_PATH} is out of date; run node scripts/enforcement-map.mjs`); process.exit(1); }
  } else writeFileSync(target, rendered);
}
