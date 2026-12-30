import { createHash, randomUUID } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { lstat, mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, posix } from 'node:path';
import { sessionOutputPath } from './session-output.mjs';
import { REQUIREMENTS_STAGES, TACTICAL_DESIGN_STAGES, TACTICAL_IMPLEMENTATION_STAGES, TACTICAL_DESIGN_DOCUMENT, LEGACY_TACTICAL_DESIGN_DOCUMENT, stageCovers } from './worktree-stages.mjs';

const digest = (content) => createHash('sha256').update(content).digest('hex');
const executionPattern = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
const planSetPattern = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const maxFileBytes = 4 * 1024 * 1024;
const maxBatchBytes = 16 * 1024 * 1024;
const maxFiles = 128;
const generatedContractPath = (path) => ['docs/contracts/manifest.json', 'docs/contracts/architecture.html'].includes(path);
const issueDraftPath = /^runtime\/to-ticket\/drafts\/[A-Za-z0-9][A-Za-z0-9._-]*\.md$/;
// A refusal of what a worker submitted (drafts, inline artifacts): the submitter can repair it.
// `submission.code` lets finish return it to the same worker as a gate rejection and lets explainError name the worker's step.
export class StageSubmissionError extends Error {
  constructor(message, code = 'INVALID_STAGE_DOCUMENT_SUBMISSION') { super(message); this.submission = { code }; }
}
const invalidSubmission = (message) => new StageSubmissionError(message);

function draftRef(executionId) {
  if (!executionPattern.test(executionId || '')) throw new Error('Invalid document draft execution ID');
  return `runtime/executions/${executionId}/document-drafts`;
}

export function documentDraftRoot(root, executionId) {
  return join(root, '.io', draftRef(executionId), 'workspace');
}

export function contractDocumentOutputRoot(root, executionId) {
  return join(root, '.io', draftRef(executionId), 'generated');
}


function safeRelative(path) {
  if (typeof path !== 'string' || !path || path.includes('\\') || /[\u0000-\u001f]/.test(path)
      || path.split('/').some((part) => part === '' || part === '.' || part === '..')) throw invalidSubmission(`Invalid stage document path: ${path}`);
  return path;
}

async function fileInfo(path) {
  return lstat(path).catch((error) => { if (error.code === 'ENOENT') return null; throw error; });
}

async function regularFile(base, path) {
  const parts = safeRelative(path).split('/');
  let target = base;
  for (const [index, part] of parts.entries()) {
    target = join(target, part);
    const info = await fileInfo(target);
    if (!info) return null;
    if (index < parts.length - 1) {
      if (!info.isDirectory() || info.isSymbolicLink()) throw invalidSubmission(`Unsafe stage document directory: ${target}`);
    } else if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 || info.size > maxFileBytes) {
      throw invalidSubmission(`Stage document must be a regular unshared file of at most ${maxFileBytes} bytes: ${target}`);
    }
  }
  return target;
}

export async function resolveStageDocument(root, path, executionId) {
  safeRelative(path);
  if (executionId) {
    const session = join(root, '.io');
    const ref = draftRef(executionId);
    sessionOutputPath(root, `${ref}/workspace`, { create: false });
    const generated = generatedContractPath(path) && await regularFile(session, `${ref}/generated/${path}`);
    const deleted = await regularFile(session, `${ref}/deleted/${path}`);
    const draft = await regularFile(session, `${ref}/workspace/${path}`);
    if (deleted && draft) throw invalidSubmission(`Stage document has both a draft and a deletion: ${path}`);
    if (deleted) {
      if ((await fileInfo(deleted)).size) throw invalidSubmission(`Stage document deletion marker must be empty: ${path}`);
      return null;
    }
    if (generated) return generated;
    if (draft) return draft;
  }
  return join(root, path);
}

export async function resolveStageSessionDocument(root, path, executionId) {
  safeRelative(path);
  return sessionOutputPath(root, path, { create: false });
}

