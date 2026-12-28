// The one place that makes and reads Harness identifiers. An id says what it names, so nobody has to open or guess it, and
// no agent composes one:
//
//   <stage>-<kind>[-<subject>]-<number>[-<check>]
//   tactical-design-run-001-kmt                          one execution of the tactical-design stage
//   tactical-design-result-code-researcher-01            the result file of the first code_researcher of that execution
//
// Random UUIDs were copied wrongly: an execution id and the worktree id next to it in the same path were merged into one
// (`…a965-9c154e81a134` + `…a020-9f9db06f1f27` -> `…a965-9f9db06f1f27`). The check letters hold no hex digit, so they cannot be
// merged with a UUID, and a mistyped number names nothing instead of another execution.
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { sessionDirectory, sessionOutputPath } from './session-output.mjs';

// `claimed` kinds are unique in the workspace and carry check letters; the others are numbered inside their execution.
export const ID_KINDS = {
  run: { meaning: 'one execution of a stage', location: '.io/runtime/executions/<id>/', claimed: true },
  answers: { meaning: 'the answers of one setup session', location: '.io/runtime/setup/<id>/answers.json', claimed: true },
  start: { meaning: 'what Harness handed a helper agent at its start', location: '.io/runtime/executions/<execution id>/start-context/<id>.md', claimed: false },
  result: { meaning: 'the complete result a helper agent wrote', location: '.io/runtime/executions/<execution id>/helper-results/<id>.json|.txt', claimed: false },
};

