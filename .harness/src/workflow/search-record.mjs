// A technology writer once listed search terms it had never searched, so "no published figure" rested on nothing. When the writer
// ends its turn, Harness compares the quoted terms it added to technology.md with the searches in its own transcript.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { subagentSearches } from './subagent-transcript.mjs';

export const MAX_SEARCH_SEND_BACKS = 1;
// Sections whose writer may edit technology.md. The other writers can run beside it and would see its terms as their own.
const TECHNOLOGY_WRITERS = ['tactical-technology', 'update', 'fix'];
const QUOTED = /"([^"\n]+)"|“([^”\n]+)”/g;
const words = (value) => String(value).normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}]+/gu) || [];

// The quoted terms of `검색어: …` and `공개 수치: 없음 — …`; quotes anywhere else are not search terms.
export function statedSearchTerms(technology) {
  const terms = new Set();
  let listing = false;
  for (const line of String(technology || '').split('\n')) {
    const labelled = /검색어\s*[:：]/.test(line);
    listing = labelled || (listing && /^\s+[-*]\s*["“]/.test(line));
    if (!listing && !/공개 수치\s*[:：]\s*없음/.test(line)) continue;
    for (const match of line.matchAll(QUOTED)) terms.add((match[1] || match[2]).trim());
  }
  return [...terms];
}

// A term counts as searched when one real query holds all its words, so a shortened copy of a query still passes.
export function unsearchedTerms(terms, queries) {
  const real = queries.map((query) => new Set(words(query)));
  return terms.filter((term) => words(term).length && !real.some((query) => words(term).every((word) => query.has(word))));
}

export function technologyTerms({ root, planSetId, draftRoot }) {
  const path = `docs/implementation/${planSetId}/technology.md`;
  const file = [draftRoot && join(draftRoot, path), join(root, path)].find((candidate) => candidate && existsSync(candidate));
  return file ? statedSearchTerms(readFileSync(file, 'utf8')) : [];
}

// -> null (nothing to judge) | { missing, searched }. known: the terms the document already had when this writer started.
export function searchRecordCheck({ section, terms, known, transcriptPath }) {
  if (!TECHNOLOGY_WRITERS.includes(section) || !Array.isArray(known)) return null;
  const added = terms.filter((term) => !known.includes(term));
  const searched = added.length ? subagentSearches(transcriptPath) : null;
  return searched && { missing: unsearchedTerms(added, searched), searched };
}

export function searchSendBack({ missing, searched }) {
  const quote = (list) => list.map((term) => `- "${term}"`).join('\n');
  return `Harness: technology.md names search terms that are not in your search record:\n${quote(missing)}\n${searched.length ? `Your real searches:\n${quote(searched.slice(-40))}` : 'Your record holds no web search.'}\nFor each term, either search it now and update the entry with what you find, or replace it with the search you really ran for that entry. Do not keep "공개 수치: 없음" for a product whose figures you never searched. Then send your final JSON reply again.`;
}