export async function readStageDocument(root, path, executionId) {
  const effective = await resolveStageDocument(root, path, executionId);
  return effective === null ? null : readFile(effective).catch((error) => { if (error.code === 'ENOENT') return null; throw error; });
}

async function draftFiles(root, executionId, area) {
  const base = sessionOutputPath(root, `${draftRef(executionId)}/${area}`, { create: false });
  const files = [];
  const walk = async (directory, prefix) => {
    const items = await readdir(directory, { withFileTypes: true }).catch((error) => { if (error.code === 'ENOENT') return []; throw error; });
    for (const item of items) {
      const path = safeRelative(posix.join(prefix, item.name));
      if (item.isDirectory()) await walk(join(directory, item.name), path);
      else {
        if (!item.isFile() || files.length >= maxFiles) throw invalidSubmission(`Invalid or excessive stage document drafts: ${path}`);
        files.push(path);
      }
    }
  };
  await walk(base, '');
  return files.sort();
}

export async function stageDocumentDrafts(root, executionId) {
  const [files, deletions] = await Promise.all(['workspace', 'deleted'].map((area) => draftFiles(root, executionId, area)));
  return [...files.map((path) => ({ path, deletion: false })), ...deletions.map((path) => ({ path, deletion: true }))];
}

// Canonical documentation authored by a workflow. Source, tests, and runner-owned state have their own lifecycles.
// `planIds` are the tickets one tactical-code execution implements; only the final `e2e` ticket may update the E2E section of EXEC.md.
export function isStageDocumentTarget(skill, planSetId, path, { planIds = [] } = {}) {
  if (!planSetPattern.test(planSetId || '') || typeof path !== 'string') return false;
  const spec = `docs/specs/${planSetId}/`;
  // ADR-016 D5: requirements.json belongs with requirements.md; tactical-code and e2e-test may write it for `passes` only
  // (the write guard's passesWriteError holds them to that field).
  // The review record of requirements.md belongs with it.
  if (path === `${spec}requirements-review.md`) return isStageDocumentTarget(skill, planSetId, `${spec}requirements.md`);
  if (path === `${spec}requirements.json`) {
    return ['tactical-code', 'e2e-test'].includes(skill) || isStageDocumentTarget(skill, planSetId, `${spec}requirements.md`);
  }
  const implementation = `docs/implementation/${planSetId}/`;
  // discover ends with the user's decisions: it writes the discussion result and nothing else.
  if (skill === 'discover') return path === `${spec}stakeholder-analysis.md`;
  if (REQUIREMENTS_STAGES.includes(skill)) {
    return path.startsWith(spec) || stageCovers(skill, 'bounded-context') && ['CONTEXT.md', 'CONTEXT-MAP.md'].includes(path);
  }
  if (TACTICAL_DESIGN_STAGES.includes(skill)) {
    return [`${spec}${TACTICAL_DESIGN_DOCUMENT}`, `${spec}event-storming.md`, `${spec}${LEGACY_TACTICAL_DESIGN_DOCUMENT}`, 'CONTEXT.md', 'docs/architecture/domain-model.md'].includes(path)
      || stageCovers(skill, 'context-boundary') && path === 'CONTEXT-MAP.md'
      || path.startsWith(`${spec}diagrams/`)
      || /^docs\/adr\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9][A-Za-z0-9._-]*\.md$/.test(path);
  }
  // interface (ADR-016 D3c) owns the union of its parts' documents.
  if (stageCovers(skill, 'tactical-technology') && (path === `${implementation}technology.md` || path === '.harness/agents/EXEC.md')) return true;
  if (['frontend-design', 'frontend-design-brief'].includes(skill) && path === `${implementation}ui.md`) return true;
  if (['ui', 'api', 'data'].some((name) => stageCovers(skill, `tactical-${name}`) && path === `${implementation}${name}.md`)) return true;
  if (skill === 'tactical-code' && (path === '.harness/agents/EXEC.md' || path === '.harness/agents/execution.json') && planIds.includes('e2e')) return true;
  if (skill === 'to-ticket') return path.startsWith(`docs/plans/${planSetId}/`);
  if (skill === 'sync-contracts') return path.startsWith('docs/contracts/');
  return false;
}

