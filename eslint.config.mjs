// Correctness-only lint for Harness source: names that do not exist and other mistakes that otherwise surface only at run time
// (a stage hook that throws `x is not defined` fails open and silently degrades the workflow). No style rules.
import globals from 'globals';

export default [
  { ignores: ['node_modules/**', 'graphify-out/**', '.claude/worktrees/**', '.io/**'] },
  {
    files: ['**/*.mjs', '**/*.js'],
    languageOptions: { ecmaVersion: 'latest', sourceType: 'module', globals: { ...globals.node } },
    linterOptions: { reportUnusedDisableDirectives: 'off' },
    rules: { 'no-undef': 'error', 'no-const-assign': 'error', 'no-dupe-keys': 'error', 'no-dupe-args': 'error', 'no-unreachable': 'error', 'no-func-assign': 'error', 'no-import-assign': 'error' },
  },
];
