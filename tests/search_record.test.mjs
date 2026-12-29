import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { statedQuotes, statedSearchTerms, unreadQuotes, unsearchedTerms } from '../.harness/src/workflow/search-record.mjs';
import { subagentSearches, subagentWebText } from '../.harness/src/workflow/subagent-transcript.mjs';

const script = fileURLToPath(new URL('../.harness/scripts/harness-agent-event.mjs', import.meta.url));
const executionId = 'interface-e1';
const DOCUMENT = 'docs/implementation/p1/technology.md';
const entry = (name, searched, none) => `### ${name}\n- 찾은 범위:\n  - 검색어: ${searched.map((q) => `"${q}"`).join(', ')}\n  - 저장소: "Product A", Product B\n- 대안:\n  - [B](https://b.example)\n    - 공개 수치: 없음 — "${none}"\n    - 안 쓴 이유: "따옴표" 설명\n`;
const jsonl = (rows) => rows.map((row) => JSON.stringify(row)).join('\n');
const codex = (...queries) => jsonl([{ type: 'event_msg', payload: { type: 'item_completed', item: { type: 'Extension', kind: 'web.search', query: `${queries[0]} ...`, action: { type: 'search', query: null, queries } } } }]);
const claude = (...queries) => jsonl(queries.map((query) => ({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', name: 'WebSearch', input: { query } }] } })));
const PAGE = 'L10: Results are filtered *after* the\nL11: 【4†index】 is scanned.';
const codexPage = (text, tool = 'await tools.web__run({open:[{ref_id:"x"}]})') => jsonl([{ type: 'response_item', payload: { type: 'custom_tool_call', call_id: 'c1', name: 'exec', input: tool } }, { type: 'response_item', payload: { type: 'custom_tool_call_output', call_id: 'c1', output: [{ type: 'input_text', text: JSON.stringify(text) }] } }]);
const claudePage = (text, name = 'WebFetch') => jsonl([{ message: { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name, input: {} }] } }, { message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: text }] } }]);

