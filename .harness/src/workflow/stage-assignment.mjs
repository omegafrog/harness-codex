import { workerPort } from '../providers/worker-port.mjs';
import { stageCovers } from './worktree-stages.mjs';
import { stageDocumentPolicy } from './stage-documents.mjs';
import { RERUN_FEEDBACK, userWordsIn } from './answer-text.mjs';
// The worker assignment both providers give a stage worker in one piece: its GUIDE, input, schema and the references the
// stage always needs are fixed by the launch, so reading them one by one would cost a turn each and the file tool's line
// numbers. Claude Code receives it as the Agent prompt (claude-stage-dispatch.mjs); Codex reads it from
// runtime/executions/<id>/assignment.md, which `start` writes. The paths stay for links and for the parts left out.
import { constants, existsSync, readFileSync } from 'node:fs';
import { mkdir, open } from 'node:fs/promises';
import { basename, isAbsolute, join, relative, resolve } from 'node:path';
import { assertWorkspaceTarget } from '../eval/case-workspace.mjs';
import { cliContext } from './cli-context.mjs';
import { interviewLines } from '../stakeholders/interview.mjs';
import { LEDGER_VERSION, carriedDecisions, decisionText, intentConfirmed, intentLines, interviewOpen, openRounds } from '../stakeholders/discussion.mjs';
import { DESIGN_PARTS_GUIDE, openDesignPart } from './design-parts.mjs';
import { EVENT_STORMING_GUIDE, decidedGaps } from '../stakeholders/event-storming-phase.mjs';
import { stripSkillDeclaration } from './skill-declaration.mjs';
import { headingRanges, idLocations, locationsText } from './id-locations.mjs';
import { answerBrief, discussionBrief, revisionBrief } from './requirements-brief.mjs';
import { decisionsNotCarried } from './discussion-result.mjs';
import { STAGE_REFERENCES, checklistBlock, referenceBlocks } from './stage-references.mjs';

// The result schema a worker needs while it asks nothing: the two large shapes it rarely uses are named and left in the file.
// Stages that ask by design keep the question shape inline: the worker would otherwise spend a call reading it.
const ASKING_STAGES = new Set(['discover', 'requirements', 'interface', 'tactical-technology', 'tactical-ui']);

// Only this prompt copy is shortened. The runner validates against the stored schema file, which keeps every description.
export function inlineSchema(schema) {
  const copy = structuredClone(schema), result = copy.properties?.result?.properties;
  const skill = copy.properties?.skill?.const;
  for (const key of ['questions', 'review_request']) {
    if (key === 'questions' && stageCovers(skill, ASKING_STAGES)) continue;
    if (!result?.[key] || JSON.stringify(result[key]).length < 600) continue;
    result[key] = { description: key === 'questions' ? 'Use [] when you ask nothing. To ask, first read properties.result.properties.questions in schema_path for the item shape.' : 'Use null when you request no review. To request one, first read properties.result.properties.review_request in schema_path.' };
  }
  // The status and code pairing is stated four times (envelope and result, status and code); it stays once, on the envelope status.
  for (const holder of [copy.properties?.code, result?.status, result?.code]) {
    if (holder && /^Keep status and code paired/.test(holder.description ?? '')) delete holder.description;
  }
  // Keys a stage rarely returns are one line each; their full description stays in schema_path.
  if (result?.owner_stage?.description) result.owner_stage.description = 'Earliest earlier stage whose output is missing, set with blocked/DEPENDENCY_INCOMPLETE; null otherwise. Full rule: properties.result.properties.owner_stage in schema_path.';
  if (result?.artifact_contents) result.artifact_contents = { type: 'array', description: 'Optional; leave it out unless the GUIDE asks for new text reports. Shape: properties.result.properties.artifact_contents in schema_path.' };
  // Prose is most of the schema's size; only the descriptions stating a rule the keywords cannot (and the pointers above) stay.
  compactSchema(copy, new Set([copy.properties?.status, result?.owner_stage, result?.dependency_gap, result?.questions, result?.review_request, result?.artifact_contents]));
  return copy;
}

const SCHEMA_NOTE = 'Compact result schema: most descriptions are left out and every object takes only its listed properties; if a Harness error names a constraint not shown here, the full schema is at schema_path.';
const SCHEMA_MAPS = ['properties', 'patternProperties', '$defs', 'definitions'];
const SCHEMA_CHILDREN = ['items', 'additionalProperties', 'contains', 'not', 'if', 'then', 'else', 'anyOf', 'oneOf', 'allOf', 'prefixItems'];

// Visits schema nodes only, so a property that is itself named `title` or `description` stays.
function compactSchema(node, described) {
  if (Array.isArray(node)) { for (const item of node) compactSchema(item, described); return; }
  if (!node || typeof node !== 'object') return;
  for (const key of ['$comment', 'examples', 'title']) delete node[key];
  if (!described.has(node)) delete node.description;
  if (node.properties && node.additionalProperties === false) delete node.additionalProperties;
  for (const key of SCHEMA_MAPS) for (const child of Object.values(node[key] ?? {})) compactSchema(child, described);
  for (const key of SCHEMA_CHILDREN) compactSchema(node[key], described);
}

// The user's request text (`scope`) is left out of the prompt copy of these stages' input: they work from the published ticket the
// input references. The stored input file keeps it, because the input schema requires it and the runner's gates read it.
const TICKET_DRIVEN_STAGES = new Set(['tactical-code']);

