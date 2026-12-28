import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

// Before a frontend ticket's screens are built, the user opens an HTML mock of them and accepts it. The worker asks with a
// `screen_mock` question whose title names the mock pages; the option id `revise` sends it back, any other option accepts it.
export const SCREEN_MOCK = 'screen_mock';
export const REVISE = 'revise';

// Session files a question's title names, relative to the session directory.
export const pagesInTitle = (title) => [...new Set([...String(title).matchAll(/[^\s"'`<>()[\]]+\.html?\b/g)].map((match) => match[0].replace(/^file:\/\//, '').replace(/^(?:.*\/)?\.io\//, '')))];

// The option the user chose, as answer-text records it: `<label> (<id>)`, then the user's own words.
const chosen = (question, answer) => (question.options || []).find((option) => String(answer).startsWith(`${option.label} (${option.id})`)) ?? null;

// Pages the answered question batch accepted, null when it accepted none.
export function acceptedMock(questions, answers) {
  const question = (questions || []).findLast((item) => item.decision_kind === SCREEN_MOCK);
  const answer = question && (answers || []).find((item) => item.question_id === question.question_id)?.answer;
  const option = answer === undefined || !question ? null : chosen(question, answer);
  return option && option.id !== REVISE ? { pages: pagesInTitle(question.title), option_id: option.id } : null;
}

const recordPath = (session) => join(session, 'runtime/orchestrator/screen-mocks.json');
const read = (path) => { try { return JSON.parse(readFileSync(path, 'utf8')); } catch (error) { if (error.code === 'ENOENT') return {}; throw error; } };
// The status line in the frontmatter moves with the work; only the ticket's text decides whether the accepted mock still fits.
const ticketDigest = (text) => createHash('sha256').update(text.replace(/^---\n[\s\S]*?\n---\n/, '')).digest('hex');

// Whether this ticket's mock is accepted. An acceptance is kept across corrections and retries until the ticket's text changes.
export function screenMockState({ root, session, planSetId, planId, accepted = null }) {
  const key = `${planSetId}/${planId}`;
  const digest = ticketDigest(readFileSync(join(root, 'docs/plans', planSetId, `${planId}.md`), 'utf8'));
  const records = read(recordPath(session));
  if (accepted) {
    records[key] = { ...accepted, ticket_sha256: digest, accepted_at: new Date().toISOString() };
    mkdirSync(dirname(recordPath(session)), { recursive: true });
    writeFileSync(`${recordPath(session)}.tmp`, `${JSON.stringify(records, null, 2)}\n`, { mode: 0o600 });
    renameSync(`${recordPath(session)}.tmp`, recordPath(session));
  }
  const record = records[key];
  if (record?.ticket_sha256 !== digest) return { status: 'required' };
  return { status: 'accepted', option_id: record.option_id, pages: record.pages.filter((page) => existsSync(join(session, page))) };
}

// A finished result is refused while the user has not accepted the mock.
export function screenMockErrors(input, raw) {
  if (input.context?.screen_mock?.status !== 'required' || raw?.status !== 'completed') return [];
  return ['The user has not accepted the screens of this ticket yet (context.screen_mock.status is required). Make the HTML mock and return action_required/USER_DECISION_REQUIRED with a screen_mock question; build the screens in the execution that follows the answer.'];
}