function setup(t, before) {
  const root = mkdtempSync(join(tmpdir(), 'search-record-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const session = join(root, '.io');
  const directory = join(session, 'runtime/executions', executionId);
  mkdirSync(directory, { recursive: true });
  const put = (file, text) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, text); return file; };
  put(join(session, 'p1/interface', executionId, 'input.json'), JSON.stringify({ skill: 'interface', execution_id: executionId, workspace_root: root, plan_set_id: 'p1', context: { plan_set_id: 'p1' } }));
  if (before) put(join(root, DOCUMENT), before);
  const fire = (name, extra = {}) => {
    const out = spawnSync('node', [script], {
      input: JSON.stringify({ hook_event_name: name, session_id: 's1', agent_id: 'w1', agent_type: 'interface_section_writer', cwd: root, ...extra }), encoding: 'utf8', timeout: 20000,
      env: { ...process.env, HARNESS_SAME_STOP_MS: '0', HARNESS_SESSION_DIR: session, HARNESS_STAGE_EXECUTION_ID: executionId },
    });
    assert.equal(out.status, 0, out.stderr);
    return out.stdout.trim() ? JSON.parse(out.stdout) : {};
  };
  const stop = (transcript, section = 'tactical-technology') => fire('SubagentStop', {
    agent_transcript_path: transcript === null ? join(root, 'absent.jsonl') : put(join(root, 'writer.jsonl'), transcript),
    last_assistant_message: JSON.stringify({ section, status: 'done', document: DOCUMENT, summary: 's' }),
  });
  const records = () => readFileSync(join(directory, 'subagents.jsonl'), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
  return { put, root, fire, stop, records };
}

test('only the quoted terms of 검색어 and 공개 수치: 없음 are search terms', () => {
  assert.deepEqual(statedSearchTerms(entry('A', ['vector store comparison', 'b c'], 'B benchmark')), ['vector store comparison', 'b c', 'B benchmark']);
  assert.deepEqual(statedSearchTerms('    - 공개 수치: 해당 없음 — "기능" 선택이다\n    - 공개 수치: 300 QPS "빠름"'), []);
  assert.deepEqual(statedSearchTerms('  - 검색어:\n    - "one two"\n    - "three"\n  - 저장소: "Product A"'), ['one two', 'three']);
});

test('a shortened copy of a real query passes; a term no query holds does not', () => {
  const queries = ['Korean morphological analyzer comparison Kiwi Mecab benchmark'];
  assert.deepEqual(unsearchedTerms(['korean  morphological analyzer comparison', 'LangChain4j benchmark'], queries), ['LangChain4j benchmark']);
});

test('the searches of both provider transcripts are read, and an unreadable one gives no judgement', (t) => {
  const { put, root } = setup(t);
  assert.deepEqual(subagentSearches(put(join(root, 'c.jsonl'), codex('one', 'two'))), ['one', 'two']);
  assert.deepEqual(subagentSearches(put(join(root, 'd.jsonl'), claude('one', 'two'))), ['one', 'two']);
  assert.equal(subagentSearches(join(root, 'none.jsonl')), null);
});

for (const [provider, transcript] of [['codex', codex], ['claude', claude]]) {
  test(`${provider}: the writer is sent back once with the terms it never searched and its real searches`, (t) => {
    const { put, root, fire, stop, records } = setup(t, entry('Old', ['old term'], 'old benchmark'));
    fire('SubagentStart');
    put(join(root, DOCUMENT), entry('Old', ['old term'], 'old benchmark') + entry('New', ['new store comparison'], 'New benchmark'));
    const sent = stop(transcript('new store comparison 2026'));
    assert.equal(sent.decision, 'block');
    assert.match(sent.reason, /- "New benchmark"/);
    assert.match(sent.reason, /- "new store comparison 2026"/);
    assert.doesNotMatch(sent.reason, /old term|old benchmark/);
    assert.deepEqual(records().find((e) => e.event === 'SearchTermsSentBack').terms, ['New benchmark']);
    // Once only: what is still missing is recorded, and the writer ends.
    assert.equal(stop(transcript('another query')).decision, undefined);
    assert.deepEqual(records().at(-1).unsearched_terms, ['new store comparison', 'New benchmark']);
  });
}

test('a searched term, another section and an unreadable transcript do not send the writer back', (t) => {
  const { put, root, fire, stop } = setup(t);
  fire('SubagentStart');
  put(join(root, DOCUMENT), entry('New', ['new store comparison'], 'New benchmark'));
  assert.equal(stop(codex('new store comparison', 'New benchmark')).decision, undefined);
  assert.equal(stop(codex('x'), 'tactical-api').decision, undefined);
  assert.equal(stop(null).decision, undefined);
});

test('a writer that ran no web search at all is sent back', (t) => {
  const { put, root, fire, stop } = setup(t);
  fire('SubagentStart');
  put(join(root, DOCUMENT), entry('New', ['new store comparison'], 'New benchmark'));
  assert.match(stop('{}').reason, /holds no web search/);
});

test('a quoted source sentence must be in the text the web tool returned, not in another tool output', (t) => {
  const { put, root } = setup(t);
  const text = (rows) => subagentWebText(put(join(root, 'w.jsonl'), rows));
  const quote = 'Results are filtered after the index is scanned.';
  for (const page of [codexPage, claudePage]) assert.deepEqual(unreadQuotes([quote, 'filtered after … is scanned', 'Results are always complete'], text(page(PAGE))), ['Results are always complete']);
  assert.deepEqual(unreadQuotes([quote], text(codexPage(PAGE, 'cat technology.md'))), [quote]);
  assert.deepEqual(unreadQuotes([quote], text(claudePage(PAGE, 'Bash'))), [quote]);
  assert.equal(subagentWebText(join(root, 'none.jsonl')), null);
  assert.deepEqual(statedQuotes('    - 근거: [a](https://a.example) — "one two"\n    - 채우는 방법: "three"\n    - 근거: [ADR](../adr/1.md) — "four"'), ['one two']);
});

test('a writer that quotes a page it never read is sent back; the quotes the document already had are not judged', (t) => {
  const source = (quote) => `### X\n- 고른 이유:\n  - 요구(INV-01)\n    - 근거: [a](https://a.example) — "${quote}"\n`;
  const { put, root, fire, stop, records } = setup(t, source('An old sentence'));
  fire('SubagentStart');
  put(join(root, DOCUMENT), source('An old sentence') + source('Results are filtered after the index') + source('It is always fast'));
  const sent = stop(codexPage(PAGE));
  assert.equal(sent.decision, 'block');
  assert.match(sent.reason, /- "It is always fast"/);
  assert.doesNotMatch(sent.reason, /An old sentence|filtered after|search terms are not/);
  assert.deepEqual(records().find((e) => e.event === 'SearchTermsSentBack').quotes, ['It is always fast']);
});

test('a data.md writer is judged on its quotes the same way', (t) => {
  const { put, root, fire, stop } = setup(t);
  fire('SubagentStart');
  put(join(root, 'docs/implementation/p1/data.md'), '## 데이터 아키텍처\n\n### 문제: 방식\n\n- 근거: [a](https://a.example) — "It is always fast"\n');
  const sent = stop(codexPage(PAGE), 'tactical-data');
  assert.equal(sent.decision, 'block');
  assert.match(sent.reason, /- "It is always fast"/);
});
