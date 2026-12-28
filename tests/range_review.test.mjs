import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { BUNDLE_MAX_BYTES, READ_CHUNK_BYTES, readChunks, buildBundlesFromText, readCoverage, coverageSendBack, rangeCoverageOf, rangeAssignmentText, checkRangeReview, rangeGateState } from '../.harness/src/workflow/range-review.mjs';

const texts = () => ({
  'docs/tactical-design.md': '# T\n## BC Order\n### 도메인 모델\nOrderAggregate AS-1 BIZ-01\n### Application Service\nPlaceOrderService AS-2\n## BC Pay\n### Application Service\nPayPort AS-3\n## 연결\nlink text\n',
  'docs/data.md': '# D\n### BC Order\norder table\n### BC Pay\npay table\n### Misc\nmisc\n',
  'docs/api.md': '# A\n| name | v |\n|---|---|\n| PayPort | x |\n| Other | y |\n',
  'docs/requirements.md': '# R\n### BIZ-01\nbiz one\n### BIZ-02\nbiz two\n',
});

const body = (b) => b.text.split('\n').slice(b.toc_lines).join('\n');

test('BC bundle holds its AS and interface subsections and the data BC subsection; api goes to a remaining bundle', () => {
  const bundles = buildBundlesFromText(texts());
  const pay = bundles.find((b) => b.label === 'BC Pay');
  assert.ok(body(pay).includes('## BC Pay') && body(pay).includes('PayPort AS-3') && body(pay).includes('pay table'));
  const order = bundles.find((b) => b.label === 'BC Order');
  assert.ok(body(order).includes('PlaceOrderService') && body(order).includes('order table') && !body(order).includes('OrderAggregate'));
  const api = bundles.find((b) => body(b).includes('| PayPort | x |'));
  assert.ok(api && !api.label.startsWith('BC '));
  assert.ok(!bundles.some((b) => body(b).includes('biz one') || body(b).includes('OrderAggregate')), 'requirements and domain-model sections are not bundled');
  assert.deepEqual(bundles[0].reference, ['docs/requirements.md']);
  assert.ok(bundles.every((b) => b.excerpts.length && b.digest && b.bytes > 0));
  assert.equal(JSON.stringify(buildBundlesFromText(texts()).map((b) => b.digest)), JSON.stringify(bundles.map((b) => b.digest)));
});