export function stageDocumentPolicy(skill, planSetId) {
  return isStageDocumentTarget(skill, planSetId, `docs/specs/${planSetId}/requirements.md`)
    || TACTICAL_DESIGN_STAGES.includes(skill)
    || ['frontend-design', 'frontend-design-brief', 'interface', 'tactical-technology', 'tactical-ui', 'tactical-api', 'tactical-data', 'to-ticket', 'sync-contracts'].includes(skill);
}

export const DOCUMENT_STAGES = [...new Set([...REQUIREMENTS_STAGES, ...TACTICAL_DESIGN_STAGES, ...TACTICAL_IMPLEMENTATION_STAGES, 'tactical-technology', 'tactical-ui', 'tactical-api', 'tactical-data', 'to-ticket', 'sync-contracts', 'frontend-design-brief'])];

// Drafts the stage may not publish, each with the stages that own its path (finish turns these into one gate rejection).
export async function unownedStageDrafts(root, skill, planSetId, executionId, options) {
  const unowned = [];
  for (const { path } of await stageDocumentDrafts(root, executionId)) {
    if (!isStageDocumentTarget(skill, planSetId, path, options)) unowned.push({ path, owner_stages: DOCUMENT_STAGES.filter((stage) => stage !== skill && !(skill === 'frontend-design' && stage === 'frontend-design-brief') && isStageDocumentTarget(stage, planSetId, path)) });
  }
  for (const path of await draftFiles(root, executionId, 'session')) {
    if (skill !== 'to-ticket' || !issueDraftPath.test(path)) unowned.push({ path: `session/${path}`, owner_stages: skill !== 'to-ticket' && issueDraftPath.test(path) ? ['to-ticket'] : [] });
  }
  return unowned;
}

export function unownedDraftInstruction(skill, unowned) {
  const list = unowned.map(({ path, owner_stages: owners }) => `${path} (owned by ${owners.length ? owners.join(', ') : 'no workflow stage'})`).join('; ');
  return `Stage ${skill} may publish only its own documents, but its draft root holds: ${list}. Delete each of these drafts from your draft root. Keep the change inside the documents your stage owns, or, if the change belongs to an owner stage, return blocked / DEPENDENCY_INCOMPLETE naming that owner stage and the dependency gap instead of drafting its document. Then submit again.`;
}

export async function prepareStageDocumentDrafts(root, executionId) {
  const relative = draftRef(executionId);
  sessionOutputPath(root, `${relative}/workspace/.directory`);
  return documentDraftRoot(root, executionId);
}

const currentBuffer = async (base, path) => {
  const file = await regularFile(base, path);
  return file === null ? null : readFile(file);
};
const checksum = (content) => content === null ? null : digest(content);
const inlineName = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

