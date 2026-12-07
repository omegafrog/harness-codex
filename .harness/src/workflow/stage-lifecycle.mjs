// Stage lifecycle projection and transition table (ADR-015 section 1). Pure: no I/O, no state writes.
// Read-only diagnostics: it documents the existing runner behaviour; no guard reads it yet.

export const EXECUTION = ['idle', 'running', 'finished_ok', 'finished_blocked', 'failed', 'cancelled', 'taken_over'];
export const REVISION = ['current', 'stale', 'waiting_owner', 'superseded'];
export const APPROVAL = ['not_required', 'pending', 'granted', 'invalidated'];

const unmapped = (reason) => ({ unmapped: true, reason });

// execution axis, from entry.status/code/taken_over (execution-state.mjs stores 'action_required' as 'waiting'):
//   no entry                                  -> idle
//   running                                   -> running
//   completed|waiting + code OK               -> finished_ok
//   completed|waiting|blocked + other code    -> finished_blocked (a result that asks for a decision, review or fix)
//   review_dispatch_required                  -> finished_blocked
//   failed + taken_over (stage-takeover.mjs)  -> taken_over
//   failed                                    -> failed
//   cancelled (harness-native-stage cancel; terminal like failed: answer-text.mjs, review-liveness.mjs) -> cancelled
//   anything else                             -> unmapped
export const projectExecution = (entry) => {
  if (!entry) return 'idle';
  const { status, code } = entry;
  if (typeof status !== 'string') return unmapped('entry has no status');
  if (status === 'running') return 'running';
  if (status === 'completed' || status === 'waiting') return code === undefined || code === 'OK' ? 'finished_ok' : 'finished_blocked';
  if (status === 'blocked' || status === 'review_dispatch_required') return 'finished_blocked';
  if (status === 'failed') return entry.taken_over ? 'taken_over' : 'failed';
  if (status === 'cancelled') return 'cancelled';
  return unmapped(`unknown entry status ${status}`);
};

// revision axis, from entry.stale and context:
//   context.superseded === true (a newer execution replaced this result) -> superseded
//   entry.stale and its owner stage (context.stages[owner_stage]) is not a finished OK result -> waiting_owner
//   entry.stale otherwise (owner is done, this stage must be revalidated) -> stale
//   no stale mark -> current
export const projectRevision = (entry, context = {}) => {
  if (context.superseded === true) return 'superseded';
  if (!entry?.stale) return 'current';
  const stale = entry.stale;
  if (typeof stale !== 'object' || typeof stale.reopened_for !== 'string') return unmapped('stale mark without reopened_for');
  const owner = stale.owner_stage ? context.stages?.[stale.owner_stage] : undefined;
  if (stale.owner_stage && owner && !(owner.status === 'completed' && owner.code === 'OK') && !(owner.status === 'waiting' && owner.code === 'OK')) return 'waiting_owner';
  return 'stale';
};

// approval axis. The stored entry records the approval it ran under (requirements_approval execution id, design_approval).
//   context.approval (not_required|pending|granted|invalidated) wins when the caller knows the gate state;
//   else an entry holding requirements_approval/design_approval is granted, or invalidated when it is also stale/superseded;
//   else not_required.
export const projectApproval = (entry, context = {}, revision) => {
  if (context.approval !== undefined) return APPROVAL.includes(context.approval) ? context.approval : unmapped(`unknown context.approval ${context.approval}`);
  if (entry?.requirements_approval || entry?.design_approval) return revision === 'stale' || revision === 'superseded' ? 'invalidated' : 'granted';
  return 'not_required';
};

export const projectStage = (entry, context = {}) => {
  if (entry !== undefined && entry !== null && typeof entry !== 'object') return unmapped('entry is not an object');
  const execution = projectExecution(entry);
  if (execution.unmapped) return execution;
  const revision = projectRevision(entry, context);
  if (revision.unmapped) return revision;
  const approval = projectApproval(entry, context, revision);
  if (approval.unmapped) return approval;
  return { execution, revision, approval };
};

// Commands are the real CLI verbs: harness-native-stage.mjs (launch answer start inspect reconcile recover-interrupted bind
// receive draft-ready bind-writer write-documents finish fail cancel), harness-prepare-input.mjs (--take-over-interrupted,
// --reopen-for, --revise-*) and harness-context.mjs (read-only). `readonly` commands never count as an exit.
export const COMMANDS = {
  launch: { readonly: false }, answer: { readonly: false }, start: { readonly: false }, bind: { readonly: false },
  receive: { readonly: false }, finish: { readonly: false }, fail: { readonly: false }, cancel: { readonly: false },
  reconcile: { readonly: false }, 'recover-interrupted': { readonly: false }, takeover: { readonly: false },
  reopen: { readonly: false }, revise: { readonly: false }, 'run-owner': { readonly: false },
  inspect: { readonly: true }, context: { readonly: true },
};