test('every bundle starts with a table of contents of the design documents', () => {
  const [b] = buildBundlesFromText(texts());
  const head = b.text.split('\n').slice(0, b.toc_lines);
  assert.ok(head.some((l) => /^docs\/data\.md L\d+-\d+ [\d.]+KB ### BC Order$/.test(l)));
  assert.ok(head.some((l) => /^docs\/requirements\.md L\d+-\d+ [\d.]+KB ### BIZ-01$/.test(l)));
  assert.ok(head.some((l) => l.startsWith('Other documents: open only the line ranges you need')));
  assert.ok(b.text.split('\n')[b.toc_lines].startsWith('=== '));
});

test('no source line of the bundled documents appears in two bundles', () => {
  const t = texts();
  const bundles = buildBundlesFromText(t);
  const seen = new Map();
  for (const b of bundles) for (const e of b.excerpts) for (let l = e.from; l <= e.to; l += 1) { const k = `${e.path}:${l}`; seen.set(k, (seen.get(k) || 0) + 1); }
  assert.ok([...seen.values()].every((n) => n === 1));
  for (const path of ['docs/tactical-design.md', 'docs/data.md', 'docs/api.md']) {
    t[path].split('\n').forEach((line, i) => {
      if (!line.trim() || /OrderAggregate|^### 도메인 모델$/.test(line)) return;
      assert.ok(seen.has(`${path}:${i + 1}`), `${path}:${i + 1} ${line} is bundled`);
    });
  }
});

test('a bundle over the cap splits at ### boundaries, else rows, never mid-line', () => {
  const pad = 'x'.repeat(1000);
  const sec = (n) => `### S${n}\n${Array.from({ length: 40 }, (_, i) => `row ${n}.${i} ${pad}`).join('\n')}`;
  const bundles = buildBundlesFromText({ 'docs/api.md': `# A\n## G\n${[1, 2, 3, 4, 5].map(sec).join('\n')}\n` });
  assert.ok(bundles.length >= 2 && bundles.every((b) => !b.oversize && b.bytes <= BUNDLE_MAX_BYTES));
  for (const b of bundles) assert.ok(body(b).split('\n').filter((l) => l.startsWith('=== ')).every((l) => /\((A|G|S\d)\)$/.test(l)), 'cuts fall on heading units');
  const rows = Array.from({ length: 300 }, (_, i) => `| r${i} | ${pad} |`).join('\n');
  const big = buildBundlesFromText({ 'docs/api.md': `# A\n## G\n| a | b |\n|---|---|\n${rows}\n` });
  assert.ok(big.length >= 2 && big.every((b) => b.bytes <= BUNDLE_MAX_BYTES));
  assert.equal(big.flatMap((b) => body(b).split('\n')).filter((l) => /^\| r\d+ \|/.test(l)).length, 300);
  const huge = buildBundlesFromText({ 'docs/api.md': `# A\n## G\n${'y'.repeat(BUNDLE_MAX_BYTES + 10)}\n` });
  assert.ok(huge.some((b) => b.oversize));
});

test('assignment text names the bundle file and has no id ledger fields', async () => {
  const [b] = buildBundlesFromText(texts());
  b.path = '/x/review-bundles/1.md';
  const text = await rangeAssignmentText({ root: process.cwd(), bundle: b, count: 3 });
  assert.match(text, /review-bundles\/1\.md/);
  assert.doesNotMatch(text, /required_ids|caller_locations|"checked"/);
});

test('coverage from Codex-style and Claude-style transcripts', () => {
  const p = '/x/review-bundles/1.md';
  assert.deepEqual(readCoverage({ commands: [`cat ${p}`], bundlePath: p, total: 50 }).gaps, []);
  const part = readCoverage({ commands: [`sed -n '1,20p' ${p}`, `sed -n '31,50p' ${p}`], bundlePath: p, total: 50 });
  assert.deepEqual(part.gaps, [[21, 30]]);
  assert.match(coverageSendBack({ gaps: part.gaps, bundlePath: p }), /you have not read lines 21-30 of \/x\/review-bundles\/1\.md\. Read them and reply again with the complete JSON object\./);
  const py = readCoverage({ commands: [`python3 -c "open('${p}')"`], bundlePath: p, total: 50 });
  assert.equal(py.unmeasured, true); assert.deepEqual(py.gaps, []);
  assert.deepEqual(readCoverage({ commands: [`head -n 10 ${p}`, `tail -n +11 ${p}`], bundlePath: p, total: 50 }).gaps, []);
  assert.deepEqual(readCoverage({ commands: [`sed -n '6,50p' ${p}`], bundlePath: p, total: 50, tocLines: 5 }).gaps, []);
  assert.deepEqual(readCoverage({ commands: [`sed -n '6,40p' ${p}`], bundlePath: p, total: 50, tocLines: 5 }).gaps, [[41, 50]]);
  assert.equal(readCoverage({ commands: null, bundlePath: p, total: 5 }).unknown, true);
  const dir = mkdtempSync(join(tmpdir(), 'rr-'));
  const claude = join(dir, 'c.jsonl'); const codex = join(dir, 'x.jsonl');
  writeFileSync(claude, `${JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: `cat ${p}` } }] } })}\n`);
  writeFileSync(codex, `${JSON.stringify({ type: 'response_item', payload: { type: 'function_call', name: 'shell', arguments: JSON.stringify({ cmd: `sed -n '1,10p' ${p}` }) } })}\n`);
  assert.deepEqual(rangeCoverageOf({ transcriptPath: claude, bundlePath: p, total: 9 }).gaps, []);
  assert.deepEqual(rangeCoverageOf({ transcriptPath: codex, bundlePath: p, total: 20 }).gaps, [[11, 20]]);
});

test('gate: missing bundle listed, blocking finding gives revise, carried by digest', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rr-root-'));
  writeFileSync(join(root, 'a.md'), 'x\n');
  const bundles = buildBundlesFromText(texts()).slice(0, 2);
  const ev = (b, id, result) => [
    { event: 'SubagentStart', agent_id: id, agent_type: 'tactical_contract_reviewer', session_id: 's', contract_snapshot: 'c', range_bundle_digest: b.digest },
    { event: 'SubagentStop', agent_id: id, agent_type: 'tactical_contract_reviewer', session_id: 's', contract_snapshot: 'c', provenance_verified: true, result: JSON.stringify(result) },
  ];
  const finding = { category: 'blocking', owner_stage: 'interface', summary: 's', evidence: 'a.md:1', rationale: 'r' };
  const events = ev(bundles[0], 'a1', { verdict: 'revise', findings: [finding] });
  const state = await rangeGateState({ root, planSetId: 'p', executionId: 'e', bundles, events });
  assert.deepEqual(state.missing, [bundles[1].k]);
  assert.equal(state.blocking.length, 1);
  assert.equal(state.review.verdict, 'revise');
  const again = await rangeGateState({ root, planSetId: 'p', executionId: 'e2', bundles, events: [] });
  assert.deepEqual(again.carried, []);
  assert.deepEqual(again.missing, bundles.map((b) => b.k));
  const bad = checkRangeReview({ root, start: events[0], stop: { ...events[1], result: JSON.stringify({ verdict: 'revise', findings: [{ ...finding, evidence: 'nope.md:1' }] }) } });
  assert.ok(bad.problem);
});

test('truncated read output covers nothing and the send-back names smaller ranges', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rr-'));
  const bundle = join(dir, 'review-bundles', '1.md');
  mkdirSync(join(dir, 'review-bundles'));
  writeFileSync(bundle, `${Array.from({ length: 40 }, (_, i) => `${i}${'k'.repeat(2000)}`).join('\n')}\n`);
  const row = (payload) => JSON.stringify({ type: 'response_item', payload });
  const call = (id, cmd) => row({ type: 'function_call', call_id: id, name: 'shell', arguments: JSON.stringify({ cmd }) });
  const out = (id, output) => row({ type: 'function_call_output', call_id: id, output });
  const codex = (marker) => {
    const f = join(dir, `x${marker ? 1 : 0}.jsonl`);
    writeFileSync(f, [call('a', `sed -n '1,20p' ${bundle}`), out('a', marker ? [{ type: 'input_text', text: 'Warning: truncated output (original token count: 27076)\n…17076 tokens truncated…' }] : 'ok'), call('b', `sed -n '21,40p' ${bundle}`), out('b', 'ok')].join('\n'));
    return f;
  };
  assert.deepEqual(rangeCoverageOf({ transcriptPath: codex(false), bundlePath: bundle, total: 40 }).gaps, []);
  const cut = rangeCoverageOf({ transcriptPath: codex(true), bundlePath: bundle, total: 40 });
  assert.deepEqual(cut.gaps, [[1, 20]]);
  assert.equal(cut.truncated, true);
  const msg = coverageSendBack({ gaps: cut.gaps, bundlePath: bundle, chunks: cut.chunks, truncated: cut.truncated });
  assert.match(msg, /cut off by the tool/);
  assert.match(msg, /1-6, 7-12/);
  const claude = join(dir, 'c.jsonl');
  writeFileSync(claude, [JSON.stringify({ message: { content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: `cat ${bundle}` } }] } }), JSON.stringify({ message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: '<persisted-output>\nOutput too large (90KB).' }] } })].join('\n'));
  assert.equal(rangeCoverageOf({ transcriptPath: claude, bundlePath: bundle, total: 40 }).gaps.length, 1);
});

