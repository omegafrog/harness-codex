# Tracker 상태 계약

## 상태 source

선택된 tracker가 canonical 상태를 저장한다.

- `github` mode: parent Issue는 전체 작업을, child Issue는 split plan을 나타낸다. 발행 시 plan과 child Issue 번호의 연결을 세션에 저장한다. 구현 완료는 성공한 실행 기록과 현재 HEAD에 포함된 구현 커밋으로 판정한다. GitHub Project `Workflow Status`는 보조 표시다.
- `local-markdown` mode: ticket 파일의 상태가 canonical source다. plan 문서는 구현 계약과 실행 기록을 보조한다.

## Canonical 상태

- `planned`: 승인 전이거나, 승인되었지만 dependency 또는 blocker 때문에 실행할 수 없음
- `in-progress`: 구현자가 현재 실행 중
- `completed`: 구현·검증·상태 정리 완료
- `blocked`: 명시적인 blocker로 진행 불가

GitHub mode 매핑:

| 구현 상태 | GitHub Project 보조 표시 |
|---|---|
| `planned` | `Planned` |
| `in-progress` | `In Progress` |
| `blocked` | `Blocked` |
| `completed` | split plan 구현·검증·리뷰 완료 후 `Done` (child Issue는 plan-set integration PR merge 전 열려 있을 수 있음) |

local-markdown mode는 위 canonical 상태를 ticket 파일에 그대로 기록한다.

## 실행 가능성

별도 상태값 `ready-for-agent`를 저장하지 않는다. 다음 조건을 모두 만족하면 실행 가능으로 계산한다.

- 승인 완료
- 모든 dependency가 `completed`
- 구현 목적·범위·acceptance criteria·test contract 존재
- blocker 없음
- GitHub mode에서는 대응 child Issue가 parent Issue에 연결됨

GitHub mode에서 실행 가능 plan은 Project `Planned` 상태를 유지하며, `implement`가 선택해 `In Progress`로 전환한다.

## 상태 전이

```text
planned --(승인 + 실행 가능)--> in-progress
planned --(blocker 존재)--> blocked
in-progress --(구현·검증·리뷰 완료)--> completed
in-progress --(blocker 발생)--> blocked
completed --(dependency 해소)--> dependent planned ticket 재평가
```

## 책임

- `to-ticket`: GitHub mode에서는 parent/child Issue와 dependency를 만들고, local-markdown mode에서는 ticket·plan과 dependency를 만든다. 모두 `planned`로 초기화한다.
- `implement`: 실행 가능한 ticket 하나를 선택해 선택 tracker에서 `in-progress`로 전환하고 상태를 갱신한다. blocker 발생 시 blocked 상태로 반영한다. 구현·검증·리뷰가 완료되면 선택 tracker를 terminal state로 전환한 뒤 dependent ticket을 재평가한다. GitHub child Issue는 열어 둔다. 모든 split plan 완료 후 plan-set integration PR 하나를 만든다.
- 사람: 승인, 요구사항·설계 결정, 외부 blocker만 처리한다. 정상적인 상태 전이는 수동으로 수행하지 않는다.

## 불변식

- 하나의 split plan은 하나의 child Issue 또는 하나의 local ticket에 대응한다.
- GitHub mode의 child Issue 본문은 split plan 본문이다.
- parent/child Issue 연결의 공식 source는 GitHub Issues다. `docs/plans/<plan-set-id>/plans.md`는 해당 plan set의 split plan을 모아 보는 생성 인덱스이며 상태 source가 아니다. 각 plan set은 고유 디렉토리를 사용하고 `docs/plans/plans.md`에는 쓰지 않는다.
- parent/child 연결은 Markdown 링크가 아니라 GitHub Sub-issues API 관계여야 한다. `gh` CLI의 `--parent`, `--add-sub-issue` 옵션은 사용하지 않는다. child를 `gh issue create`로 만든 뒤 Issue `id`를 얻어 `gh api --method POST repos/<OWNER>/<REPO>/issues/<PARENT-ISSUE-NUMBER>/sub_issues -F sub_issue_id=<CHILD-ISSUE-ID>`로 연결한다. 기존 child를 재연결할 때만 `-F replace_parent=true`를 사용한다. 연결 후 부모의 `/sub_issues`와 child의 `/parent` REST endpoint를 확인한다.
- plan-set integration PR은 하나만 만들고, 본문에는 parent와 모든 child에 대한 closing keyword를 각각 넣는다. 개별 split plan 완료 시 child Issue 상태는 `Done`으로 전환하되 Issue는 닫지 않는다. 모든 split plan이 terminal 상태가 된 뒤에만 integration PR을 생성하며, PR이 repository default branch에 merge되면 GitHub가 Issue를 닫는다.
- 선택하지 않은 configured tracker에는 상태·dependency를 기록하지 않는다.
- 실행 가능 조건을 만족하는 ticket을 `planned`로 방치하지 않는다.

## 상태 확인과 갱신

`harness-tracker.mjs sync`는 선택된 tracker의 상태를 변경하고 재조회한다(`tactical-code` stage 안에서는 runner가 상태를 갱신하므로 `runner_owned`만 반환한다). GitHub Project를 조회할 수 없으면 `unverified`와 원인을 반환하고, 갱신을 시도했으나 실패하면 `tracker_sync_failed`와 실제 오류를 반환한다. 완료 gate에서 Project 상태를 조회할 수 없거나 보조 표시가 구현 기록과 다르면 `unverified`와 관측 근거를 남긴다. 구현 완료 여부는 실행 기록과 커밋으로 판정한다. workspace preflight는 tracker를 조회하지 않는다.

GitHub 보드는 configured Workflow Status로 group/filter하며 기본 Status는 workflow 판단에서 제외한다. 기본 Status 열 숨김은 view 설정으로 안내하고 field 자체나 기존 item 상태는 삭제하지 않는다. Done은 구현·검증 완료이며 Issue closure는 integration PR merge lifecycle이다.
