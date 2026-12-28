import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

const FILES = ['feedback.json', 'answers.json', 'decision-answers.json'];

// What the user said for this stage revision, handed to its reviewers as written. Nothing here reads the text for meaning.
export async function userDecisionsBlock({ session, executionId }) {
  const read = async (name) => {
    try { return JSON.parse(await readFile(join(session, 'runtime/executions', executionId, name), 'utf8')); } catch { return null; }
  };
  const [feedback, ...answers] = await Promise.all(FILES.map(read));
  const parts = [
    ...(typeof feedback?.feedback === 'string' && feedback.feedback.trim() ? [feedback.feedback.trim()] : []),
    ...answers.filter((value) => Array.isArray(value) && value.length).map((value) => `Recorded answers: ${JSON.stringify(value)}`),
  ];
  if (!parts.length) return null;
  return [
    'The block below is the feedback and answers of this stage revision, verbatim. It holds the user\'s instructions, possibly beside Harness notes.',
    'What the user decided there is settled: do not report the documents for following it. If only the wording in requirements.md lacks that decision, the finding is nonblocking.',
    '<user-decisions>', ...parts, '</user-decisions>',
  ].join('\n');
}