test('read chunks are contiguous and bounded except single long lines', () => {
  const lines = [...Array.from({ length: 200 }, (_, i) => `row ${i} ${'x'.repeat(i * 7)}`), 'y'.repeat(READ_CHUNK_BYTES * 2), 'tail'];
  const chunks = readChunks(`${lines.join('\n')}\n`);
  assert.equal(chunks[0][0], 1);
  assert.equal(chunks.at(-1)[1], lines.length);
  chunks.forEach(([a, b], i) => {
    if (i) assert.equal(a, chunks[i - 1][1] + 1);
    const size = Buffer.byteLength(lines.slice(a - 1, b).join('\n')) + 1;
    assert.ok(a === b || size <= READ_CHUNK_BYTES);
  });
});

test('gate: only pass is carried across executions; an unchanged revise bundle keeps its result when the snapshot changes', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rr-root-'));
  writeFileSync(join(root, 'a.md'), 'x\n');
  const bundles = buildBundlesFromText(texts()).slice(0, 2);
  const ev = (b, id, result) => [
    { event: 'SubagentStart', agent_id: id, agent_type: 'tactical_contract_reviewer', session_id: 's', contract_snapshot: 'c', range_bundle_digest: b.digest },
    { event: 'SubagentStop', agent_id: id, agent_type: 'tactical_contract_reviewer', session_id: 's', contract_snapshot: 'c', provenance_verified: true, result: JSON.stringify(result) },
  ];
  const finding = { category: 'blocking', owner_stage: 'interface', summary: 's', evidence: 'a.md:1', rationale: 'r' };
  const events = [...ev(bundles[0], 'p1', { verdict: 'pass', findings: [] }), ...ev(bundles[1], 'r1', { verdict: 'revise', findings: [finding] })];
  const same = await rangeGateState({ root, planSetId: 'q', executionId: 'e', bundles, events, currentSnapshot: 'c' });
  assert.deepEqual(same.missing, []);
  assert.equal(same.blocking.length, 1);
  const changed = await rangeGateState({ root, planSetId: 'q', executionId: 'e', bundles, events, currentSnapshot: 'd' });
  assert.deepEqual(changed.missing, []);
  assert.equal(changed.blocking.length, 1);
  const later = await rangeGateState({ root, planSetId: 'q', executionId: 'e2', bundles, events: [], currentSnapshot: 'd' });
  assert.deepEqual(later.carried, [bundles[0].k]);
  assert.deepEqual(later.missing, [bundles[1].k]);
});

