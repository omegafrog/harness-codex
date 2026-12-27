# Vendored third-party skills

Do not edit anything under this directory. To update, re-copy the files from upstream at the new commit and update this file.

## frontend-design-deslop

- Source: https://github.com/samber/cc-skills (folder `skills/frontend-design-deslop`)
- Commit: e5d716ee487337a59875121469094e8fa0e84fbe
- License: MIT (`frontend-design-deslop/LICENSE`, copied from the repository root)
- Files: the whole `frontend-design-deslop/` folder (SKILL.md, references/, evals/) plus LICENSE

## impeccable

- Source: https://github.com/pbakaus/impeccable (`.agents/skills/impeccable/`, repository root LICENSE and NOTICE.md)
- Commit: 6e7765487e0753ba4ac7fd9cd8af6b6086e7d78a (skill 4.13.21, engine 0.1.56)
- License: Apache-2.0 (`../../frontend-design/vendor/impeccable/LICENSE`, `NOTICE.md`)
- Location: `.harness/internal-skills/frontend-design/vendor/impeccable/`, one copy for every frontend stage, verbatim. Harness adds only LICENSE, NOTICE.md and `.gitattributes`.
- The `.agents` build is used: its text is provider neutral, while the `.claude` build adds a command prefix and provider tool names.
- Run through `node .harness/scripts/harness-impeccable.mjs <verb>`; usage and deviations are in `../../frontend-design/impeccable.md`.
- The launcher downloads a checksum-verified engine binary to `~/.impeccable` on first run (network needed).
