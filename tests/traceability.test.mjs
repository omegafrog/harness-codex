import test from 'node:test';
import assert from 'node:assert/strict';
import { TRACEABILITY_RULES, checkTraceability } from '../.harness/src/workflow/traceability.mjs';
import { GATE_ERROR_CODES } from '../.harness/src/workflow/gate-error.mjs';

const run = (documents, ruleIds) => {
  const errors = [];
  checkTraceability({ documents, items: [{ id: 'BIZ-1', actor: '회원: 글을 쓴다' }], useCases: new Map([['AS-1', ['BIZ-1']]]), known: new Set(['BIZ-1']), designLocation: '§4', fail: (code, why, owner, id) => errors.push({ code, owner, id }) }, ruleIds);
  return errors;
};

test('caller and BIZ actor labels are normalized the same way, parenthetical qualifier included', () => {
  const check = (caller) => {
    const errors = [];
    const api = `| Method Path | 호출 주체 | 응답 필드 | 근거 |\n|---|---|---|---|\n| GET /posts | ${caller} | id | BIZ-01 |\n`;
    checkTraceability({ documents: { api }, items: [{ id: 'BIZ-01', actor: '사용자(비로그인 포함), 관리자: 로그인하지 않아도 글을 본다' }], useCases: new Map(), known: new Set(['BIZ-01']), designLocation: '§4', fail: (code) => errors.push(code) }, ['api-caller-actor']);
    return errors;
  };
  assert.deepEqual(check('사용자(비로그인 포함)'), []);
  assert.deepEqual(check('관리자, 사용자(비로그인 포함)'), []);
  assert.deepEqual(check('운영자'), []);
});

test('every traceability rule is data with a registered gate-error code', () => {
  for (const rule of TRACEABILITY_RULES) {
    assert.ok(Object.isFrozen(rule));
    for (const code of [rule.code, rule.unknownCode].filter(Boolean)) assert.ok(code in GATE_ERROR_CODES, code);
  }
});

test('one checker evaluates cites, caller and response-field rules from structure', () => {
  const api = '| Method Path | 호출 주체 | 응답 필드 | 근거 |\n|---|---|---|---|\n| POST /posts | 관리자 | id | AS-1 |\n| GET /x | 회원 | id | AS-9 |\n';
  const ui = '| 화면 | AS | 필요 응답 필드 |\n|---|---|---|\n| 글쓰기 | AS-1 | title |\n';
  assert.deepEqual(run({ api, ui }).map(({ code, id }) => [code, id]), [
    ['UNTRACED_ITEM', 'GET /x'],
    ['UNTRACED_ITEM', '글쓰기'],
    ['UI_FIELD_NOT_IN_RESPONSE', '글쓰기 / AS-1'],
  ]);
  assert.deepEqual(run({ api, ui }, ['api-caller-actor']).map(({ code }) => code), []);
});

test('an api row citing one BIZ that maps to one AS is traced, under any trace-like header; unknown ids still fail', () => {
  const table = (header, cite) => `| Method Path | 호출 주체 | 응답 필드 | ${header} |\n|---|---|---|---|\n| GET /x | 회원 | id | ${cite} |\n`;
  assert.deepEqual(run({ api: table('요구 추적', 'BIZ-1') }).map(({ code }) => code), []);
  assert.deepEqual(run({ api: table('Trace', 'BIZ-1') }).map(({ code }) => code), []);
  assert.deepEqual(run({ api: table('근거', 'BIZ-9') }).map(({ code }) => code), ['UNTRACED_ITEM']);
});

test('a UI field matches the response field regardless of case and snake_case', () => {
  const api = '| Method Path | 호출 주체 | 응답 필드 | 근거 |\n|---|---|---|---|\n| GET /x | 회원 | user_id, Title | AS-1 |\n';
  const ui = (field) => `| 화면 | AS | 필요 응답 필드 |\n|---|---|---|\n| 글쓰기 | AS-1 | ${field} |\n`;
  assert.deepEqual(run({ api, ui: ui('userId, title') }).map(({ code }) => code).filter((code) => code !== 'UNTRACED_ITEM'), []);
  assert.deepEqual(run({ api, ui: ui('nickname') }).map(({ code }) => code).filter((code) => code !== 'UNTRACED_ITEM'), ['UI_FIELD_NOT_IN_RESPONSE']);
});