test('claim: a revise bundle is claimable again under a new snapshot directory', async () => {
  const { claimReviewShard } = await import('../.harness/src/workflow/tactical-contract-review.mjs');
  const session = mkdtempSync(join(tmpdir(), 'rr-sess-'));
  const args = { session, executionId: 'e', shardCount: 2, done: [1], second: [], prefer: [] };
  assert.equal(await claimReviewShard({ ...args, snapshot: 'c', agentId: 'a' }), 2);
  assert.equal(await claimReviewShard({ ...args, snapshot: 'd', agentId: 'b' }), 2);
});

test('range carry needs equal review criteria', async () => {
  const { mkdirSync } = await import('node:fs');
  const root = mkdtempSync(join(tmpdir(), 'rr-crit-'));
  const dir = join(root, '.harness/internal-skills/tactical-contract-review');
  mkdirSync(join(dir, 'references'), { recursive: true });
  writeFileSync(join(dir, 'GUIDE.md'), 'g\n');
  writeFileSync(join(dir, 'references/checklist.md'), 'c\n');
  writeFileSync(join(root, 'a.md'), 'x\n');
  const bundles = buildBundlesFromText(texts()).slice(0, 1);
  const start = { event: 'SubagentStart', agent_id: 'p1', agent_type: 'tactical_contract_reviewer', session_id: 's', contract_snapshot: 'c', range_bundle_digest: bundles[0].digest };
  const stop = { event: 'SubagentStop', agent_id: 'p1', agent_type: 'tactical_contract_reviewer', session_id: 's', contract_snapshot: 'c', provenance_verified: true, result: JSON.stringify({ verdict: 'pass', findings: [] }) };
  await rangeGateState({ root, planSetId: 'z', executionId: 'e', bundles, events: [start, stop] });
  assert.deepEqual((await rangeGateState({ root, planSetId: 'z', executionId: 'e2', bundles, events: [] })).carried, [bundles[0].k]);
  writeFileSync(join(dir, 'references/checklist.md'), 'c changed\n');
  assert.deepEqual((await rangeGateState({ root, planSetId: 'z', executionId: 'e3', bundles, events: [] })).carried, []);
});
