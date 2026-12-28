// Deterministic comparison of a method declared in more than one design document. Only declarations that parse completely
// are compared; everything else is left to the contract reviewer and never blocks.
const DOCS = ['tactical-design.md', 'data.md', 'api.md'];
const decode = (s) => s.replaceAll('`', '').replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&').replaceAll('\\|', '\u0001');
function splitTop(text, re) {
  const out = []; let depth = 0; let from = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '(' || c === '<' || c === '{') depth++;
    else if (c === ')' || c === '}' || (c === '>' && text[i - 1] !== '-')) depth--;
    else if (depth === 0) {
      re.lastIndex = i; const m = re.exec(text);
      if (m) { out.push(text.slice(from, i)); i += m[0].length - 1; from = i + 1; }
    }
  }
  out.push(text.slice(from));
  return out.map((s) => s.trim());
}
// A type is a capitalised or primitive identifier with optional generics, field list, `?`, `[]` or `목록`. Field lists are not compared.
function parseType(text) {
  let s = text.trim().replace(/\s+/g, ' ');
  let suffix = '';
  const tail = /(\s?목록|\?|\[\])$/;
  for (let m; (m = tail.exec(s));) { suffix = m[0].trim() + suffix; s = s.slice(0, m.index); }
  const head = /^([A-Z][A-Za-z0-9_.]*|void|int|long|boolean|double|float|byte\[\]|byte|char|short)/.exec(s);
  if (!head) return null;
  let rest = s.slice(head[0].length).trim(); let generics = '';
  if (rest.startsWith('<') && rest.includes('>')) {
    const end = rest.lastIndexOf('>');
    const args = splitTop(rest.slice(1, end), /,/y).map((a) => parseType(a));
    if (args.some((a) => a === null)) return null;
    generics = `<${args.join(',')}>`; rest = rest.slice(end + 1).trim();
  }
  if (rest && !(rest.startsWith('(') && rest.endsWith(')'))) return null;
  return head[0] + generics + suffix;
}
function parseParams(text) {
  if (!text.trim()) return [];
  const out = splitTop(text, /,/y).map((p) => {
    const m = /^([a-z][A-Za-z0-9_]*)\s*:\s*(.+)$/.exec(p); const type = m && parseType(m[2]);
    return type ? `${m[1]}: ${type}` : null;
  });
  return out.some((p) => p === null) ? null : out;
}
function parseReturns(text) {
  // A single wrapper listing alternatives, such as Result(A 또는 B), may only be another notation of the alternatives.
  if (splitTop(text, /\s+또는\s+|\s*[·,|\u0001]\s*/y).length === 1 && /\(.*(또는|\||\u0001).*\)/.test(text)) return null;
  const parts = splitTop(text.replace(/[.\s]+$/, ''), /\s+또는\s+|\s*[·,|\u0001]\s*/y).map(parseType);
  return parts.length && parts.every(Boolean) ? [...new Set(parts)].sort() : null;
}
export function signaturesOf(markdown) {
  const out = [];
  String(markdown).split('\n').forEach((raw, index) => {
    const line = decode(raw);
    const cells = line.trimStart().startsWith('|') ? line.split('|').map((c) => c.trim()) : [line];
    let rowOwner = null;
    for (const cell of cells) {
      if (/^[A-Z][a-z0-9]+[A-Z][A-Za-z0-9]*$/.test(cell)) { rowOwner = cell; continue; }
      for (const segment of cell.split(/;|<br\s*\/?>|<\/?li>|<\/?ul>/)) {
        // The declaration must be the whole segment: a call inside prose is not a declaration.
        const m = /^\s*(?:[-*]\s+)?(?:([A-Z][A-Za-z0-9]*)\.)?([a-z][A-Za-z0-9]*)\((.*)$/.exec(segment);
        if (!m) continue;
        const owner = m[1] || rowOwner; if (!owner) continue;
        let depth = 1; let end = -1;
        for (let i = 0; i < m[3].length; i++) { if (m[3][i] === '(') depth++; else if (m[3][i] === ')' && --depth === 0) { end = i; break; } }
        if (end < 0) continue;
        const arrow = /^\s*(?:→|->)\s*(.+)$/.exec(m[3].slice(end + 1));
        if (!arrow) continue;
        const params = parseParams(m[3].slice(0, end));
        const returns = parseReturns(arrow[1]);
        if (params || returns) out.push({ key: `${owner}.${m[2]}`, params, returns, line: index + 1, text: segment.trim().replaceAll('\u0001', '|') });
      }
    }
  });
  return out;
}
// texts: { repo path -> markdown }. Every cross-document mismatch at once.
export function signatureMismatches(texts) {
  const byKey = new Map();
  for (const [path, text] of Object.entries(texts)) {
    if (!DOCS.includes(path.split('/').at(-1))) continue;
    for (const s of signaturesOf(text)) byKey.set(s.key, [...(byKey.get(s.key) || []), { ...s, path }]);
  }
  const out = [];
  for (const [key, all] of byKey) {
    const paths = [...new Set(all.map((s) => s.path))];
    for (const kind of ['params', 'returns']) {
      for (let a = 0; a < paths.length; a++) for (let b = a + 1; b < paths.length; b++) {
        const of = (p) => all.filter((s) => s.path === p && s[kind]);
        let left = of(paths[a]); const right = of(paths[b]);
        if (!left.length || !right.length) continue;
        // Overloads: with several parameter lists on a side, only declarations of equal arity are the same method.
        const overloaded = [left, right].some((side) => new Set(side.map((s) => JSON.stringify(s.params))).size > 1);
        for (const r of right) {
          const peers = overloaded ? left.filter((l) => l.params && r.params && l.params.length === r.params.length) : left;
          if (!peers.length || peers.some((l) => JSON.stringify(l[kind]) === JSON.stringify(r[kind]))) continue;
          const l = peers[0];
          out.push({ method: key, kind, left: { path: l.path, line: l.line, text: l.text }, right: { path: r.path, line: r.line, text: r.text } });
        }
      }
    }
  }
  return out;
}
export function signatureMessage(mismatches) {
  return `Design documents declare different signatures for the same method. Fix all of them in one pass before any contract reviewer starts:\n${mismatches.map((m) => `- ${m.method} (${m.kind}): ${m.left.path}:${m.left.line} "${m.left.text}" vs ${m.right.path}:${m.right.line} "${m.right.text}"`).join('\n')}`;
}