const CHECK_LETTERS = 'ghkmnprstwxz';
const WORDS = '[a-z0-9]+(?:-[a-z0-9]+)*';
const FORM = new RegExp(`^(${WORDS}?)-(${Object.keys(ID_KINDS).join('|')})(?:-(${WORDS}?))?-(\\d{2,})(?:-([${CHECK_LETTERS}]{3}))?$`);
const LEGACY = new RegExp(`^(${WORDS}?)-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$`);
const words = (value) => String(value ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');

// -> { stage, kind, subject, number, check } or null. An id of an older version is { stage, legacy: true }.
export function parseId(id) {
  const m = FORM.exec(String(id ?? ''));
  if (m && Boolean(m[5]) === ID_KINDS[m[2]].claimed) return { stage: m[1], kind: m[2], subject: m[3] ?? null, number: Number(m[4]), check: m[5] ?? null };
  const old = LEGACY.exec(String(id ?? ''));
  return old ? { stage: old[1], legacy: true } : null;
}

export function formatId({ stage, kind, subject = null, number, scope = null }) {
  const spec = Object.hasOwn(ID_KINDS, kind) ? ID_KINDS[kind] : null;
  if (!spec) throw new Error(`Unknown id kind ${kind}; known kinds: ${Object.keys(ID_KINDS).join(', ')}`);
  if (words(stage) !== stage || !stage) throw new Error(`Invalid stage for an id: ${stage}`);
  if (!Number.isSafeInteger(number) || number < 1) throw new Error(`Invalid id number: ${number}`);
  const body = [stage, kind, ...(subject ? [words(subject)] : []), String(number).padStart(spec.claimed ? 3 : 2, '0')].join('-');
  let id = body;
  if (spec.claimed) {
    if (!scope) throw new Error(`An id of kind ${kind} needs the workspace it belongs to`);
    const digest = createHash('sha256').update(`${scope}\n${body}`).digest();
    id = `${body}-${[0, 1, 2].map((i) => CHECK_LETTERS[digest[i] % CHECK_LETTERS.length]).join('')}`;
  }
  const back = parseId(id);
  if (!back || back.legacy || back.stage !== stage || back.kind !== kind || back.subject !== (subject ? words(subject) : null)) throw new Error(`Stage "${stage}" and subject "${subject ?? ''}" make an ambiguous id: ${id}`);
  return id;
}

const names = (directory) => { try { return readdirSync(directory); } catch (error) { if (error.code === 'ENOENT') return []; throw error; } };

// The next unused id of a claimed kind. The claim is an exclusive file under runtime/ids, so parallel launches never share a
// number, and it outlives the execution directory, so a number is never given out again.
export function newId({ root, stage, kind = 'run', subject = null }) {
  if (!ID_KINDS[kind]?.claimed) throw new Error(`Ids of kind ${kind} are numbered inside an execution; ids to create: ${Object.keys(ID_KINDS).filter((k) => ID_KINDS[k].claimed).join(', ')}`);
  const scope = resolve(root), session = sessionDirectory(scope);
  const same = (name) => { const id = parseId(name); return id && !id.legacy && id.stage === stage && id.kind === kind && id.subject === (subject ? words(subject) : null) ? id.number : 0; };
  let number = Math.max(0, ...[...names(join(session, 'runtime/ids')), ...names(join(session, 'runtime/executions'))].map(same));
  for (;;) {
    const id = formatId({ stage, kind, subject, number: ++number, scope });
    try { writeFileSync(sessionOutputPath(scope, `runtime/ids/${id}`), '', { flag: 'wx', mode: 0o600 }); return id; } catch (error) { if (error.code !== 'EEXIST') throw error; }
  }
}

// The Codex task name of a stage's worker: the execution id itself, or for an id of an older version the stage and its last 8 characters.
export function codexTaskName(stageId, executionId) {
  const clean = (value) => words(value).replaceAll('-', '_');
  const id = parseId(executionId);
  if (id && !id.legacy) return clean(executionId);
  return `${clean(stageId) || 'stage'}_${clean(executionId).replaceAll('_', '').slice(-8)}`;
}

// Helper agents are numbered per type inside their execution: helper-ids/<type>-<number> holds the agent's own id.
const HELPER = /^([a-z0-9]+(?:-[a-z0-9]+)*)-(\d{2,})$/;
function findHelper(executionDirectory, agentId) {
  const directory = join(executionDirectory, 'helper-ids');
  for (const name of names(directory)) {
    const m = HELPER.exec(name);
    try { if (m && readFileSync(join(directory, name), 'utf8') === agentId) return { subject: m[1], number: Number(m[2]) }; } catch { /* another agent's claim in progress */ }
  }
  return null;
}
const readable = (executionDirectory) => { const id = parseId(basename(executionDirectory)); return id && !id.legacy ? id : null; };

export function claimHelper({ executionDirectory, agentId, agentType }) {
  if (!readable(executionDirectory) || typeof agentId !== 'string' || !agentId || !words(agentType)) return null;
  const found = findHelper(executionDirectory, agentId);
  if (found) return found;
  const directory = join(executionDirectory, 'helper-ids');
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  for (let number = 1; ; number++) {
    try { writeFileSync(join(directory, `${words(agentType)}-${String(number).padStart(2, '0')}`), agentId, { flag: 'wx', mode: 0o600 }); return { subject: words(agentType), number }; } catch (error) { if (error.code !== 'EEXIST') throw error; }
  }
}

// The file name (without extension) of a helper's file, or null when the execution or the helper predates these ids.
export function helperFileId({ executionDirectory, agentId, kind }) {
  const run = readable(executionDirectory);
  const helper = run && findHelper(executionDirectory, agentId);
  return helper ? formatId({ stage: run.stage, kind, ...helper }) : null;
}

export function explainId(id, { root = null } = {}) {
  const parsed = parseId(id);
  if (!parsed) return { id, valid: false, why: `Not a Harness id. Form: <stage>-<kind>[-<subject>]-<number>[-<check>], kinds: ${Object.keys(ID_KINDS).join(', ')}` };
  if (parsed.legacy) return { id, valid: true, legacy: true, stage: parsed.stage, meaning: `one execution of ${parsed.stage}, named by an older Harness version` };
  const spec = ID_KINDS[parsed.kind];
  return {
    id, valid: true, ...parsed, meaning: spec.meaning, location: spec.location.replace('<id>', id),
    ...(root && spec.claimed ? { issued: names(join(resolve(root), '.io/runtime/ids')).includes(id) } : {}),
  };
}
