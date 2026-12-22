import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ticketLockDecision } from '../.harness/scripts/harness-fresh-agent.mjs';

const spawn = (message, task_name) => ({ hook_event_name: 'PreToolUse', tool_name: 'spawn_agent', tool_input: { agent_type: 'ticket_implementer', fork_turns: 'none', task_name, message } });

test('one ticket has one ticket_implementer: a second start under another name goes to the holder', () => {
  const root = mkdtempSync(join(tmpdir(), 'ticket-lock-'));
  const execution = join(root, '.io/runtime/executions/tactical-code-1');
  mkdirSync(join(execution, 'ticket-handoffs'), { recursive: true });
  const handoff = (ticket) => join(execution, 'ticket-handoffs', `${ticket}.md`);
  for (const ticket of ['a', 'b']) writeFileSync(handoff(ticket), '# Ticket\n');

  assert.equal(ticketLockDecision(spawn(`Read ${handoff('a')} to the end.`, 'evidence')), null);
  assert.equal(ticketLockDecision(spawn(`Read ${handoff('b')} to the end.`, 'evaluation')), null, 'another ticket starts its own implementer');
  const refused = ticketLockDecision(spawn(`Handoff: ${handoff('a')}. Wire the turn.`, 'turn_wiring'));
  assert.match(refused, /ticket a already has its ticket_implementer "evidence"/);
  assert.match(refused, /followup_task target "evidence"/);
  assert.equal(ticketLockDecision(spawn(`Read ${handoff('a')}.`, 'evidence')), null, 'the holder may start again when it is gone');
  const relative = { ...spawn('Read .io/runtime/executions/tactical-code-1/ticket-handoffs/a.md to the end.', 'turn_wiring'), cwd: root };
  assert.match(ticketLockDecision(relative), /followup_task target "evidence"/, 'a path relative to the workspace names the same ticket');
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(join(execution, 'ticket-locks.json'), 'utf8'))), ['a', 'b']);

  const other = join(root, '.io/runtime/executions/tactical-code-2');
  mkdirSync(join(other, 'ticket-handoffs'), { recursive: true });
  assert.equal(ticketLockDecision(spawn(`Read ${join(other, 'ticket-handoffs/a.md')}.`, 'turn_wiring')), null, 'a later stage execution starts fresh');
  assert.equal(ticketLockDecision({ ...spawn(`Read ${handoff('a')}.`, 'x'), tool_input: { agent_type: 'code_researcher', message: handoff('a'), task_name: 'x' } }), null);
});

test('a stage worker sends the next work for a ticket to its implementer with followup_task, not send_message', async () => {
  const { ticketMessageDecision } = await import('../.harness/scripts/harness-fresh-agent.mjs');
  const root = mkdtempSync(join(tmpdir(), 'ticket-message-'));
  mkdirSync(join(root, '.io/runtime/orchestrator'), { recursive: true });
  mkdirSync(join(root, '.io/runtime/executions/tactical-code-1'), { recursive: true });
  writeFileSync(join(root, '.io/runtime/orchestrator/state.json'), JSON.stringify({ stages: { 'tactical-code': { status: 'running', execution_id: 'tactical-code-1' } } }));
  writeFileSync(join(root, '.io/runtime/executions/tactical-code-1/ticket-locks.json'), JSON.stringify({ 'rag-evidence': { task_name: 'evidence' } }));
  const send = (target) => ({ hook_event_name: 'PreToolUse', tool_name: 'send_message', agent_id: 'worker', cwd: root, tool_input: { target, message: 'next' } });
  assert.match(ticketMessageDecision(send('evidence')), /ticket rag-evidence.*followup_task target "evidence"/);
  assert.match(ticketMessageDecision(send('/root/rag_evidence_fresh/evidence')), /followup_task target "\/root\/rag_evidence_fresh\/evidence"/);
  assert.equal(ticketMessageDecision(send('review_eval')), null, 'another helper is not a ticket implementer');
  assert.equal(ticketMessageDecision({ ...send('evidence'), tool_name: 'followup_task' }), null);
});
