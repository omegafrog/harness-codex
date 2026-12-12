---
model_tier: execution
---
# Harness Maintenance

The public `harness-update` skill is the direct entry for this procedure; `$orchestrator` routes the same requests here. Use it for requests such as “하네스 업데이트해”, “Harness 업그레이드해”, or “refresh the Harness runtime”. The target is the Harness runtime in the current consumer repository, not the application’s package dependencies.

An active workflow does not block the standalone update, the Git root/status checks or Doctor below. The workflow remains in its existing state; maintenance does not require `harness.mjs next`.
When a native Read tool is unavailable, read this guide with `cat .harness/internal-skills/harness-maintenance/GUIDE.md`; check each supported lock with `test -f .harness/harness-lock.json` and `test -f .codex/harness-lock.json`.

1. Resolve the current repository root with `git rev-parse --show-toplevel`. Do not update a parent checkout, another worktree, or the Harness source repository by assumption.
2. Check for `.harness/harness-lock.json` or the legacy `.codex/harness-lock.json` at that root. The updater migrates the legacy lock. If both are absent, report that this checkout has no update baseline.
3. Run the update from any directory with the explicit target:

   ```bash
   npx --yes github:omegafrog/harness-codex update --project <repository-root>
   ```

4. Doctor로 설치 상태를 확인한다. 프로젝트 실행 준비와 통합 계약은 해당 workflow의 실행 전 검사와 최종 통합 gate에서 확인한다. 업데이트만으로 통합 계약을 갱신하거나 seal하지 않는다.

   Run the installed version's diagnostic command:

   ```bash
   node .harness/scripts/harness-doctor.mjs --project <repository-root> --json
   ```

5. Report updated and added files, any `Preserved` files, and only the diagnostics returned by that invocation for this root. Do not report unrequested actions that were not performed, including contract synchronization or sealing, unless the user asks or a current diagnostic requires explaining them. Do not carry warnings, counts, or recovery instructions from earlier conversation turns or another worktree into the current report. If Doctor cannot run or its JSON is invalid, report that failure instead of guessing. Never run `harness-codex lock` for preserved files automatically: it accepts the current local content as the new baseline, so the user must review and merge those files first.

The updater backs up and replaces managed internal instructions under `.harness/internal-skills/` and native skills under `.codex/skills/` and `.claude/skills/`. Project guidance under `.harness/agents/` remains project-owned. A `locally_modified` result means only the checkout changed it; `conflict` means both the checkout and Harness changed it. Report any backup directory and resolve installer conflicts through install/update.

## 통합 계약 도구 갱신

관리되는 `.harness/contracts.mjs`와 `.github/workflows/harness-contracts.yml`, `.harness/tools/plantuml-*.mjs`의 설치/충돌 결과를 확인한다. 두 계약 CI 파일도 다른 관리 자산처럼 `.git/info/exclude`로 ignore되며, CI 검사를 도입하는 프로젝트만 `git add -f`로 커밋한다. 기본 업데이트는 스킬 외 기존 사용자 수정 파일을 보존한다. 명시적 force 요청은 공통 CLI --force로 관리 자산 전체에 적용하고 세션 백업 위치를 보고한다. 최초 도입으로 대상 `docs/contracts`가 없으면 `sync-contracts`로 실제 업무 모델을 bootstrap하고, `contract_docs` pass 전에 workflow 정상 완료를 선언하지 않는다.

## 설치·진단 정합성

install/update는 같은 native asset synchronizer를 사용하며 PR 템플릿도 관리한다. 프로젝트 설정 .harness/harness.yaml과 업무 문서는 force 대상이 아니다. retired lock 항목은 원장만 제거하며 과거 파일은 보존한다. doctor는 최신 upstream inventory의 skill supporting files·tools·contracts·CI·PR을 stale로 오인하지 않아야 한다. eval의 permission_profile은 event label이며 실제 sandbox/network 설정을 검사한다. 명시적 native permission-profile 참조가 있을 때만 실제 inventory 확인이 필요하다. 오류를 없애기 위해 권한 이름을 임의로 승인하거나 안전 검사를 약화하지 않는다.
