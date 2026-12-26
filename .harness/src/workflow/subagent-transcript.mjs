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

// Shell command strings a subagent ran, in order, from either transcript shape: Claude `tool_use` Bash blocks (input.command)
// and Codex rollout rows (function_call / custom_tool_call whose arguments or input carry cmd/command). Null when unreadable.
export function subagentShellCommands(path) {
  if (typeof path !== 'string' || !path) return null;
  let rows;
  try { rows = readFileSync(path, 'utf8').split('\n').filter(Boolean); } catch { return null; }
  const out = [];
  const fromArgs = (raw) => {
    let v = raw;
    if (typeof v === 'string') { try { v = JSON.parse(v); } catch { return typeof raw === 'string' && raw.trim() ? raw : null; } }
    if (v && typeof v === 'object') { const c = v.cmd ?? v.command; return Array.isArray(c) ? c.join(' ') : typeof c === 'string' ? c : null; }
    return typeof v === 'string' ? v : null;
  };
  for (const line of rows) {
    let row; try { row = JSON.parse(line); } catch { continue; }
    const content = row.message?.content;
    if (Array.isArray(content)) {
      for (const block of content) if (block?.type === 'tool_use' && block.name === 'Bash' && typeof block.input?.command === 'string') out.push(block.input.command);
      continue;
    }
    const p = row.payload && typeof row.payload === 'object' ? row.payload : row;
    if (p.type === 'function_call' || p.type === 'custom_tool_call') {
      const cmd = fromArgs(p.arguments ?? p.input);
      if (cmd) out.push(cmd);
    }
  }
  return out;
}
