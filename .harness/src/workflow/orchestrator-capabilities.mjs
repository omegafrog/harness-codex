import { workflowTimingPreference } from '../observability/workflow-timing.mjs';
import { orchestratorState } from './cli-context.mjs';
import { FULL_WORKFLOW_REQUIRED, QUICK_FIX_STAGE } from './quick-fix.mjs';

// This is a read-only runner contract. It describes supported options without giving the
// orchestrator authority to rewrite a request, approve a transition or enable logging.
export function orchestratorCapabilities(root, state = orchestratorState(root)) {
  const workflow = state?.state ?? state;
  const quick = workflow?.stages?.[QUICK_FIX_STAGE];
  const mode = quick?.code === FULL_WORKFLOW_REQUIRED ? 'escalated'
    : quick?.quick_fix ? 'quick_fix'
      : workflow?.current_stage && workflow.current_stage !== 'workflow-compose' ? 'standard' : 'not_selected';
  return {
    quick_fix: { mode, opt_in_prefixes: ['빠른 수정:', 'quick fix:'], stage: QUICK_FIX_STAGE, default_route: 'standard' },
    workflow_timing: { ...workflowTimingPreference(root), flag: '--timing on|off', settings_only_flag: '--timing-only' },
  };
}
