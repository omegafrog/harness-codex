// Per-id digest of the design lines a reviewer's verdict on that id depends on, so an unchanged id keeps its earlier ok
// when unrelated parts of the documents change. Pure over strings.
const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const wordRe = (needle) => new RegExp(`(?<![A-Za-z0-9_-])${escape(needle)}(?![A-Za-z0-9_-])`);
const SEPARATOR = /^\s*\|[\s:|-]+\|?\s*$/;

// The header row and separator of the markdown table that contains line `index`.
function tableHeader(lines, index) {
  if (!lines[index].trimStart().startsWith('|')) return [];
  let top = index;
  while (top > 0 && lines[top - 1].trimStart().startsWith('|')) top--;
  return SEPARATOR.test(lines[top + 1] || '') ? [top, top + 1] : [top];
}

// ids: required ids and requirement ids to digest. needles: every id or symbol name whose mention on a line links it to another id.
// documents: { path: text }. facts: { id: [symbol facts] }. unchangeable: ids of unchanged sections.
// Lines holding the id and the table headers of those lines, plus (one hop) lines holding any needle of `links` that appears on them.
// links: default every needle. tactical-contract-review passes none, so editing one row does not re-review its requirement's
// other rows. A caller row that names the id is an own line anyway; a callee row's own change re-reviews the callee, whose
// reviewer checks its callers through caller_locations (C-CALL). A requirement id keeps every line citing it for its trace.
export function idDigests({ ids, documents, needles = [], links = null, facts = {}, unchangeable = [], hash }) {
  const entries = Object.entries(documents).map(([path, text]) => ({ path, lines: String(text ?? '').split('\n').map((l) => l.trimEnd()) }));
  const needleList = [...new Set([...needles, ...ids])].map((needle) => ({ needle, re: wordRe(needle) }));
  const lineSets = new Map(); // needle -> per document Set of line indexes
  const linesOf = (needle) => {
    if (!lineSets.has(needle.needle)) lineSets.set(needle.needle, entries.map(({ lines }) => new Set(lines.flatMap((line, i) => needle.re.test(line) ? [i] : []))));
    return lineSets.get(needle.needle);
  };
  const frozen = new Set(unchangeable);
  const linkSet = links ? new Set(links) : null;
  const out = {};
  for (const id of ids) {
    const own = needleList.find((n) => n.needle === id) || { needle: id, re: wordRe(id) };
    const ownLines = linesOf(own);
    const docs = {};
    entries.forEach(({ path, lines }, d) => {
      if (!ownLines[d].size) return;
      const picked = new Set(ownLines[d]);
      const linked = new Set();
      for (const i of ownLines[d]) for (const other of needleList) if (other !== own && (!linkSet || linkSet.has(other.needle)) && other.re.test(lines[i])) linked.add(other);
      for (const other of linked) for (const i of linesOf(other)[d]) picked.add(i);
      const header = new Set();
      for (const i of ownLines[d]) for (const h of tableHeader(lines, i)) header.add(h);
      docs[path] = { lines: [...new Set([...picked].map((i) => lines[i]))].sort(), header: [...header].sort((a, b) => a - b).map((i) => lines[i]) };
    });
    out[id] = hash(JSON.stringify({ docs, facts: facts[id] || [], unchangeable: frozen.has(id) })).slice(0, 24);
  }
  return out;
}

export function idInputDigest({ id, documents, needles = [], facts = [], unchangeable = false, hash }) {
  return idDigests({ ids: [id], documents, needles, facts: { [id]: facts }, unchangeable: unchangeable ? [id] : [], hash })[id];
}
