import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

// Proof that a screen design used the impeccable skill: the wrapper logs its own runs, and the designer names which playbook
// rule shaped which brief text. Code checks that the run and both quotes exist; it does not judge the design.
export const IMPECCABLE_USE = 'impeccable-use.json';
const SKILL = '.harness/internal-skills/frontend-design/vendor/impeccable';
const LOG = '.io/runtime/impeccable-runs.jsonl';
const WORK = ['shape.md', 'new-work.md'];
const MIN_RULE = 20, MIN_QUOTE = 8;
const flat = (text) => String(text ?? '').replace(/\s+/g, ' ').trim();
const read = (path) => { try { return readFileSync(path, 'utf8'); } catch { return null; } };

// Failed runs count too: without network the playbooks still apply and only the engine is missing.
export function recordImpeccableRun(root, { verb, status }) {
  if (!existsSync(join(root, '.io/runtime'))) return;
  try { appendFileSync(join(root, LOG), `${JSON.stringify({ at: new Date().toISOString(), verb, status })}\n`, { mode: 0o600 }); } catch { /* a read-only session has nothing to prove */ }
}

const ranContext = (root, since) => (read(join(root, LOG)) || '').split('\n').some((line) => {
  try { const run = JSON.parse(line); return run.verb === 'context' && run.at >= since; } catch { return false; }
});

export function impeccableProblems({ root, directory, content, previousBrief, since }) {
  const problems = ranContext(root, since) ? [] : ['Impeccable was not used: run `node .harness/scripts/harness-impeccable.mjs context` from the workspace root, then read the playbooks it applies to'];
  const path = join(directory, IMPECCABLE_USE);
  let decisions = null;
  try { decisions = JSON.parse(read(path) ?? 'null')?.decisions; } catch { /* reported below */ }
  if (!Array.isArray(decisions)) return [...problems, `${path} is missing or has no decisions list`];
  const brief = flat(content), before = flat(previousBrief);
  decisions.forEach((item, index) => {
    const name = `decisions[${index}] ${item?.playbook}`;
    const file = /^[a-z0-9.-]+\.md$/i.test(item?.playbook || '') ? read(join(root, SKILL, item.playbook === 'SKILL.md' ? 'SKILL.md' : `reference/${item.playbook}`)) : null;
    const rule = flat(item?.rule_quote), quote = flat(item?.brief_quote);
    if (file === null) problems.push(`${name}: no such playbook`);
    else if (rule.length < MIN_RULE || !flat(file).includes(rule)) problems.push(`${name}: rule_quote is not text of that playbook`);
    else if (quote.length < MIN_QUOTE || !brief.includes(quote)) problems.push(`${name}: brief_quote is not text of the submitted brief`);
    else if (before.includes(quote) && !flat(item.reason)) problems.push(`${name}: this text was already in the previous brief; say in reason why the rule leaves it as it is`);
  });
  if (!decisions.some((item) => WORK.includes(item?.playbook))) problems.push(`no decision from ${WORK.join(' or ')}`);
  if (!decisions.some((item) => /^mode-[a-z]+\.md$/.test(item?.playbook || ''))) problems.push('no decision from the mode playbook (mode-*.md) of these screens');
  return problems;
}
