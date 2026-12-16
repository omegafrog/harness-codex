// A prefix is an explicit request for shorter execution, not permission to change a contract.
// Unmarked and clearly high-risk requests always take the standard path. The worker must still
// inspect the current code/contract before it writes anything: this text check is not a risk oracle.
const QUICK_PREFIX = /^\s*(?:빠른\s*수정|quick\s*fix)\s*[:：]\s*/iu;
const HIGH_RISK = /\b(?:api|schema|migrations?|auth(?:entication|orization)?|permissions?|contracts?|cross[ -](?:context|domain)|bounded contexts?)\b|마이그레이션|스키마|권한|인증|인가|공개\s*계약|컨텍스트\s*(?:간|경계)|도메인\s*경계/u;

export const QUICK_FIX_STAGE = 'diagnosing-bugs';
export const FULL_WORKFLOW_REQUIRED = 'FULL_WORKFLOW_REQUIRED';

export function isQuickFixRequest(request) {
  if (typeof request !== 'string' || !QUICK_PREFIX.test(request)) return false;
  const change = request.replace(QUICK_PREFIX, '').trim();
  return Boolean(change && !HIGH_RISK.test(change.toLowerCase()));
}

export function quickFixNeedsFullFlow(stage, entry) {
  return stage === QUICK_FIX_STAGE && entry?.status === 'blocked' && entry.code === FULL_WORKFLOW_REQUIRED && Boolean(entry.result_ref);
}

export function quickFixOutcome(stage, entry, result) {
  if (stage !== QUICK_FIX_STAGE || entry?.quick_fix !== true || entry.status !== 'completed' || entry.code !== 'OK' || entry.stale) return null;
  return {
    kind: 'done', stage_id: stage, summary: result?.summary ?? '', artifacts: result?.artifacts ?? [],
    instruction: 'Report the intent, changed files, actual test results and review status in Korean. No tracker publication, push or merge is authorized by completing this stage.',
  };
}

// Deterministic backstop, not a substitute for comparing public behavior before changing code.
const CONTRACT_PATH = /^(?:docs\/(?:specs|plans|implementation|contracts|architecture|adr)\/|CONTEXT(?:-MAP)?\.md$)|(?:^|\/)(?:migrations?|db\/migration|schema|openapi|swagger|proto|rbac)(?:\/|[.-]|$)/iu;

export function quickFixResultErrors({ baseline, current, envelope }) {
  if (baseline.head !== current.head) return ['HEAD changed outside the runner. Preserve the worktree and escalate without accepting the result.'];
  const changed = [...new Set([...Object.keys(baseline.files), ...Object.keys(current.files)])]
    .filter((path) => baseline.files[path] !== current.files[path]);
  const request = envelope.result?.commit_request;
  if (envelope.status !== 'completed') {
    if (request) return ['An unfinished quick fix must not request a commit.'];
    return changed.length ? ['An unfinished quick fix must preserve its starting code before handoff or questions. Changed paths: ' + changed.join(', ')] : [];
  }
  const protectedChanges = changed.filter((path) => CONTRACT_PATH.test(path));
  if (protectedChanges.length) return ['Contract/design paths are outside the quick route: ' + protectedChanges.join(', ')];
  const requested = request?.paths ?? [];
  if (request && Object.values(baseline.files).some((fingerprint) => /^[^ ?]/.test(fingerprint))) {
    return ['The worktree already has staged changes; do not add or commit anything from the quick lane.'];
  }
  if (changed.some((path) => Object.hasOwn(baseline.files, path))) {
    return ['The quick fix touched preexisting uncommitted work. Do not commit or discard it.'];
  }
  if (changed.length !== requested.length || changed.some((path) => !requested.includes(path))) {
    return ['Commit exactly the paths changed for this request; use null only if no source or test file changed.'];
  }
  return [];
}

export async function assertQuickFixTestEvidence({ executionId, artifacts, readArtifact }) {
  const results = (artifacts ?? []).filter((item) => item.kind === 'quick_fix_test_evidence');
  const artifact = results[0];
  const expected = 'runtime/executions/' + executionId + '/quick-fix-tests.json';
  if (results.length !== 1 || artifact.base !== 'session' || artifact.path !== expected) {
    throw new Error('Quick fixes require exactly one execution-local quick-fix-tests.json artifact.');
  }
  const evidence = JSON.parse(await readArtifact(artifact));
  if (evidence?.schema_version !== 1 || evidence.execution_id !== executionId ||
      !Array.isArray(evidence.checks) || !evidence.checks.length ||
      evidence.checks.some((check) => typeof check?.command !== 'string' || !check.command.trim() ||
        typeof check?.observed !== 'string' || !check.observed.trim() || check?.exit_code !== 0)) {
    throw new Error('Quick-fix test evidence must name the actual commands, observed results and zero exit codes for this execution.');
  }
}
