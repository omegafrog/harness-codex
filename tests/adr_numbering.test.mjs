import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import test from 'node:test';

const dir = new URL('../docs/architecture/', import.meta.url);
const adrs = readdirSync(dir).map((f) => /^adr-(\d+)-.+\.md$/.exec(f)).filter(Boolean);

test('ADR numbers are unique', () => {
  const seen = new Map();
  for (const [file, number] of adrs) {
    assert.ok(!seen.has(number), `duplicate ADR number ${number}: ${seen.get(number)} and ${file}`);
    seen.set(number, file);
  }
});

test('ADR title number matches filename number', () => {
  for (const [file, number] of adrs) {
    const title = /^# ADR-(\d+):/m.exec(readFileSync(new URL(file, dir), 'utf8'));
    if (title) assert.equal(title[1], number, `${file} title says ADR-${title[1]}`);
  }
});
