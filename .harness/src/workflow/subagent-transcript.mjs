import { readFileSync } from 'node:fs';

export function lastAssistantText(path) {
  if (typeof path !== 'string' || !path) return '';
  try {
    const rows = readFileSync(path, 'utf8').split('\n').filter(Boolean);
    for (let i = rows.length - 1; i >= 0; i -= 1) {
      const row = JSON.parse(rows[i]);
      const content = row.message?.role === 'assistant' ? row.message.content : null;
      const text = typeof content === 'string' ? content : Array.isArray(content) ? content.filter((block) => block?.type === 'text').map((block) => block.text).join('\n') : '';
      if (text.trim()) return text;
    }
  } catch { /* an unreadable transcript is the same as no message */ }
  return '';
}

// A background worker hands its result back through the SubagentHandback tool and ends its turn without a text message.
export function lastHandbackMessage(path) {
  if (typeof path !== 'string' || !path) return '';
  try {
    const rows = readFileSync(path, 'utf8').split('\n').filter(Boolean);
    for (let i = rows.length - 1; i >= 0; i -= 1) {
      const content = JSON.parse(rows[i]).message?.content;
      const call = Array.isArray(content) ? content.findLast((block) => block?.type === 'tool_use' && block.name === 'SubagentHandback') : null;
      if (call) return typeof call.input?.message === 'string' ? call.input.message : '';
    }
  } catch { /* an unreadable transcript is the same as no message */ }
  return '';
}

// Provider output formats that mark a tool output cut short: Codex "truncated output (original token count: N)" / "N tokens truncated",
// Claude's large-output persistence. Structural markers of the provider format, not a reading of meaning.
const TRUNCATION_MARKERS = [/truncated output \(original token count:/, /\d+\s+tokens truncated/, /<persisted-output>/, /Output too large \(/];
const outputText = (v) => typeof v === 'string' ? v : Array.isArray(v) ? v.map((b) => (typeof b === 'string' ? b : b?.text ?? '')).join('\n') : '';
const isTruncated = (v) => { const t = outputText(v); return TRUNCATION_MARKERS.some((re) => re.test(t)); };

// Every shell call in order as {command, truncated}: a Codex code-mode call is one command string; truncated is true when the
// matching output (same call_id / tool_use_id) carries a provider truncation marker. Null when unreadable.
export function subagentShellCalls(path) {
  if (typeof path !== 'string' || !path) return null;
  let rows;
  try { rows = readFileSync(path, 'utf8').split('\n').filter(Boolean); } catch { return null; }
  const out = [];
  const byId = new Map();
  const fromArgs = (raw) => {
    let v = raw;
    if (typeof v === 'string') { try { v = JSON.parse(v); } catch { return typeof raw === 'string' && raw.trim() ? raw : null; } }
    if (v && typeof v === 'object') { const c = v.cmd ?? v.command; return Array.isArray(c) ? c.join(' ') : typeof c === 'string' ? c : null; }
    return typeof v === 'string' ? v : null;
  };
  const add = (id, command) => { const call = { command, truncated: false }; out.push(call); if (id) byId.set(id, call); };
  for (const line of rows) {
    let row; try { row = JSON.parse(line); } catch { continue; }
    const content = row.message?.content;
    if (Array.isArray(content)) {
      for (const block of content) {
        if (block?.type === 'tool_use' && block.name === 'Bash' && typeof block.input?.command === 'string') add(block.id, block.input.command);
        else if (block?.type === 'tool_result' && byId.has(block.tool_use_id) && isTruncated(block.content)) byId.get(block.tool_use_id).truncated = true;
      }
      continue;
    }
    const p = row.payload && typeof row.payload === 'object' ? row.payload : row;
    if (p.type === 'function_call' || p.type === 'custom_tool_call') {
      const cmd = fromArgs(p.arguments ?? p.input);
      if (cmd) add(p.call_id, cmd);
    } else if ((p.type === 'function_call_output' || p.type === 'custom_tool_call_output') && byId.has(p.call_id) && isTruncated(p.output)) byId.get(p.call_id).truncated = true;
  }
  return out;
}

export function subagentShellCommands(path) {
  return subagentShellCalls(path)?.map((c) => c.command) ?? null;
}

// Every web search query in order: Claude's WebSearch tool call, Codex's completed web search item. Null when unreadable.
export function subagentSearches(path) {
  if (typeof path !== 'string' || !path) return null;
  let rows;
  try { rows = readFileSync(path, 'utf8').split('\n').filter(Boolean); } catch { return null; }
  const out = new Set();
  const add = (value) => { if (typeof value === 'string' && value.trim()) out.add(value.trim()); };
  for (const line of rows) {
    let row; try { row = JSON.parse(line); } catch { continue; }
    const content = row.message?.content;
    if (Array.isArray(content)) {
      for (const block of content) if (block?.type === 'tool_use' && block.name === 'WebSearch') add(block.input?.query);
      continue;
    }
    const p = row.payload && typeof row.payload === 'object' ? row.payload : row;
    const item = p.item && typeof p.item === 'object' ? p.item : p;
    if (item.kind !== 'web.search' && !/^web_?search/i.test(item.type || '')) continue;
    for (const query of [item.action?.query, ...(Array.isArray(item.action?.queries) ? item.action.queries : [])]) add(query);
    if (!item.action) add(item.query);
  }
  return [...out];
}

// The text web searches and opened pages returned to the agent: Claude's WebSearch/WebFetch results, the output of a Codex call that
// used its web tool. Output of other tools is left out, since it can hold the agent's own document. Null when unreadable.
export function subagentWebText(path) {
  if (typeof path !== 'string' || !path) return null;
  let rows;
  try { rows = readFileSync(path, 'utf8').split('\n').filter(Boolean); } catch { return null; }
  const calls = new Set();
  const out = [];
  for (const line of rows) {
    let row; try { row = JSON.parse(line); } catch { continue; }
    const content = row.message?.content;
    if (Array.isArray(content)) {
      for (const block of content) {
        if (block?.type === 'tool_use' && ['WebSearch', 'WebFetch'].includes(block.name)) calls.add(block.id);
        else if (block?.type === 'tool_result' && calls.has(block.tool_use_id)) out.push(outputText(block.content));
      }
      continue;
    }
    const p = row.payload && typeof row.payload === 'object' ? row.payload : row;
    if (['function_call', 'custom_tool_call'].includes(p.type) && /\bweb__run\b/.test(`${p.name} ${p.arguments ?? p.input}`)) calls.add(p.call_id);
    else if (['function_call_output', 'custom_tool_call_output'].includes(p.type) && calls.has(p.call_id)) out.push(outputText(p.output));
  }
  // Codex numbers page lines (`L12:`), marks links (`【3†text】`) and returns the page as escaped JSON text.
  return out.join('\n').replace(/\\n/g, '\n').replace(/\\"/g, '"').replace(/^\s*L\d+:/gm, ' ').replace(/【\d+†([^】†]*)[^】]*】/g, '$1');
}
