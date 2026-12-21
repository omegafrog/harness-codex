import { posix } from 'node:path';
import { readSkillSessionJson } from './stage-runtime.mjs';

// Findings another ticket handed back to this one, one item per finding: [{ id: 'gap:1', text }]. The ticket was completed
// before, so its ledger says "done" for everything; these findings are what that completion missed.
export function handbackFindings(blocked, ownerId) {
  const result = blocked?.result && typeof blocked.result === 'object' ? blocked.result : blocked;
  const list = (value) => (Array.isArray(value) ? value : []);
  const own = result?.owner_ticket === ownerId ? [result.dependency_gap] : [];
  const others = list(result?.other_dependency_gaps).filter((entry) => entry?.owner_ticket === ownerId).map((entry) => entry.gap);
  const named = [...own, ...others].filter((text) => typeof text === 'string' && text.trim());
  const texts = named.length ? named : list(result?.deferred_tickets).filter((entry) => entry?.owner_ticket === ownerId).map((entry) => entry.dependency_gap);
  // A report names several findings in one text: one per line or sentence. `Type.method` has no space after its dot.
  const findings = texts.filter((text) => typeof text === 'string')
    .flatMap((text) => text.trim().replace(new RegExp(`^${ownerId}\\s*:\\s*`), '').split(/\n+|(?<=[.!?。])\s+/))
    .map((text) => text.replace(/^[-*\d.)\s]+(?=\S)/, '').trim()).filter(Boolean);
  return [...new Set(findings)].map((text, index) => ({ id: `gap:${index + 1}`, text }));
}

// Reads them from the blocked result this rerun was opened for; [] when there is none or it cannot be read.
export async function readHandbackFindings({ root, input, ownerId }) {
  const ref = (input.input_refs || []).filter((item) => item.kind === 'dependency_gap_result').at(-1);
  if (!ref) return [];
  const directory = ref.base === 'control_session' ? input.context?.control_session_directory || input.session_directory : input.session_directory;
  const blocked = await readSkillSessionJson({ root, session_directory: directory, path: ref.path }).catch(() => null);
  // The independent review of the handback (handback-review.mjs): the sentence each finding stands on; text it found to be no finding is dropped.
  const review = await readSkillSessionJson({ root, session_directory: directory, path: posix.join(posix.dirname(ref.path), 'handback-review.json') }).catch(() => null);
  const { findingKey } = await import('./handback-review.mjs');
  return handbackFindings(blocked, ownerId).flatMap((finding) => {
    const { verdict, document, quote } = review?.verdicts?.[findingKey(ownerId, finding.text)] || {};
    return verdict === 'not_a_finding' ? [] : [{ ...finding, source: ref.path, ...(document && quote ? { document, quote } : {}) }];
  });
}

// Marks the findings an earlier run of the same handback settled, so a run that fixed some of them is continued, not repeated.
// source: the blocked result; the same id in a later handback is another finding.
export function settledFindings(findings, ledger) {
  const done = new Map((ledger?.items || []).filter((item) => item.state === 'done' && item.source).map((item) => [`${item.source} ${item.id}`, item.evidence]));
  return findings.map((finding) => (done.has(`${finding.source} ${finding.id}`) ? { ...finding, settled: done.get(`${finding.source} ${finding.id}`) || 'earlier run' } : finding));
}

const TEST_FILE = /(?:^|\/)(?:tests?|__tests__|specs?)\/|(?:^|\/)test_[^/]*$|[._-](?:test|spec)s?\.[^/]+$|(?:Test|Tests|Spec|IT)\.[^/.]+$/;

// A finding is settled by a test this run wrote or changed. "Already implemented" was once claimed for findings the code did
// not meet, with every existing test green; when the code really does meet one, a test that shows it is still cheap.
export function evaluateFindings({ findings = [], reports = [], changedPaths = [] }) {
  const changed = new Set(changedPaths);
  return findings.map((finding) => ({ ...evaluateFinding(finding), ...(finding.source ? { source: finding.source } : {}) }));
  function evaluateFinding({ id, text, settled }) {
    if (settled) return { id, kind: 'gap', state: 'done', evidence: settled };
    const report = reports.find((entry) => entry.item === id);
    const files = report?.state === 'done' && Array.isArray(report.files) ? report.files : [];
    if (files.some((file) => TEST_FILE.test(file) && changed.has(file))) return { id, kind: 'gap', state: 'done', evidence: files.join(', ') };
    const why = report?.state === 'remaining' ? `reported remaining by the worker${report.notes ? `: ${report.notes}` : ''}`
      : files.length ? 'none of the reported files is a test this run wrote or changed' : 'not reported';
    return { id, kind: 'gap', state: 'remaining', missing: `${text} — ${why}; fix it and report item ${id} done with the changed source files and the test of this run that shows it` };
  }
}

// A run that ends without settling every finding says why for each open one; the next run starts from these reasons.
export function unexplainedFindings({ input, raw }) {
  if (raw?.status !== 'failed') return [];
  const reports = Array.isArray(raw.result?.ticket_progress) ? raw.result.ticket_progress : [];
  return Object.entries(input.context?.handback_findings || {}).flatMap(([ticket, findings]) => findings.filter(({ id, settled }) => !settled
    && !reports.some((entry) => entry?.ticket === ticket && entry.item === id && (entry.state === 'done' || String(entry.notes ?? '').trim()))).map(({ id, text }) => ({ ticket, id, text })));
}
