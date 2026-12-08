// ADR-016 D6: the structure a stage document must keep, checked when the worker writes it.
// Only cheap shape checks run here (JSON syntax, required table header columns); traceability stays at finish.
import { gateError } from './gate-error.mjs';
import { parseTables } from './domain-model-gate.mjs';
import { STACK_COLUMNS } from './design-freeze-gate.mjs';
import { GAP_COLUMNS } from './requirements-document-gate.mjs';
import { isRequirementsJsonPath, validate } from './requirements-json.mjs';
import { isTicketsJsonPath, validate as validateTickets } from './tickets-json.mjs';

// The gates' own column definitions: a table whose header carries the key (first) column must carry all of them.
const TABLE_DEFINITIONS = [STACK_COLUMNS, GAP_COLUMNS];

export function writeStructureError(path, content) {
  if (typeof content !== 'string') return null;
  if (path.endsWith('.json')) {
    let json;
    try { json = JSON.parse(content); } catch (error) {
      return gateError({ code: 'WRITE_JSON_INVALID', path, why: `${path} is not valid JSON (${error.message})`, fix: `Write ${path} again as one valid JSON document` });
    }
    if (isTicketsJsonPath(path)) return validateTickets(json, { path })[0] ?? null;
    return isRequirementsJsonPath(path) ? validate(json, { path })[0] ?? null : null;
  }
  if (!path.endsWith('.md')) return null;
  for (const { header } of parseTables(content)) {
    for (const columns of TABLE_DEFINITIONS) {
      if (!header.includes(columns[0])) continue;
      const missing = columns.filter((column) => !header.includes(column));
      if (missing.length) {
        return gateError({ code: 'WRITE_TABLE_COLUMNS_MISSING', path, why: `the ${columns[0]} table in ${path} lacks the column(s) ${missing.join(', ')}`, fix: `Edit ${path}: give the ${columns[0]} table the header | ${columns.join(' | ')} |` });
      }
    }
  }
  return null;
}

export const writeStructureReason = (error) => `Harness: ${JSON.stringify({ code: error.code, why: error.why, fix: error.fix })}`;
