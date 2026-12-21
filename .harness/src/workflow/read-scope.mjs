// Best-effort read scope for a tactical-code ticket, derived from its bounded context and git history.
// Guidance only: every failure yields null (no read_scope).
import { execFile } from 'node:child_process';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
const SIZE_CAP = 2500, IDS_CAP = 60, TICKET_CAP = 12;
const SKIP_TOP = new Set(['docs', '.harness', '.io', '.codex', '.github', '.git']);
export const READ_SCOPE_RULE = 'Search and read inside own_modules. For contract_modules open only the public contract the ticket names. Anything else needs a reason: list each out-of-scope path you opened and why in result.summary. Broad repo-wide searches (rg over the whole repo, listing src/) are out of scope unless scoped to these modules.';
const DOCS_NOTE = 'Read only the requirements/tactical-design/api/data blocks that mention these ids (rg the id, then read around it).';

const git = async (root, args) => (await run('git', args, { cwd: root, maxBuffer: 16 * 1024 * 1024 })).stdout;
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function section(text, name) {
  const m = new RegExp(`^##\\s+${esc(name)}[^\\n]*\\n([\\s\\S]*?)(?=^##\\s|(?![\\s\\S]))`, 'm').exec(text);
  return m ? m[1] : '';
}
function boundedContext(text) {
  const body = section(text, '대상');
  for (const line of body.split('\n')) {
    const cells = line.split('|').map((c) => c.trim());
    if (cells.length >= 3 && cells[1].replace(/\s/g, '') === '컨텍스트(BC)') return cells[2].replace(/[`*]/g, '').trim() || null;
  }
  return null;
}
const named = (text, mod) => new RegExp(`(?<![\\w-])${esc(mod)}(?![\\w-])`).test(text);

async function moduleRoots(root) {
  let out = (await git(root, ['ls-tree', '-d', '--name-only', 'HEAD', 'src/'])).split('\n').filter(Boolean);
  if (!out.length) out = (await git(root, ['ls-tree', '-d', '--name-only', 'HEAD'])).split('\n').filter((d) => d && !SKIP_TOP.has(d));
  return out.map((d) => d.replace(/\/$/, ''));
}
export const TICKET_SCOPE_RULE = 'Search and read inside own_modules (paths or directories). For contract_modules open only the listed contract files. Anything else needs a reason: list each out-of-scope path you opened and why in result.summary. Broad repo-wide searches are out of scope unless scoped to these paths.';
const ID_RE = /\b(?:BIZ|INV|EX|AC|AS)-\d+\b/g;

function declaredSection(text) {
  const m = /^##[ \t]+읽기 범위[^\n]*\n([\s\S]*?)(?=^##[ \t]|(?![\s\S]))/m.exec(text);
  if (!m) return null;
  const out = { own: [], contract: [], ids: null };
  for (const line of m[1].split('\n')) {
    const b = /^\s*[-*]\s*(?:\*\*)?\s*(소유|계약|문서)\s*(?:\*\*)?\s*[:：]\s*(?:\*\*)?\s*(.*)$/.exec(line);
    if (!b) continue;
    if (b[1] === '문서') { out.ids = [...new Set([...(out.ids || []), ...(b[2].match(ID_RE) || [])])]; continue; }
    const tick = [...b[2].matchAll(/`([^`]+)`/g)].map((x) => x[1]);
    const toks = (tick.length ? tick : [b[2]]).flatMap(splitPaths);
    const list = b[1] === '소유' ? out.own : out.contract;
    for (const t of toks) { const p = normPath(t); if (p && !list.includes(p)) list.push(p); }
  }
  return out;
}
// One declaration may hold several paths and a brace group: `src/a/{x,y}; src/b` is src/a/x, src/a/y and src/b.
function splitPaths(text) {
  return text.split(/[;,](?![^{}]*\})/).flatMap((part) => {
    const m = /^([^{}]*)\{([^{}]*)\}([^{}]*)$/.exec(part.trim());
    return m ? m[2].split(',').map((option) => `${m[1]}${option.trim()}${m[3]}`) : [part];
  });
}
function normPath(raw) {
  let p = raw.trim();
  if (!p || p.includes('\\') || p.startsWith('/') || /^[A-Za-z]:/.test(p)) return null;
  p = p.replace(/^(\.\/)+/, '').replace(/\/+$/, '');
  if (!p || p === '.' || p.split('/').some((seg) => seg === '..' || seg === '')) return null;
  return p;
}
async function existsAtHead(root, path) {
  try { await git(root, ['cat-file', '-e', `HEAD:${path}`]); return true; } catch { return false; }
}
async function verify(root, paths, dropped) {
  const kept = [];
  for (const p of paths) {
    const parent = p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : null;
    if (await existsAtHead(root, p) || (parent === null) || await existsAtHead(root, parent)) kept.push(p);
    else dropped.push(p);
  }
  return kept;
}
function cap(scope) {
  if (Buffer.byteLength(JSON.stringify(scope)) > SIZE_CAP) {
    while (scope.docs.ids.length && Buffer.byteLength(JSON.stringify(scope)) > SIZE_CAP) scope.docs.ids.pop();
    while (scope.contract_modules.length && Buffer.byteLength(JSON.stringify(scope)) > SIZE_CAP) scope.contract_modules.pop();
  }
  return scope;
}
const baseName = (m) => m.split('/').pop();
const mentions = (text, mod) => named(text, mod) || named(text, baseName(mod));

export async function readScope({ root, planSetId, planId }) {
  try {
    const dir = join(root, 'docs', 'plans', planSetId);
    const ticket = await readFile(join(dir, `${planId}.md`), 'utf8');
    const bc = boundedContext(ticket);
    const decl = declaredSection(ticket);
    if (decl && decl.own.length) {
      const dropped = [];
      const own = await verify(root, decl.own, dropped);
      const contract = await verify(root, decl.contract, dropped);
      if (own.length) {
        const ids = (decl.ids ?? ticket.match(ID_RE) ?? []);
        const scope = { source: 'ticket', bounded_context: bc, own_modules: own, contract_modules: contract, docs: { ids: [...new Set(ids)].sort().slice(0, IDS_CAP), note: DOCS_NOTE }, rule: TICKET_SCOPE_RULE };
        if (dropped.length) scope.unverified_paths = dropped.slice(0, 10);
        return cap(scope);
      }
    }
    if (!bc) return null;
    const ids = [...new Set(ticket.match(/\b(?:BIZ|INV|EX|AC|AS)-\d+\b/g) || [])].sort().slice(0, IDS_CAP);
    const modules = await moduleRoots(root);
    if (!modules.length) return null;
    const byLen = [...modules].sort((a, b) => b.length - a.length);

    const same = [planId];
    for (const f of (await readdir(dir)).filter((n) => n.endsWith('.md')).sort()) {
      const id = f.slice(0, -3);
      if (id === planId) continue;
      try { if (boundedContext(await readFile(join(dir, f), 'utf8')) === bc) same.push(id); } catch { /* skip */ }
    }
    const own = new Set();
    for (const id of same.slice(0, TICKET_CAP)) {
      try {
        const out = await git(root, ['log', '--name-only', '--format=', '-E', `--grep=^tactical-code: ${esc(planSetId)}/${esc(id)}([^A-Za-z0-9_-]|$)`]);
        for (const p of out.split('\n').filter(Boolean)) {
          const m = byLen.find((r) => p === r || p.startsWith(`${r}/`));
          if (m) own.add(m);
        }
      } catch { /* skip */ }
    }
    const reg = section(ticket, '모듈·API 등록');
    for (const m of modules) if (mentions(reg, m)) own.add(m);
    const boundary = `${section(ticket, '컨텍스트 경계')}\n${section(ticket, '의존한 결정')}`;
    const contract = modules.filter((m) => !own.has(m) && mentions(boundary, m));
    if (!own.size && !contract.length) return null;
    const scope = { source: 'derived', bounded_context: bc, own_modules: [...own].sort(), contract_modules: contract.sort(), docs: { ids, note: DOCS_NOTE }, rule: READ_SCOPE_RULE };
    if (Buffer.byteLength(JSON.stringify(scope)) > SIZE_CAP) {
      while (scope.docs.ids.length && Buffer.byteLength(JSON.stringify(scope)) > SIZE_CAP) scope.docs.ids.pop();
      while (scope.contract_modules.length && Buffer.byteLength(JSON.stringify(scope)) > SIZE_CAP) scope.contract_modules.pop();
    }
    return scope;
  } catch { return null; }
}