// Stages whose GUIDE opens each document at the step that names it; reading everything in the first turn would only grow every later call.
const READ_BY_STEP_STAGES = new Set(['discover', 'requirements']);

// discover works from the request, the discussion ledger and the document it writes: the list of code areas and of later documents is left out.
const DISCOVER_DOCUMENT = /(?:^|\/)stakeholder-analysis\.md$|^CONTEXT(?:-MAP)?\.md$/;
function discoverInput(input) {
  const workspace = input.context?.workspace;
  if (!workspace) return;
  delete workspace.source;
  if (workspace.document_index) workspace.document_index = Object.fromEntries(Object.entries(workspace.document_index).filter(([path]) => DISCOVER_DOCUMENT.test(path)));
  if (workspace.documents) workspace.documents = Object.fromEntries(['existing', 'absent'].map((key) => [key, (workspace.documents[key] ?? []).filter((path) => DISCOVER_DOCUMENT.test(path))]));
}

// Where the recorded discussion stands and what comes next, so a worker that takes it over neither guesses nor starts it again.
// The sections of the discussion rules that the recorded state still needs; null leaves the worker to read the whole file.
function discussionRules(sections) {
  if (!sections) return [];
  const path = '.harness/internal-skills/stakeholder-analysis/references/discussion.md';
  const parts = readFileSync(new URL('../../internal-skills/stakeholder-analysis/references/discussion.md', import.meta.url), 'utf8').split(/^(?=## )/m);
  const chosen = parts.filter((part) => sections.some((section) => part.startsWith(`## ${section}. `)));
  return [`<discussion_rules path="${path}" sections="${sections.join(', ')}">`, ...chosen.map((part) => part.trim()), '</discussion_rules>'];
}

function discussionBlock(input, launched, session, request) {
  const read = (path) => { try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return null; } };
  // The input is kept at <plan set>/<stage>/<execution>/input.json.
  const ledger = session ? read(join(session, 'runtime/stakeholders', basename(resolve(launched.input_path, '../../..')), 'discussion.json')) : null;
  if (!ledger || ledger.version !== LEDGER_VERSION) return null;
  const recorded = JSON.stringify([ledger.intent, ledger.confirmed ?? null, ledger.issues, ledger.checks, ledger.interview?.answers ?? null]);
  const answers = (launched.answers_path && read(launched.answers_path) || []).filter((item) => !recorded.includes(item.question_id));
  const asked = (id) => { const result = read(join(session, 'runtime/executions', String(id).split(':')[0], 'result.json')); return (result?.questions ?? result?.result?.questions ?? []).find((question) => question.question_id === id)?.title; };
  const confirmed = intentConfirmed(ledger), missing = openRounds(ledger), open = ledger.issues.filter((issue) => !issue.decision);
  const talking = interviewOpen(ledger), summed = talking && answers.some((item) => item.question_id === ledger.interview.summary);
  const next = summed ? 'the user answered the question that confirms the interview: record it with `confirm`; when the answer says that more is missing, go on with `interview` instead (section 0b)'
    : talking ? 'the interview goes on: record the answers with `interview` and ask what follows from them (section 0b)'
    : !confirmed ? 'the user has not confirmed the intent: record an answer to it with `confirm`, or ask for the confirmation (section 0)'
    : missing.length || !ledger.issues.length ? 'the rounds are not finished: run `plan` and go on from there (sections 1 to 3)'
      : open.length ? `${open.map((issue) => issue.issue_id).join(', ')} wait for the user: record the answers with \`decide\`, or ask (section 4)`
        : 'every issue is decided: record an answer listed above with `decide`, which also runs the intent check (section 5), and submit';
  const instructed = input.context?.user_revision === true && request !== RERUN_FEEDBACK;
  return ['<discussion_record>', 'A discussion of this idea is recorded. Take it over: do not read the attachment or the documents again and do not run `start`. The commands below are those of `node .harness/scripts/harness-stakeholder-discussion.mjs`.',
    ...(instructed ? intentLines(ledger) : []),
    ...(ledger.interview && (talking || instructed) ? ['The interview so far:', ...interviewLines(ledger).map((item) => `- ${item}`)] : []),
    // A named issue comes with its rule, so nobody searches the document for it.
    ...[...carriedDecisions(ledger), ...ledger.issues].map((issue) => `- ${issue.issue_id} ${issue.name}: ${issue.decision ? instructed && String(request).includes(issue.issue_id) ? decisionText(issue) : 'decided' : 'open'}`),
    ...(confirmed && !talking && open.length ? ['The parts under discussion:', ...ledger.ideas.filter((idea) => !idea.discussed).map((idea) => `- ${idea.id} ${idea.name}`)] : []),
    ...(answers.length ? ['Answers of the user not recorded yet:', ...answers.map((item) => `- ${item.question_id}${asked(item.question_id) ? ` (asked: ${asked(item.question_id)})` : ''}: ${item.answer}`)] : []),
    `Next: ${instructed ? 'the user started this run with an instruction (feedback_path): carry it out. When it only changes or details a decided issue, record it with `decide` (section 4: `rule` when a sentence of the decided rule is no longer true, `adds` when all of it stays true) and discuss nothing. When it brings a new goal, or something the person using the service goes through that nobody discussed, start with `interview` (section 0b), never with `confirm`. When it only adds a condition or asks to discuss again, run `node .harness/scripts/harness-stakeholder-discussion.mjs confirm --restart true --execution-id <id> --input <file>`; the file has `source` `feedback`, new items in `changes` (a confirmed item is not written over), the part of the idea they bring in `ideas`, and in `handled` one entry for `feedback` and one for each answer above: the decisions above stay, and only what the change opens is discussed; read the rest of the discussion rules for it. Otherwise, ' : ''}${next}.`, '</discussion_record>', ...discussionRules(talking ? ['0b', ...(summed ? ['1'] : [])] : !confirmed ? null : missing.length || !ledger.issues.length ? ['1', '2 and 3', '4', '5'] : [...(instructed ? ['0b'] : []), '4', '5'])];
}

export const ASSIGNMENT_FILE = 'assignment.md';

// `launched` carries stage_id, execution_id, guide, input_path, schema_path and optional answers/draft references;
// Codex also agent_id and receive_command. The Claude text is the original worker prompt, unchanged.
// A Codex worker reads the file through an exec tool that cuts long output, so the file is sized to be read whole by one `cat`.
export const CODEX_ASSIGNMENT_BUDGET_CHARS = 24000;
// One exec output is cut well above this, so a guide range of at most this size is read whole.
export const GUIDE_RANGE_CHARS = 12000;

// Consecutive line ranges covering the whole guide: whole sections where they fit, a longer section split by lines.
export function guideReadRanges(text, limit = GUIDE_RANGE_CHARS) {
  const lines = String(text).replace(/\n$/, '').split('\n'), heads = headingRanges(text);
  const size = (from, to) => lines.slice(from - 1, to).join('\n').length + 1;
  const starts = [...new Set([1, ...heads.map((h) => h.from)])];
  const ranges = [];
  starts.forEach((start, i) => {
    const end = (starts[i + 1] ?? lines.length + 1) - 1, last = ranges.at(-1);
    if (last && size(last.from, end) <= limit) { last.to = end; return; }
    let from = start;
    for (let n = start + 1; n <= end; n += 1) if (size(from, n) > limit) { ranges.push({ from, to: n - 1 }); from = n; }
    ranges.push({ from, to: end });
  });
  return ranges.map((r) => ({ ...r, headings: heads.filter((h) => h.from >= r.from && h.from <= r.to && h.level <= 3).map((h) => `${'#'.repeat(h.level)} ${h.title}`) }));
}
const NOT_INLINED = 'read it when the GUIDE step that needs it begins';

const GAP_RESULT_LIMIT = 6000;

// A reopened stage reads the dependency-gap result of the blocked run; it is inlined so the worker need not resolve its base.
function gapResultPath(input, bases) {
  const ref = (input.input_refs || []).find((item) => item?.kind === 'dependency_gap_result');
  const base = ref && bases[ref.base || 'workspace'];
  return base && typeof ref.path === 'string' ? join(base, ref.path) : null;
}

// The whole result, unclipped; '' when it cannot be read.
function gapContent(input, bases) {
  try { return readFileSync(gapResultPath(input, bases), 'utf8'); } catch { return ''; }
}

function gapResultBlock(input, bases) {
  const path = gapResultPath(input, bases);
  if (!path) return null;
  let text;
  try { text = readFileSync(path, 'utf8'); } catch { return [`<dependency_gap_result path="${path}" not-inlined="the file could not be read; read it by this absolute path"/>`]; }
  const cut = text.length > GAP_RESULT_LIMIT;
  return [`<dependency_gap_result path="${path}"${cut ? ` truncated="first ${GAP_RESULT_LIMIT} of ${text.length} characters; read the rest by this absolute path"` : ''}>`, cut ? text.slice(0, GAP_RESULT_LIMIT) : text, '</dependency_gap_result>'];
}

const USER_REVISION_LIMIT = 3000;

// The request a reopened stage got, unclipped; null when this execution is not a user revision.
function userRevisionRequest(root, input, launched) {
  if (!launched.feedback_path) return null;
  let request;
  try { request = JSON.parse(readFileSync(resolve(root, launched.feedback_path), 'utf8'))?.feedback; } catch { return null; }
  if (input.context?.user_revision !== true && request !== RERUN_FEEDBACK) return null;
  return typeof request === 'string' && request.trim() ? request.trim() : null;
}

// request-items.mjs checks the list at receive.
const REQUEST_ITEMS_LINE = 'Work through the request one item at a time (a row it names is one item) and list every item in `result.request_items`: `done`, `already_met` or `not_done`, the last two with a reason. completed / OK is accepted only without `not_done`; if you cannot finish an item, submit failed / EXECUTION_ERROR with it as `not_done`, which Harness accepts and shows the user.';

// A reopened stage's request is this execution's work; the feedback file alone only lists it as a path, which workers read and skip.
function userRevisionBlock(text, skill) {
  if (!text) return null;
  if (text === RERUN_FEEDBACK) return `${RERUN_FEEDBACK} Do not edit a document up front: run the section self-checks and start the reviewers this assignment asks for on the current text, then change only what a self-check, a gate or a reviewer names. If nothing is named, submit the documents as they are.`;
  const clipped = text.length > USER_REVISION_LIMIT ? `${text.slice(0, USER_REVISION_LIMIT)} ... (clipped; the full request is in feedback_path)` : text;
  return `User revision — the user reopened this stage with this request; doing it is this execution's work: ${clipped}\nApply it to every place it covers in the documents before starting any reviewer, even when that touches many rows; a submission without it is not complete. Gate errors and reviewer findings come in addition to it, never instead.${skill === 'tactical-design' ? `\n${REQUEST_ITEMS_LINE}` : ''}`;
}

// What the user said when they let the stage run again. The feedback file alone is only a path, which a worker skipped.
function userWordsBlock(root, launched, shown = null) {
  if (!launched.feedback_path) return null;
  let feedback;
  try { feedback = JSON.parse(readFileSync(resolve(root, launched.feedback_path), 'utf8'))?.feedback; } catch { return null; }
  const words = userWordsIn(feedback).filter((text) => !shown?.includes(text));
  if (!words.length) return null;
  const all = words.map((text) => `- ${text.length > USER_REVISION_LIMIT ? `${text.slice(0, USER_REVISION_LIMIT)} ... (clipped; the full words are in feedback_path)` : text}`).join('\n');
  return `The user let this stage run again with these words, newest first. Every decision or correction in them is part of this execution's work, in addition to the gap or feedback, and wins over what that says. Look for each one in the document itself; do not call the document unchanged or complete while one is missing:\n${all}`;
}

// The design documents these stages edit are large; without their headings a worker spends many calls searching for sections.
const INDEXED_DOCUMENTS = {
  'tactical-design': (id) => [`docs/specs/${id}/requirements.md`, `docs/specs/${id}/event-storming.md`, `docs/specs/${id}/tactical-design.md`, `docs/specs/${id}/domain-model.md`],
  interface: (id) => ['technology', 'ui', 'api', 'data'].map((name) => `docs/implementation/${id}/${name}.md`),
};
// A Codex assignment has to be read whole, so its index is shorter.
const INDEX_LINE_LIMIT = 300, CODEX_INDEX_LINE_LIMIT = 120;
const ID_TOKEN = /(?<![A-Za-z0-9_-])[A-Z]{1,8}(?:-[A-Z0-9]+)*-\d+(?![A-Za-z0-9_-])/g;

// Real stage inputs carry no plan_set_id; it comes from the worktree record. cliContext rather than resolveCommandContext:
// the latter rejects a caller whose cwd is not the worktree, which would silently drop the index.
function workspacePlanSetId(root) {
  try { return cliContext(root).plan_set_id; } catch { return null; }
}

// The documents at their canonical paths, the execution's draft copy first when it has one.
function readDocuments(root, launched, paths) {
  return paths.flatMap((path) => {
    const draft = launched.document_draft_root ? join(launched.document_draft_root, path) : null;
    for (const [shown, file] of [...(draft ? [[draft, draft]] : []), [path, join(root, path)]]) {
      try { return [{ path: shown, text: readFileSync(file, 'utf8') }]; } catch {}
    }
    return [];
  });
}

function documentIndexBlock(root, input, launched, limit) {
  const planSetId = input.context?.plan_set_id || workspacePlanSetId(root);
  const stages = Object.keys(INDEXED_DOCUMENTS).filter((stage) => stageCovers(launched.stage_id, stage));
  if (!planSetId || !stages.length) return null;
  const documents = readDocuments(root, launched, stages.flatMap((stage) => INDEXED_DOCUMENTS[stage](planSetId)))
    .map((d) => ({ ...d, headings: headingRanges(d.text) }));
  if (!documents.length) return null;
  // Deepest headings go first; `##` and above are always listed.
  let depth = 6;
  const count = () => documents.reduce((n, d) => n + d.headings.filter((h) => h.level <= depth).length, 0);
  for (const next of [3, 2]) if (count() > limit) depth = next;
  const index = documents.flatMap((d) => [`${d.path} (${d.text.replace(/\n$/, '').split('\n').length} lines)`, ...d.headings.filter((h) => h.level <= depth).map((h) => `  ${h.from}-${h.to} ${'#'.repeat(h.level)} ${h.title.slice(0, 80)}`)]);
  return [
    '<document_index>',
    "Read these documents by the line ranges below (`sed -n 'FROM,TOp' <path>`) instead of searching or reading whole files; ranges are as of the start and shift after your own edits.",
    ...index,
    '</document_index>',
  ];
}

// What a gap reopen asks for is in the blocked run's gap fields, not in the rest of its result.
function gapText(text) {
  try {
    const value = JSON.parse(text), holder = value?.dependency_gap ? value : value?.result;
    if (holder?.dependency_gap) return JSON.stringify([holder.dependency_gap, holder.scope_extensions ?? []]);
  } catch {}
  return text;
}

const FOCUS_ID_LIMIT = 40, FOCUS_LOCATION_LIMIT = 1500;
const REQUIREMENTS_DOCUMENTS = (id) => ['md', 'json'].map((type) => `docs/specs/${id}/requirements.${type}`);

// A reopened stage has a narrow task; without this a worker reads its references and documents whole, and every later call re-sends them.
function focusBlock(root, input, launched, gap, request) {
  if (gap === null && !request) return null;
  const ids = [...new Set([gap === null ? '' : gapText(gap), request ?? ''].join('\n').match(ID_TOKEN) ?? [])].slice(0, FOCUS_ID_LIMIT);
  const planSetId = input.context?.plan_set_id || workspacePlanSetId(root);
  const requirements = stageCovers(launched.stage_id, 'requirements');
  const indexed = Object.keys(INDEXED_DOCUMENTS).filter((stage) => stageCovers(launched.stage_id, stage));
  let paths = !planSetId ? [] : requirements ? REQUIREMENTS_DOCUMENTS(planSetId) : indexed.flatMap((stage) => INDEXED_DOCUMENTS[stage](planSetId));
  if (!paths.length) paths = Object.keys(input.context?.workspace?.document_index ?? {});
  const locations = !ids.length ? [] : readDocuments(root, launched, paths).map((d) => idLocations({ text: d.text, ids, path: d.path })).filter((d) => d.ranges.length)
    .map((d) => { const line = locationsText([d]); return line.length > FOCUS_LOCATION_LIMIT ? `${line.slice(0, line.lastIndexOf(';', FOCUS_LOCATION_LIMIT))}; ... (more; search these ids in this file)` : line; });
  const what = gap !== null && request ? 'the dependency gap and the user request' : gap !== null ? 'the dependency gap' : 'the user request';
  const lines = [
    '<focus>',
    request === RERUN_FEEDBACK && gap === null ? 'No change was requested. Change only what a self-check, a gate or a reviewer names.' : `This is a reopen for a narrow reason. Change only what ${what} covers; gate errors and reviewer findings still apply.`,
    ...(ids.length ? [`Ids named: ${ids.join(', ')}`] : []),
    ...(locations.length ? ["Where they occur (line ranges as of the start; `sed -n 'FROM,TOp' <path>`):", ...locations] : []),
    'Follow the GUIDE sections for the steps you perform (if the GUIDE is not inlined, read only those sections, by the headings listed). Read references only for the items you change. Do not read whole reference files or dump whole documents or JSON up front.',
    ...(requirements ? ['The requirements references (template.md, coverage.md) apply to the changed items only.'] : []),
    '</focus>',
  ];
  return { lines, ids };
}

// A focused run gets no reference text and no whole-file pointer, only line ranges to open: the sections whose heading names the
// kind of a focused id (`INV` of INV-44) or whose text names the id, else every heading. Headings inside code fences count,
// because the templates draw the document shape in a fence.
function referenceIndexBlocks(root, stage, ids) {
  const kinds = [...new Set(ids.map((id) => id.replace(/-\d+$/, '').split('-')[0]))];
  const word = (values) => values.length ? new RegExp(`(?<![A-Za-z0-9_-])(?:${values.join('|')})(?![A-Za-z0-9_])`) : null;
  const byKind = word(kinds), byId = word(ids);
  return (STAGE_REFERENCES[stage] ?? []).flatMap(({ path }) => {
    let text;
    try { text = readFileSync(join(root, path), 'utf8'); } catch { return []; }
    const lines = text.replace(/\n$/, '').split('\n');
    const headings = headingRanges(lines.map((line) => (/^\s*(```|~~~)/.test(line) ? '' : line)).join('\n'));
    // Each entry ends before the next heading, so no entry stands for the whole file.
    const sections = headings.map((h, k) => ({ ...h, to: (headings[k + 1]?.from ?? lines.length + 1) - 1 }));
    const relevant = ids.length ? sections.filter((s) => byKind.test(s.title) || byId.test(lines.slice(s.from - 1, s.to).join('\n'))) : [];
    return [
      `<reference_index path="${path}" shows="${relevant.length ? 'sections naming the focused ids' : 'every heading'}">`,
      ...(relevant.length ? relevant : sections).map((s) => `  ${s.from}-${s.to} ${'#'.repeat(s.level)} ${s.title.slice(0, 80)}`),
      '</reference_index>',
    ];
  });
}

const GUIDE_NOTE = '{guide-note}';
// Said here once for every stage that writes documents: in the templates of single documents it was missing from each new one.
const RESULT_ONLY = 'Documents: a document holds this stage\'s result as it is now, for whoever builds on it. How it was reached is not part of it: no review or check records, points considered and settled, open questions, reasons for an edit, history or progress. Such things go into the submission (`questions`, `result.summary`) or the separate record file the guide names; only a section the guide\'s template asks for is an exception.';

// A requirements run that only brings answers, or a request that names its entries, gets the activities they concern and a guide of its own.
const NARROW_GUIDE = '.harness/internal-skills/requirements/references/narrow-change.md';
function narrowChange(root, launched) {
  if (launched.stage_id !== 'requirements' || !existsSync(join(root, NARROW_GUIDE))) return null;
  try {
    const input = JSON.parse(readFileSync(launched.input_path, 'utf8')), { context = {} } = input;
    // What event storming handed back is decided by the user already: the entries it names are all this run has to read.
    const decided = context.reopen?.reason === 'dependency_gap' && context.reopen.blocked_stage === 'tactical-design' ? decidedGaps(root, context.plan_set_id || workspacePlanSetId(root)) : null;
    if (decided && !launched.answers_path) return revisionBrief({ root, planSetId: context.plan_set_id || workspacePlanSetId(root), request: decided, draftRoot: context.previous_document_draft_root ?? null, decided: true });
    if (context.reopen || context.revalidation_mark || (input.input_refs || []).some((item) => item?.kind === 'dependency_gap_result')) return null;
    const planSetId = context.plan_set_id || workspacePlanSetId(root), answered = launched.answers_path && existsSync(launched.answers_path);
    // A discussion result that is not written down yet is no narrow change, whichever rules the request names: its worker has to read it.
    const said = (name) => { const path = [context.previous_document_draft_root, root].filter(Boolean).map((base) => join(base, 'docs/specs', planSetId, name)).find((file) => existsSync(file)); return path ? readFileSync(path, 'utf8') : ''; };
    if (decisionsNotCarried(said('stakeholder-analysis.md'), `${said('requirements.md')}\n${said('requirements-review.md')}`).length) return null;
    const asked = context.user_revision && !answered ? userRevisionRequest(root, input, launched) : null;
    if (context.user_revision) return !asked || asked === RERUN_FEEDBACK ? null : revisionBrief({ root, planSetId, request: asked, draftRoot: context.previous_document_draft_root ?? null });
    return !answered ? null : answerBrief({ root, planSetId, answers: JSON.parse(readFileSync(launched.answers_path, 'utf8')), draftRoot: context.previous_document_draft_root ?? null });
  } catch { return null; }
}

const DISCUSSION_NOTE = 'This is what stakeholder-analysis.md settled since requirements.md was written, and the present text and review rows of the activities it changes. It takes the place of reading those two documents and the results of earlier executions: open a document only for lines that are not here, all of them in one call, then write the changes.';
function newerDiscussion(root, launched) {
  try { const { context = {} } = JSON.parse(readFileSync(launched.input_path, 'utf8')); return discussionBrief({ root, planSetId: context.plan_set_id || workspacePlanSetId(root), draftRoot: context.previous_document_draft_root ?? null }); } catch { return null; }
}

// The first part of tactical design runs on its own short guide; nothing of the design itself is handed out before it is confirmed.
function tacticalContext(launched, flag) {
  if (launched.stage_id !== 'tactical-design') return false;
  try { return JSON.parse(readFileSync(launched.input_path, 'utf8')).context?.[flag] === true; } catch { return false; }
}

export function buildAssignment(root, launched, { provider = 'claude-code', helpers = [], deciderCount = 0, reviewLine = '', deciderLine = '', researchLine = '' } = {}) {
  // `codex`: the worker submits by itself (worker-port.mjs); the name is older than the port.
  const port = workerPort(provider), codex = Boolean(port);
  const brief = narrowChange(root, launched);
  const discussed = brief || launched.stage_id !== 'requirements' ? null : newerDiscussion(root, launched);
  if (brief) launched = { ...launched, guide: join(root, NARROW_GUIDE) };
  // One part of the design at a time has a short guide of its own too; it reads the sections of the large one when it needs them.
  const byPart = tacticalContext(launched, 'design_by_part'), storming = byPart || tacticalContext(launched, 'event_storming');
  if (storming) launched = { ...launched, guide: join(root, byPart ? DESIGN_PARTS_GUIDE : EVENT_STORMING_GUIDE) };
  if (storming) { researchLine = ''; deciderLine = ''; deciderCount = 0; }
  // Only the end of the design is reviewed: a run that stops for the user before it is told nothing about reviewers.
  if (storming && !(launched.answers_path && openDesignPart(root, workspacePlanSetId(root)) === 'application-service')) reviewLine = '';
  const guide = stripSkillDeclaration(readFileSync(launched.guide, 'utf8')).trim();
  const input = JSON.parse(readFileSync(launched.input_path, 'utf8'));
  if (TICKET_DRIVEN_STAGES.has(launched.stage_id)) delete input.scope;
  if (launched.stage_id === 'discover') discoverInput(input);
  // The runner's own record of which rules and files the stage depends on.
  if (input.context) delete input.context.requirement_input_scope;
  const schema = inlineSchema(JSON.parse(readFileSync(launched.schema_path, 'utf8')));
  let references = storming ? [] : referenceBlocks(root, launched.stage_id);
  const checklist = brief || storming ? [] : checklistBlock(root, launched.stage_id);
  // List only the helper types this stage's own guide, references or checklist name: an unrelated type invites a worker to start it,
  // and every started helper takes one of the limited agent threads.
  const named = [guide, JSON.stringify(references ?? ''), JSON.stringify(checklist ?? '')].join('\n');
  helpers = helpers.filter((helper) => named.includes(helper.agent_type));
  // The workspace root is written once; the files the prompt already includes are given relative to it.
  const inRoot = (path) => { const below = relative(root, path); return below && !below.startsWith('..') && !isAbsolute(below) ? below : path; };
  // A stored input can name only the control session; a top-level stage's session is that one.
  const sessionBase = input.session_directory || input.context?.control_session_directory || null;
  const controlBase = input.context?.control_session_directory || sessionBase;
  const refBases = [`\`base: workspace\` = ${root}`, ...(sessionBase ? [`\`base: session\` = ${sessionBase}`] : []), ...(controlBase && controlBase !== sessionBase ? [`\`base: control_session\` = ${controlBase}`] : [])];
  const gapBlock = gapResultBlock(input, { workspace: root, session: sessionBase, control_session: controlBase });
  const gap = (input.input_refs || []).some((item) => item?.kind === 'dependency_gap_result') ? gapContent(input, { workspace: root, session: sessionBase, control_session: controlBase }) : null;
  const request = userRevisionRequest(root, input, launched);
  const focus = brief || storming ? null : focusBlock(root, input, launched, gap, request);
  if (focus || brief) references = [];
  const referenceIndex = focus ? referenceIndexBlocks(root, launched.stage_id, focus.ids) : [];
  const revisionBlock = userRevisionBlock(request, input.skill), wordsBlock = userWordsBlock(root, launched, revisionBlock);
  const discussion = launched.stage_id === 'discover' ? discussionBlock(input, launched, sessionBase, request) : null;
  const indexBlock = brief || storming ? null : documentIndexBlock(root, input, launched, codex ? CODEX_INDEX_LINE_LIMIT : INDEX_LINE_LIMIT);
  const lines = [
    `Run the Harness stage \`${launched.stage_id}\`.`,
    `- workspace_root: ${root} (guide, input_path and schema_path below are relative to it)`,
    `- ref bases (absolute directories for the input_refs \`base\` values): ${refBases.join(', ')}`,
    `- execution_id: ${launched.execution_id}`,
    ...(codex && launched.receive_command ? [`- agent_id: ${launched.agent_id}`, `- receive_command: ${launched.receive_command}`] : []),
    `- guide: ${inRoot(launched.guide)}`,
    `- input_path: ${inRoot(launched.input_path)}`,
    `- schema_path: ${inRoot(launched.schema_path)}`,
    ...(launched.answers_path ? [`- answers_path: ${launched.answers_path}`] : []),
    ...(launched.requirements_draft_path ? [`- requirements_draft_path: ${launched.requirements_draft_path}`] : []),
    ...(launched.previous_document_draft_root ? [`- previous_document_draft_root: ${launched.previous_document_draft_root}`] : []),
    ...(launched.feedback_path ? [`- feedback_path: ${launched.feedback_path}`] : []),
    ...(launched.document_draft_root ? [`- document_draft_root: ${launched.document_draft_root}`] : []),
    ...(launched.browser_environment_path ? [`- browser_environment_path: ${launched.browser_environment_path}`] : []),
    ...(codex && helpers.length ? port.helpers ? [port.helperIntro, ...[...new Map(helpers.map((helper) => [helper.agent_type, helper])).values()].map(port.helpers)] : ['Helper agents: pass exactly these values to spawn_agent, for every start of that agent_type (including reviewers started before completion). Call `spawn_agent` as a direct tool call, not from inside `exec`. These values are the explicit override that the tool description asks for, so set `model` and `reasoning_effort` exactly as listed even though the tool says to omit them by default. If `spawn_agent` fails with an agent thread limit, wait for a running helper to finish with `wait_agent` and start the next one afterwards; a thread limit is not an environment block. When a helper has returned its final result and you have read it, close it with `close_agent` if that tool is available to you, so finished helpers do not occupy threads; skip this when the tool is not offered. Do not return ENVIRONMENT_UNAVAILABLE unless a `spawn_agent` call itself failed for another reason; quote its error in the summary.', ...helpers.map((helper) => `- agent_type "${helper.agent_type}"${helper.task_name ? ` with task_name "${helper.task_name}"` : ''}, fork_turns "${helper.fork_turns}", model "${helper.model}", reasoning_effort "${helper.reasoning_effort}"`)] : []),
    ...(storming && launched.answers_path && (reviewLine || deciderLine || deciderCount || researchLine) ? ['The next lines are for the design parts they name only, when their turn comes:'] : []),
    ...(codex && reviewLine ? [`${reviewLine}.`] : []),
    ...(codex && deciderLine ? [deciderLine] : []),
    ...(codex && !deciderLine && deciderCount > 0 ? [`When you decide boundaries, start ${deciderCount} invariant_boundary_decider helper${deciderCount > 1 ? 's' : ''} in parallel, only after domain-model passes its section self-check; Harness hands each its share of the rule ids.`] : []),
    ...(researchLine ? [researchLine] : []),
    ...(revisionBlock ? ['', revisionBlock] : []),
    ...(wordsBlock ? ['', wordsBlock] : []),
    ...(focus ? ['', ...focus.lines] : []),
    ...(discussion ? ['', ...discussion] : []),
    ...(indexBlock ? ['', ...indexBlock] : []),
    ...(brief ? ['', '<change_brief>', brief, '</change_brief>'] : []),
    ...(discussed ? ['', '<discussion_brief>', DISCUSSION_NOTE, '', discussed, '</discussion_brief>'] : []),
    '',
    ...(stageDocumentPolicy(launched.stage_id, 'any') ? [RESULT_ONLY] : []),
    'The guide, input and schema are included below in full except where the schema says otherwise: do not read those files again.' + (codex ? ' A block marked not-inlined is not in this file: read its file when you need it. Read this file whole with a single `cat`. If the tool truncates the output, read the missing portions in line ranges until the entire assignment is available; one line (the input JSON) can be longer than the output limit, so read such a line by byte ranges (`tail -c +<start> <file> | head -c 8000`, advancing `<start>` by 8000) until its end; truncation alone is not INPUT_MISSING or ENVIRONMENT_UNAVAILABLE. A `truncated output` warning means only that one command was cut, not that your context is full: read a large document by its headings (`grep -n "^#"`) and line ranges (`sed -n`); its size is never a reason to return blocked, INPUT_MISSING or DEPENDENCY_INCOMPLETE.' : '') + (references.length ? ' The `<reference>` blocks below hold the references this stage always needs (only the sections it uses where a file is long): references included below must not be read again' + (codex ? ', except a `not-inlined` reference, which you read by its path when the GUIDE step that needs it begins.' : '.') : '') + (referenceIndex.length ? " The `<reference_index>` blocks below list line ranges of this stage's references: open only the sections for the items you are changing (`sed -n 'FROM,TOp' <path>`)" + (codex ? '' : ' or Read with offset/limit') + ', never a whole reference file.' : '') + ' Relative links in the guide resolve from its directory. `context.workspace` in the input already holds the workspace check, the document paths and the source overview.' + (focus ? ' In your first turn read only what the `<focus>` block calls for, in parallel.' : READ_BY_STEP_STAGES.has(launched.stage_id) ? ' Open a document or a reference only at the GUIDE step that names it, not up front.' : ' In your first turn read every document and guide reference you need in parallel, by these paths.') + ' Documents listed in `context.workspace.document_index` are large: read their index file, then only the sections you need with line ranges (Read offset/limit, or `sed -n`); never read such a document whole.' + (launched.document_draft_root ? ' Write completed documents under document_draft_root at their canonical relative paths.' : ''),
    codex
      ? 'Submission: pipe the one JSON object that matches the schema to the exact `receive_command` above (if the caller later sends you another agent_id and receive_command, use those), on standard input (a quoted heredoc), and wait for `received` before replying. If it answers NOT_BOUND, the caller has not bound you yet: run the same command again after a short wait. If Harness answers with format or gate errors, fix only what they name (read the feedback file when one is given) and submit again to the same command. Run any Harness command yourself; never ask the caller to run one.' + port.submitted
      : 'Submission: there is no receive command and you do not bind or finish anything. Your final message must be exactly one JSON object that matches the schema, with no prose around it. Harness records it when you stop and runs the gates itself. If it answers with format or gate errors you continue: fix only what they name (read the feedback file when one is given) and reply again with the whole corrected JSON object. Run any Harness command yourself; never ask the caller to run one.',
    '', '<guide>', guide, '</guide>',
    '', '<input>', JSON.stringify(input), '</input>',
    ...(gapBlock ? ['', ...gapBlock] : []),
    '', SCHEMA_NOTE, '<schema>', JSON.stringify(schema), '</schema>',
    ...(references.length ? ['', ...references] : []),
    ...(referenceIndex.length ? ['', ...referenceIndex] : []),
    ...(checklist.length ? ['', ...checklist] : []),
    '', codex
      ? 'After your last document write, submit with the receive_command; make no tool call that does nothing (no `echo`, `true` or other no-op command) before it.'
      : 'After your last document write, your next output is the final JSON text itself, with no tool call in between (no `echo`, `true` or other no-op command); an empty Bash result means the write succeeded.',
  ];
  if (!codex) return lines.join('\n');
  // Still over budget once every reference is a pointer: the input, then the schema, become path pointers too (each is one long line).
  const pointer = (tag, path) => `<${tag} path="${path}" not-inlined="read this file before the step that needs it"/>`;
  const shrink = (text, pairs) => {
    for (const [open, close, replacement, least = 3000] of pairs) {
      // Leaves room for the sentence finish() adds to the guide pointer.
      if (text.length <= CODEX_ASSIGNMENT_BUDGET_CHARS - 200) break;
      const from = text.indexOf(open), to = text.indexOf(close, from);
      if (from >= 0 && to - from > least) text = text.slice(0, from) + replacement + text.slice(to + close.length);
    }
    return text;
  };
  // The guide is the largest block; a worker reads it from its file, guided by this outline of its headings. Every further call sends the whole
  // conversation again, so the ranges are read together; each has its own output, which keeps it under the size at which output is cut.
  const ranges = guideReadRanges(readFileSync(launched.guide, 'utf8'));
  const outline = ranges.map((r, i) => `  ${i + 1}. lines ${r.from}-${r.to}${r.headings.length ? `: ${r.headings.join('; ')}` : ''}`);
  const guidePointer = `<guide path="${launched.guide}" not-inlined="read the guide from its file: ${focus ? 'read the first range, then only the ranges for the steps you perform, in order' : 'these ranges in order'}, all of them at once: one sed -n command per range, started together in a single tool call, with no other file or command; then do ${focus ? 'those' : 'its'} steps in the order it gives.${GUIDE_NOTE}">\n${outline.join('\n')}\n</guide>`;
  // Said only for the blocks that stayed in this file.
  const finish = (value) => {
    const kept = ['input', 'schema'].filter((tag) => value.includes(`\n<${tag}>\n`));
    const note = kept.length ? ` The ${kept.join(' and ')} ${kept.length > 1 ? 'are' : 'is'} already in this file: do not read ${kept.map((tag) => `${tag}_path`).join(' or ')}${kept.includes('schema') ? ' unless the schema itself sends you there' : ''}.` : '';
    return value.replace(GUIDE_NOTE, () => note);
  };
  const pairs = [['<guide>', '</guide>', guidePointer, 12000], ['<input>', '</input>', pointer('input', launched.input_path)], ...(stageCovers(launched.stage_id, ASKING_STAGES) ? [] : [['<schema>', '</schema>', pointer('schema', launched.schema_path)]])];
  if (!references.length) return finish(shrink(lines.join('\n'), pairs));
  // Over budget: the largest inlined reference becomes a path pointer, until the file fits or none is left to demote.
  const entries = [];
  for (let i = 0; i < references.length; i += 3) entries.push({ open: references[i], body: references[i + 1], inlined: true });
  const render = () => entries.flatMap((e) => (e.inlined ? [e.open, e.body, '</reference>'] : [e.open.replace(/>$/, ` not-inlined="${NOT_INLINED}"/>`)]));
  const compose = () => { const at = lines.indexOf(references[0]); return [...lines.slice(0, at), ...render(), ...lines.slice(at + references.length)].join('\n'); };
  let text = compose();
  while (text.length > CODEX_ASSIGNMENT_BUDGET_CHARS) {
    const largest = entries.filter((e) => e.inlined).sort((x, y) => y.body.length - x.body.length)[0];
    if (!largest) break;
    largest.inlined = false;
    text = compose();
  }
  return finish(shrink(text, pairs));
}

// Writes the assignment next to the execution's other files (owner-only, never through a link) and returns its absolute path.
export async function writeAssignmentFile({ session, executionId, directory, text }) {
  const relative = `runtime/executions/${executionId}/${ASSIGNMENT_FILE}`;
  await assertWorkspaceTarget(session, relative);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const path = join(directory, ASSIGNMENT_FILE);
  const file = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW, 0o600);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.nlink !== 1) throw new Error('Unsafe worker assignment file');
    await file.writeFile(text);
  } finally { await file.close(); }
  return path;
}