async function plannedDocuments({ root, input, envelope, planSetId, allowInline }) {
  const id = input.execution_id;
  const workspaceDrafts = await stageDocumentDrafts(root, id);
  const entries = [];
  for (const { path, deletion } of workspaceDrafts) {
    if (!isStageDocumentTarget(input.skill, planSetId, path)) throw invalidSubmission(`Stage ${input.skill} does not own draft document ${path}`);
    if (deletion && generatedContractPath(path)) throw invalidSubmission(`The contract sealer owns this generated document: ${path}`);
    const source = deletion ? `deleted/${path}` : `workspace/${path}`;
    const bytes = await currentBuffer(join(root, '.io'), `${draftRef(id)}/${source}`);
    if (!bytes || deletion && bytes.length !== 0) throw invalidSubmission(`Invalid staged document deletion or draft: ${path}`);
    const frozen = path === 'docs/contracts/architecture.html' || /\.(?:svg|puml)$/i.test(path);
    entries.push({ base: 'workspace', path, content: deletion ? null : bytes.toString('base64'), author: !deletion && !frozen });
  }
  for (const path of await draftFiles(root, id, 'session')) {
    if (input.skill !== 'to-ticket' || !issueDraftPath.test(path)) throw invalidSubmission(`Stage ${input.skill} does not own draft session document ${path}`);
    const content = (await currentBuffer(join(root, '.io'), `${draftRef(id)}/session/${path}`))?.toString('base64');
    if (!content) throw invalidSubmission(`Empty session document proposal: ${path}`);
    entries.push({ base: 'session', path, content, author: true });
  }
  const inline = envelope.result?.artifact_contents || [];
  if (!Array.isArray(inline) || inline.length > 32 || inline.length && !allowInline) throw invalidSubmission('Invalid inline stage documents');
  for (const item of inline) {
    if (!item || Object.keys(item).sort().join(',') !== 'content,kind,name' || !inlineName.test(item.name || '')
        || typeof item.kind !== 'string' || !item.kind.trim() || typeof item.content !== 'string' || Buffer.byteLength(item.content) > 1024 * 1024) throw invalidSubmission('Invalid inline artifact');
    entries.push({ base: 'session', path: `runtime/executions/${id}/artifacts/${item.name}`, content: Buffer.from(item.content).toString('base64'), author: true });
  }
  const targets = new Set(entries.map(({ base, path }) => `${base}:${path}`));
  if (targets.size !== entries.length || entries.length > maxFiles || entries.reduce((size, item) => size + (item.content?.length || 0), 0) > maxBatchBytes) {
    throw invalidSubmission('Stage document batch has duplicate targets or exceeds size limits');
  }
  return entries;
}

const json = (data) => `${JSON.stringify(data)}\n`;
const batchFile = (root, id, name, create = true) => sessionOutputPath(root, `${draftRef(id)}/${name}`, { create });
const readJson = (path) => readFile(path, 'utf8').then(JSON.parse, (error) => { if (error.code === 'ENOENT') return null; throw error; });
const writeJson = (path, data) => writeFile(path, json(data), { flag: 'wx', mode: 0o600 });

async function changedDocuments(root, proposed) {
  const entries = [];
  for (const item of proposed) {
    const base = item.base === 'session' ? join(root, '.io') : root;
    const original = await currentBuffer(base, item.path);
    const content = item.content === null ? null : Buffer.from(item.content, 'base64');
    if (checksum(original) === checksum(content)) continue;
    if (item.base === 'session' && original !== null && !issueDraftPath.test(item.path)) throw invalidSubmission(`Session artifact already exists: ${item.path}`);
    entries.push({ ...item, before_sha256: checksum(original), after_sha256: checksum(content) });
  }
  return entries;
}

async function generatedContractDocuments(root, executionId) {
  const entries = [];
  for (const path of await draftFiles(root, executionId, 'generated')) {
    if (!generatedContractPath(path)) throw new Error(`Unexpected contract seal document: ${path}`);
    const content = (await currentBuffer(join(root, '.io'), `${draftRef(executionId)}/generated/${path}`))?.toString('base64');
    if (!content) throw new Error(`Empty contract seal document: ${path}`);
    entries.push({ base: 'workspace', path, content, author: false });
  }
  return entries;
}

// ADR-016 D2: there is no document writer. Workers write owned documents directly; finish still applies drafts that an
// execution started before the change left in its draft root (and sync-contracts generated seals) once, as an author batch.
export async function stageDocumentBatch({ root, input, envelope, planSetId, workerId = null, allowInline = false }) {
  const id = input.execution_id;
  const proposed = [...await plannedDocuments({ root, input, envelope, planSetId, allowInline }), ...(input.skill === 'sync-contracts' ? await generatedContractDocuments(root, id) : [])];
  const entries = await changedDocuments(root, proposed);
  if (!entries.length) return null;
  const proposalHash = digest(json(proposed));
  const batchId = digest(`${id}:${proposalHash}`);
  return { schema_version: 1, mode: 'author', phase: 'finish', execution_id: id, skill: input.skill, plan_set_id: planSetId, batch_id: batchId, proposal_sha256: proposalHash, entries,
    composition: { execution_id: id, batch_id: batchId, agent_id: workerId, proposal_sha256: proposalHash } };
}

