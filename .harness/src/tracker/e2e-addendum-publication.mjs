// Scoped publication of the E2E addendum: creates only the missing `e2e` Issue and links it under the existing parent.
// Neither the parent body nor any existing Issue is edited. Every tracker call goes through `run` (gh adapter).
import { readFile, writeFile, rename } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { parseYaml } from '../eval/yaml.mjs';
import { join } from 'node:path';
import { sessionOutputPath } from '../workflow/session-output.mjs';
import { E2E_TICKET_ID } from '../workflow/e2e-scenarios.mjs';
import * as publication from './publication.mjs';

const execDefault = async (args, cwd) => (await import('node:util')).promisify((await import('node:child_process')).execFile)('gh', args, { cwd, encoding: 'utf8', timeout: 60000, maxBuffer: 8 * 1024 * 1024 }).then((r) => r.stdout);

export async function publishAddendum({ root, planSetId, run = execDefault, deps = {} }) {
  const api = { preparePublicationDrafts: publication.preparePublicationDrafts, updatePublication: publication.updatePublication, inspectPublication: publication.inspectPublication, ...deps };
  const config = parseYaml(await readFile(join(root, '.harness/harness.yaml'), 'utf8'));
  const drafts = await api.preparePublicationDrafts({ root, planSetId });
  if (!drafts.some((d) => d.plan_id === E2E_TICKET_ID)) throw new Error('No publication draft for the e2e ticket');
  await api.updatePublication({ root, planSetId, planId: E2E_TICKET_ID, action: 'publish', run });
  const repository = config.tracker?.github?.repository, settings = config.tracker?.github ?? {};
  const state = await api.inspectPublication({ root, planSetId, run });
  const item = state.items.find((i) => i.plan_id === E2E_TICKET_ID);
  // The parent is not re-drafted: its number comes from the receipt activation wrote.
  const receipt = JSON.parse(await readFile(sessionOutputPath(root, `runtime/to-ticket/${planSetId}-issues.json`, { create: false }), 'utf8').catch(() => '{}'));
  const parentUrl = (receipt.issues ?? []).find((i) => i.plan_id === '@parent')?.url;
  const parent = { content: { number: Number(parentUrl?.split('/').pop()) } };
  if (!item?.item_id || !parent.content.number) throw new Error('The e2e Issue or the parent Issue is unavailable');
  const [owner, name] = repository.split('/');
  const query = (number) => `query { repository(owner:${JSON.stringify(owner)},name:${JSON.stringify(name)}) { issue(number:${number}) { id subIssues(first:100) { nodes { id } } } } }`;
  const gql = async (q) => JSON.parse(await run(['api', 'graphql', '-f', `query=${q}`], root));
  const parentIssue = (await gql(query(parent.content.number))).data?.repository?.issue;
  const childId = (await gql(query(item.content.number))).data?.repository?.issue?.id;
  if (!parentIssue?.id || !childId) throw new Error('Parent or e2e Issue id is unavailable');
  if (!parentIssue.subIssues.nodes.some((n) => n.id === childId)) {
    const response = await gql(`mutation { addSubIssue(input:{issueId:${JSON.stringify(parentIssue.id)},subIssueId:${JSON.stringify(childId)}}) { subIssue { id } } }`);
    if (response.errors?.length) throw new Error(`Linking the e2e Issue under the parent failed: ${response.errors.map((e) => e.message).join('; ')}`);
  }
  await run(['issue', 'edit', String(item.content.number), '--repo', repository, '--add-label', 'harness:plan'], root);
  const warnings = [];
  try { await run(['project', 'item-add', String(settings.project_number), '--owner', settings.project_owner, '--url', item.content.url], root); } catch (error) { warnings.push(error.message); }
  const ref = `${repository}#${item.content.number}`;
  // Where normal publication records ticket refs: <plan-set>-issues.json (tickets + issues).
  const path = sessionOutputPath(root, `runtime/to-ticket/${planSetId}-issues.json`);
  const record = JSON.parse(await readFile(path, 'utf8').catch(() => '{}'));
  record.repository ??= repository;
  record.tickets = [...(record.tickets ?? []).filter((t) => t.plan_id !== E2E_TICKET_ID), { plan_id: E2E_TICKET_ID, ticket_ref: ref }].sort((a, b) => a.plan_id.localeCompare(b.plan_id));
  record.issues = [...(record.issues ?? []).filter((t) => t.plan_id !== E2E_TICKET_ID), { plan_id: E2E_TICKET_ID, url: item.content.url }].sort((a, b) => a.plan_id.localeCompare(b.plan_id));
  const temporary = `${path}.${randomUUID()}.tmp`;
  await writeFile(temporary, JSON.stringify(record), { mode: 0o600 }); await rename(temporary, path);
  const lifecycle = await import('./lifecycle.mjs');
  const wrapped = (_command, args, cwd) => run(args, cwd);
  const current = await lifecycle.readTrackerStatus({ workspace_root: root, ticket_ref: ref, run: wrapped });
  if (current.status_missing) warnings.push(...((await lifecycle.syncTrackerStatus({ workspace_root: root, ticket_ref: ref, status: 'planned', run: wrapped })).warnings ?? []));
  return { plan_id: E2E_TICKET_ID, number: item.content.number, url: item.content.url, ref, warnings };
}
