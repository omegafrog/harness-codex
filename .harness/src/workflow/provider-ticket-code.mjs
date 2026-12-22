import { committedPaths } from './ticket-ledger.mjs';

// A frontend ticket's completed dependency tickets (usually the backend that implemented the API) fixed request and response
// names in code, while the API document leaves them to implementation. Lists the source files each one committed.
const NOT_SOURCE = /^(docs|\.harness|\.codex|\.claude|tests?|__tests__)\/|(^|\/)(tests?|__tests__)\/|\.(md|test|spec)\.[a-z]+$|\.md$|(^|\/)(package-lock\.json|pnpm-lock\.yaml|yarn\.lock)$/;

export function providerTicketCode({ root, planSetId, planId, readiness }) {
  const ticket = readiness.find((item) => item.plan_id === planId);
  const result = {};
  for (const need of ticket?.depends_on || []) {
    if (readiness.find((item) => item.plan_id === need)?.status !== 'completed') continue;
    const paths = committedPaths({ root, planSetId, ticketId: need }).filter((path) => !NOT_SOURCE.test(path));
    if (paths.length) result[need] = paths;
  }
  return result;
}

export function providerTicketCodeNote(code) {
  return `Note: context.provider_ticket_code lists the source files each completed dependency ticket committed (${Object.keys(code).join(', ')}). Where the API document leaves a request or response field name or shape open, that code is the contract: read its controller/handler request and response types and use exactly their names. Hand back only what neither the document nor that code fixes.`;
}
