import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { sessionOutputPath } from './session-output.mjs';
import { linesSections } from './document-change-map.mjs';

const digest = (value) => createHash('sha256').update(value).digest('hex');
export function normalizeReviewContent(path, content) {
  if (!/^docs\/plans\/[^/]+\/(?!plans\.md$)[^/]+\.md$/.test(path)) return content;
  return Buffer.from(content.toString('utf8').replace(/^(---\r?\n[\s\S]*?\r?\n---\r?\n)/, (frontmatter) => frontmatter.replace(/^status:[ \t]*[^\r\n]*\r?\n/gm, '')));
}

function sections(path, text) {
  const { lines, names } = linesSections(path, text);
  const result = new Map();
  lines.forEach((line, index) => result.set(names[index], result.has(names[index]) ? `${result.get(names[index])}\n${line}` : line));
  return result;
}

// Full input hashes remain the admission and completion gate; this only narrows reviewer reading.
export async function reviewDelta({ root, inputs, previousInputs, readContent = (path) => readFile(resolve(root, path)) }) {
  const changed = [];
  for (const [path, hash] of Object.entries(inputs)) {
    const content = normalizeReviewContent(path, await readContent(path));
    if (digest(content) !== hash) throw new Error(`Review input changed during admission: ${path}`);
    const cache = sessionOutputPath(root, `runtime/reviews/content/${hash}`);
    try { await writeFile(cache, content, { flag: 'wx', mode: 0o600 }); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
    if (!previousInputs || previousInputs[path] === hash) continue;
    let previous;
    try { previous = await readFile(sessionOutputPath(root, `runtime/reviews/content/${previousInputs[path]}`)); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (!previous || digest(previous) !== previousInputs[path]) {
      changed.push({ path, scope: 'full_file', reason: 'Prior content unavailable' });
      continue;
    }
    const before = sections(path, previous.toString('utf8')), after = sections(path, content.toString('utf8'));
    const headings = [...new Set([...before.keys(), ...after.keys()])];
    changed.push({ path, scope: 'sections', sections: headings.filter((heading) => before.get(heading) !== after.get(heading)).map((heading) => ({ heading, before: before.get(heading) ?? null, after: after.get(heading) ?? null })) });
  }
  if (previousInputs) for (const [path, hash] of Object.entries(previousInputs)) if (!(path in inputs)) {
    let prior;
    try { prior = await readFile(sessionOutputPath(root, `runtime/reviews/content/${hash}`)); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    changed.push({ path, scope: 'removed_file', before: prior && digest(prior) === hash ? prior.toString('utf8') : null });
  }
  return { mode: previousInputs ? 'incremental' : 'full', changed };
}
