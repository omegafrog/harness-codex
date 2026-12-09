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