const any = null;
// Each edge: from-axis filters (null = any value) -> command.
export const TRANSITIONS = [
  { execution: ['idle'], revision: any, approval: any, command: 'launch' },
  { execution: ['running'], revision: any, approval: any, command: 'bind' },
  { execution: ['running'], revision: any, approval: any, command: 'receive' },
  { execution: ['running'], revision: any, approval: any, command: 'finish' },
  { execution: ['running'], revision: any, approval: any, command: 'fail' },
  { execution: ['running'], revision: any, approval: any, command: 'cancel' },
  { execution: ['running'], revision: any, approval: any, command: 'reconcile' },
  { execution: ['running'], revision: any, approval: any, command: 'takeover' },
  { execution: ['running'], revision: any, approval: any, command: 'recover-interrupted' },
  { execution: ['finished_ok'], revision: ['stale'], approval: any, command: 'launch' },
  { execution: ['finished_ok'], revision: ['waiting_owner'], approval: any, command: 'run-owner' },
  { execution: ['finished_ok'], revision: ['current'], approval: ['pending'], command: 'answer' },
  { execution: ['finished_ok'], revision: ['current'], approval: ['granted', 'not_required'], command: 'launch' },
  { execution: ['finished_ok'], revision: ['current'], approval: ['granted', 'not_required', 'invalidated'], command: 'reopen' },
  { execution: ['finished_ok'], revision: ['current'], approval: ['invalidated', 'pending'], command: 'revise' },
  { execution: ['finished_ok'], revision: ['superseded'], approval: any, command: 'launch' },
  { execution: ['finished_blocked'], revision: any, approval: any, command: 'answer' },
  { execution: ['finished_blocked'], revision: ['current', 'stale', 'superseded'], approval: any, command: 'reopen' },
  { execution: ['finished_blocked'], revision: ['stale', 'superseded'], approval: any, command: 'launch' },
  { execution: ['finished_blocked'], revision: ['waiting_owner'], approval: any, command: 'run-owner' },
  { execution: ['failed', 'cancelled'], revision: ['current', 'stale', 'superseded'], approval: any, command: 'launch' },
  { execution: ['failed', 'cancelled'], revision: ['waiting_owner'], approval: any, command: 'run-owner' },
  { execution: ['taken_over'], revision: ['current', 'stale', 'superseded'], approval: any, command: 'launch' },
  { execution: ['taken_over'], revision: ['waiting_owner'], approval: any, command: 'run-owner' },
];

// Combinations that cannot co-occur (each with its reason).
export const IMPOSSIBLE = [
  { when: { execution: 'idle', revision: ['stale', 'waiting_owner', 'superseded'] }, why: 'a stale/superseded mark lives on a stored entry; idle means no entry exists' },
  { when: { execution: 'idle', approval: ['granted', 'invalidated'] }, why: 'approval is recorded on the entry the stage ran under; no entry, no recorded approval' },
  { when: { execution: 'running', approval: ['pending'] }, why: 'a pending approval gates a finished result; a running stage is not awaiting approval' },
  { when: { execution: ['failed', 'cancelled', 'taken_over'], approval: ['pending'] }, why: 'a failed or cancelled result has nothing to approve' },
  { when: { execution: 'finished_blocked', approval: ['pending'] }, why: 'a blocked result is answered, not approved' },
  { when: { execution: 'finished_ok', revision: ['waiting_owner', 'stale', 'superseded'], approval: ['pending'] }, why: 'approval is requested only for the current result' },
];

const has = (filter, value) => filter === undefined || filter === null || [].concat(filter).includes(value);
export const isImpossible = (state) => IMPOSSIBLE.some(({ when }) => Object.entries(when).every(([axis, values]) => has(values, state[axis])));

const matches = (edge, state) => has(edge.execution, state.execution) && has(edge.revision, state.revision) && has(edge.approval, state.approval);

// Allowed non-readonly commands from a projected state. An unmapped projection has none.
export const outgoing = (state) => {
  if (!state || state.unmapped) return [];
  return [...new Set(TRANSITIONS.filter((edge) => matches(edge, state) && !COMMANDS[edge.command].readonly).map((edge) => edge.command))];
};
