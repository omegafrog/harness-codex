// A technology writer once listed search terms it had never searched, so "no published figure" rested on nothing. When the writer
// ends its turn, Harness compares the quoted terms it added to technology.md with the searches in its own transcript.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { subagentSearches, subagentWebText } from './subagent-transcript.mjs';

export const MAX_SEARCH_SEND_BACKS = 1;
// Writers of technology.md and data.md, the documents whose reasons quote web pages. They run one after another; the claims a document held at the start are not theirs.
const QUOTING_WRITERS = ['tactical-technology', 'tactical-data', 'update', 'fix'];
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

// The sentences quoted from a web page under `근거:`.
export function statedQuotes(technology) {
  return String(technology || '').split('\n').filter((line) => /근거\s*[*]*\s*[:：]/.test(line) && /https?:\/\//.test(line)).flatMap((line) => [...line.matchAll(QUOTED)].map((match) => (match[1] || match[2]).trim()));
}

// A quote was read when its words appear in this order in what the web returned; `…` joins parts of one passage.
export function unreadQuotes(quotes, webText) {
  const read = ` ${words(webText).join(' ')} `;
  return quotes.filter((quote) => !quote.split(/…|\.{3}/).map((part) => words(part).join(' ')).filter(Boolean).every((part) => read.includes(` ${part} `)));
}

// A term counts as searched when one real query holds all its words, so a shortened copy of a query still passes.
export function unsearchedTerms(terms, queries) {
  const real = queries.map((query) => new Set(words(query)));
  return terms.filter((term) => words(term).length && !real.some((query) => words(term).every((word) => query.has(word))));
}

export function technologyClaims({ root, planSetId, draftRoot }) {
  const text = ['technology.md', 'data.md'].map((name) => {
    const path = `docs/implementation/${planSetId}/${name}`;
    const file = [draftRoot && join(draftRoot, path), join(root, path)].find((candidate) => candidate && existsSync(candidate));
    return file ? readFileSync(file, 'utf8') : '';
  }).join('\n');
  return { terms: statedSearchTerms(text), quotes: statedQuotes(text) };
}

// -> null (nothing to judge) | { terms, quotes, searched }: what the record does not hold. known: the claims the document already had
// when this writer started.
export function searchRecordCheck({ section, claims, known, transcriptPath }) {
  if (!QUOTING_WRITERS.includes(section) || !known) return null;
  const terms = claims.terms.filter((term) => !known.terms.includes(term));
  const quotes = claims.quotes.filter((quote) => !known.quotes.includes(quote));
  if (!terms.length && !quotes.length) return null;
  const searched = subagentSearches(transcriptPath);
  return searched && { terms: unsearchedTerms(terms, searched), quotes: quotes.length ? unreadQuotes(quotes, subagentWebText(transcriptPath) || '') : [], searched };
}

export function searchSendBack({ terms, quotes, searched }) {
  const list = (items) => items.map((item) => `- "${item}"`).join('\n');
  return [
    'Harness compared the document you wrote with your own web record.',
    quotes.length && `These quotes under 근거 are not in any text your web tool returned:\n${list(quotes)}\nOpen each source by itself, go to the section (find in page or line position) until its text is shown, and copy one original sentence that supports what you state (채우는 방법, 방식, 보장과 한계). If the page does not say it, correct the statement or use a source that does. Opening many pages in one call returns only their first lines.`,
    terms.length && `These search terms are not in your search record:\n${list(terms)}\n${searched.length ? `Your real searches:\n${list(searched.slice(-40))}` : 'Your record holds no web search.'}\nFor each term, either search it now and update the entry with what you find, or replace it with the search you really ran for that entry. Do not keep "공개 수치: 없음" for a product whose figures you never searched.`,
    'Then send your final JSON reply again.',
  ].filter(Boolean).join('\n');
}
