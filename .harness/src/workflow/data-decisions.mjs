// The decisions of data.md `## 데이터 아키텍처`: one `### <problem>: <approach>` each, with top-level bullets as fields.
import { withoutFences } from './plan-set-structure.mjs';

// -> [{ name, fields: { 대상, 방식, … }, blocks: { 대상: [lines], … } }]
export function dataDecisions(data) {
  const out = [];
  let inside = false, field = null;
  for (const line of withoutFences(data || '').split('\n')) {
    if (/^##?[ \t]/.test(line)) { inside = /^##[ \t]+데이터 아키텍처[ \t]*$/.test(line); field = null; continue; }
    if (!inside) continue;
    const heading = /^###[ \t]+(.+?)[ \t]*$/.exec(line)?.[1];
    if (heading) { out.push({ name: heading, fields: {}, blocks: {} }); field = null; continue; }
    const decision = out.at(-1);
    if (!decision || !line.trim()) continue;
    const top = /^[-*][ \t]+\**([^:：*]+)\**[ \t]*[:：]\**(.*)$/.exec(line);
    if (top) { field = top[1].trim(); decision.fields[field] = top[2].trim(); decision.blocks[field] = [line]; }
    else if (field) { decision.fields[field] = `${decision.fields[field]} ${line.trim()}`.trim(); decision.blocks[field].push(line); }
  }
  return out;
}

// What the implementer of a ticket needs of a decision; sources and alternatives stay in data.md.
export const decisionLines = ({ blocks }) => ['대상', '필요한 이유', '방식', '보장과 한계'].flatMap((field) => blocks[field] ?? []);