// harness-result runs in its own process after the publication, so the authored batch is handed to it on disk.
export async function persistAuthoredBatch(root, batch) {
  const path = batchFile(root, batch.execution_id, 'authored.json');
  const temporary = `${path}.${randomUUID()}`;
  await writeFile(temporary, json(batch), { flag: 'wx', mode: 0o600 });
  await rename(temporary, path);
}

export async function readAuthoredBatch(root, id) {
  const batch = await readJson(batchFile(root, id, 'authored.json', false));
  if (batch && (batch.mode !== 'author' || batch.execution_id !== id)) throw new Error('Invalid authored stage document batch');
  return batch;
}

async function applyFile(root, path, bytes, stageDirectory, mode) {
  const target = join(root, path);
  if (bytes === null) {
    await rm(target, { force: true });
    return;
  }
  await mkdir(dirname(target), { recursive: true });
  const temporary = join(stageDirectory, `apply-${randomUUID()}`);
  await writeFile(temporary, bytes, { flag: 'wx', mode });
  try { await rename(temporary, target); }
  finally { await rm(temporary, { force: true }); }
}

function processExists(pid) {
  try { process.kill(pid, 0); return true; }
  catch (error) { if (error.code === 'ESRCH') return false; throw error; }
}

const currentHead = (root) => execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();

export async function rollbackStageDocumentWrite(root, id, { includeWritten = false } = {}) {
  const lock = batchFile(root, id, 'lock', false);
  const owner = await readJson(lock);
  if (owner && (!Number.isSafeInteger(owner.pid) || owner.pid < 1 || processExists(owner.pid))) throw new Error('The stage document batch is being published');
  const receipt = batchFile(root, id, 'written.json', false);
  if (await fileInfo(receipt) && !includeWritten) return;
  const path = batchFile(root, id, 'rollback.json', false);
  const journal = await readJson(path);
  if (!journal) { if (owner) await rm(lock, { force: true }); return; }
  if (journal.head && journal.head !== currentHead(root)) throw new Error('The document workspace HEAD changed after publication; preserve it for inspection');
  // An interrupted publisher may have written a prefix of the batch. Restore only the exact changes it authored.
  for (const item of journal.entries) {
    const base = item.base === 'session' ? join(root, '.io') : root;
    const hash = checksum(await currentBuffer(base, item.path));
    if (hash !== item.before_sha256 && hash !== item.after_sha256) throw new Error(`Cannot restore interrupted stage document because another edit was made: ${item.path}`);
  }
  for (const item of journal.entries.slice().reverse()) {
    const base = item.base === 'session' ? join(root, '.io') : root;
    if (checksum(await currentBuffer(base, item.path)) === item.before_sha256) continue;
    await applyFile(base, item.path, item.before === null ? null : Buffer.from(item.before, 'base64'), dirname(path), item.mode);
  }
  await rm(receipt, { force: true });
  await rm(path, { force: true });
  if (owner) await rm(lock, { force: true });
}

export async function readDocumentWriterReceipt(root, batch) {
  const receipt = await readJson(batchFile(root, batch.execution_id, 'written.json', false));
  if (!receipt) return null;
  const assignment = batch.composition;
  if (!assignment || receipt.batch_id !== batch.batch_id || receipt.agent_id !== assignment.agent_id
      || receipt.execution_id !== batch.execution_id || receipt.proposal_sha256 !== batch.proposal_sha256) throw new Error('Stage document receipt does not match the assigned batch');
  for (const { base, path, after_sha256 } of batch.entries) {
    if (checksum(await currentBuffer(base === 'session' ? join(root, '.io') : root, path)) !== after_sha256) throw new Error(`Written stage document changed before finish: ${path}`);
  }
  return receipt;
}

// A finish that stopped after its own commit left the documents as the runner rewrote them. They are put back to the submitted text, so
// finish can go on, only when nobody else touched them: unchanged since a HEAD that only this stage's runner commits moved.
async function restoreOwnPublication({ root, batch, planSetId, skill }) {
  if (!await readJson(batchFile(root, batch.execution_id, 'written.json', false))) return;
  const { head } = await readJson(batchFile(root, batch.execution_id, 'rollback.json', false)) ?? {};
  const changed = [];
  for (const entry of batch.entries) if (entry.base === 'workspace' && checksum(await currentBuffer(root, entry.path)) !== entry.after_sha256) changed.push(entry);
  if (!head || !changed.length || head === currentHead(root)) return;
  const git = (...args) => spawnSync('git', args, { cwd: root, encoding: 'utf8' });
  const paths = changed.map((entry) => entry.path);
  if (git('diff', '--quiet', 'HEAD', '--', ...paths).status !== 0) return;
  const log = git('log', '--format=%s', `${head}..HEAD`);
  const subjects = log.status === 0 ? log.stdout.split('\n').filter(Boolean) : [];
  if (!subjects.length || subjects.some((subject) => subject !== `${skill}: ${planSetId}`)) return;
  for (const { path, content, after_sha256 } of changed) {
    const text = content === null ? null : Buffer.from(content, 'base64');
    if (checksum(text) !== after_sha256) throw new Error(`Corrupt stage document draft: ${path}`);
    await applyFile(root, path, text, dirname(batchFile(root, batch.execution_id, 'lock')), ((await fileInfo(join(root, path)))?.mode ?? 0o644) & 0o777);
  }
}

export async function writeStageDocumentBatch({ root, batch, planSetId, skill }) {
  const id = batch.execution_id;
  const assignment = batch.composition;
  const lock = batchFile(root, id, 'lock');
  await restoreOwnPublication({ root, batch, planSetId, skill });
  const written = await readDocumentWriterReceipt(root, batch);
  if (written) return written;
  await rollbackStageDocumentWrite(root, id);
  await writeJson(lock, { pid: process.pid });
  const changed = [];
  const rollback = batchFile(root, id, 'rollback.json');
  try {
    const planned = [];
    for (const entry of batch.entries) {
      const { base, path } = entry;
      if (base === 'session' ? !path.startsWith(`runtime/executions/${id}/artifacts/`) && !(skill === 'to-ticket' && issueDraftPath.test(path)) : base !== 'workspace' || !isStageDocumentTarget(skill, planSetId, path)) throw new Error(`Unowned stage document target: ${path}`);
      const directory = base === 'session' ? join(root, '.io') : root;
      const original = await currentBuffer(directory, path);
      const content = entry.content === null ? null : Buffer.from(entry.content, 'base64');
      if (checksum(original) !== entry.before_sha256) throw new Error(`Stage document changed after handoff: ${path}`);
      if (checksum(content) !== entry.after_sha256) throw new Error(`Corrupt stage document draft: ${path}`);
      const mode = ((await fileInfo(join(directory, path)))?.mode ?? (base === 'session' ? 0o600 : 0o644)) & 0o777;
      planned.push({ ...entry, directory, original, content, mode });
    }
    await writeJson(rollback, { batch_id: batch.batch_id, head: currentHead(root), entries: planned.map(({ base, path, original, before_sha256, after_sha256, mode }) => ({ base, path, before: original?.toString('base64') ?? null, before_sha256, after_sha256, mode })) });
    for (const item of planned) {
      await applyFile(item.directory, item.path, item.content, dirname(lock), item.mode);
      changed.push(item);
    }
    const { entries: _drafts, ...identity } = assignment;
    const receipt = { ...identity, proposal_sha256: batch.proposal_sha256, written_at: new Date().toISOString(), documents: planned.length };
    await writeJson(batchFile(root, id, 'written.json'), receipt);
    return receipt;
  } catch (error) {
    for (const item of changed.reverse()) await applyFile(item.directory, item.path, item.original, dirname(lock), item.mode);
    await rm(rollback, { force: true });
    throw error;
  } finally { await rm(lock, { force: true }); }
}
