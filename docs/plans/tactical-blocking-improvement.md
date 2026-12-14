# 전술 설계·interface 단계 반복 차단 개선 계획

- 상태: 계획(구현 전)
- 근거 세션: 소비자 worktree `dnd-master-worktrees/46585ab7-…`, plan set `rag-improvement-c274de61-…`, 2026-12-14 12:09–17:54 KST 실행 기록(`.io/runtime/executions/`)
- 전제: 다른 작업에서 `.harness/internal-skills` GUIDE가 메서드 이름을 영어로 쓰도록 바뀌고 있다. 이 계획은 그 결정을 확정된 사항으로 보고 겹치는 GUIDE 문단은 그 변경 위에 고친다.
- 원칙(AGENTS.md): 새 gate를 늘리기보다 원인을 없앤다. 모든 변경은 provider 독립 포트(assignment, gate, reviewer assignment)에 두고 provider 이름으로 분기하지 않는다. 설치·update·Doctor와 소비자 `git status`까지 추적한다.

## 1. 문제 목록과 검증 결과

| # | 문제 | 소스·기록 근거 | 검증 |
|---|---|---|---|
| P1 | `rule_coverage` 재제출 비용과 폐기 | `mergeRuleCoverage`(`domain-model-gate.mjs:481`)의 carry 원천은 `harness-native-stage.mjs:822-39`에서 `completed/OK`이고 `result_ref`가 있는 attempt뿐이다. 실행별 제출 수는 147 → 1 → (requirements 차단 4회) → null → 148 → 0 → 0 → 148 → 148이다. 승인 규칙 148개(INV 90, EX 58)는 `parseRequirements`로 재계산해 확인했다. | 확인. 다만 148개를 낸 실행(`8ef99f80`)은 `STALE`가 아니라 `UNVERIFIED`("reviewer가 검토하는 동안 설계나 소스가 바뀜")로 거부됐다. 4eabe013은 GUIDE와 실패 안내를 "항상 전체 제출"로 바꿨지만 `harness-native-stage.mjs:820` 주석은 아직 "변경 규칙만 제출"이라고 적혀 있어 서로 맞지 않는다. |
| P2 | `requirements.md`가 `상태: draft`인데 tactical-design이 4회 재실행됨 | `domain-model/references/deepening.md:8`은 `fixed`가 아닐 때 owner 없는 `blocked / INPUT_MISSING`을 반환하라고 한다. `harness.mjs:859`는 owner 없는 unblock 답변을 받으면 **같은 stage**를 다시 띄운다. 사용자가 "확정"이라고 두 번 답했지만 결과는 그대로였다. 4번째 실행에서야 `DEPENDENCY_INCOMPLETE` + `owner_stage: requirements`를 반환했다. | 확인. 추가 사실: (a) `draft`는 12-04 `requirements-fix` 커밋(`6be9ee5df`)부터 이어졌다. (b) 같은 문서로 tactical-design이 04:09, 04:19 UTC에 `completed/OK`를 냈다. 즉 선행 조건이 작업자 판단에만 맡겨져 있고 일관되게 지켜지지 않는다. (c) 문서 머리글 `상태: fixed`를 강제하는 gate는 없다(`requirements-document-gate.mjs`에 해당 검사 없음). |
| P3 | 폐기된 문서 이름을 reviewer에게 항상 배정 | `tacticalContractDocuments`(`tactical-contract-review.mjs:46`)는 `domain-model.md`와 `ui-handoff.md`를 늘 넣는다. 그리고 `resolveStageDocument`는 파일이 없어도 정본 경로를 돌려준다(`stage-documents.mjs:80`). `design-consistency-review/GUIDE.md:10`도 두 문서를 무조건 나열한다. 소비자 interface 실행 `6674dd04`가 "domain-model.md 산출물이 없다"며 tactical-design을 reopen했고, 그 결과 `docs/specs/<id>/domain-model.md`(2.8KB)가 새로 생겨 지금 `tactical-design.md`와 함께 있다. | 확인. `domain-model.md`는 `LEGACY_TACTICAL_DESIGN_DOCUMENT`이고, `ui-handoff.md`는 design-freeze가 구형 문서로만 다룬다. `migrateLegacyTacticalDesign`은 두 문서가 함께 있으면 아무것도 하지 않으므로, 새로 생긴 중복 파일은 계속 검토 대상에 남는다. |
| P4 | 복구 중 작업자가 `next`를 직접 실행(`WORKER_NOT_ORCHESTRATOR`) | 1afc9f6a가 bind 후 `assignment_path`·`receive_command`를 돌려주도록 고쳤다. | 수정을 확인했고 이 계획에서는 추가 작업이 없다. 참고로 이 수정의 spawn 안내는 `harness.mjs`의 `spawnOf`에서 `binding.provider === 'codex'`로 분기한다. workflow 밖 조립 지점이라 규칙 위반은 아니지만, 늘리지 않는다. |
| P5 | `STALE`/`UNVERIFIED` 거부 비용 | `tacticalContractReview`는 snapshot 불일치 시 실패한다(`:153`, `:167`). 끝난 작업자에게는 `rejectDraft`가 실행을 `failed`로 기록하고 새 실행을 띄운다(`harness-native-stage.mjs:772-81`). 문서는 직접 쓰기(ADR-016 D2)라 worktree에 남는다. 하지만 거부된 실행의 결과 JSON(`rule_coverage` 등)은 다음 실행으로 넘어가지 않는다. snapshot은 합친 digest 하나라 **무엇이** 바뀌었는지 알 수 없다. | 일부 이견: "실행 결과 전체를 버린다"는 결과 JSON에 대해서만 맞다. 문서 편집은 남는다. 판정 자체(신선도)는 맞으므로 유지한다. |
| P6 | 정당한 발견이 늦게 나와 tactical-design과 interface를 오감 | AC-82(관리자에게도 실패 표시)와 소유자 전용 API의 충돌, 룰북 준비 화면 계약 누락이다. design-freeze는 BIZ 단위로 "endpoint나 화면이 BIZ를 인용하는가"만 본다(`design-freeze-gate.mjs:163-165`). reviewer의 `traces`도 BIZ 단위다(`tacticalReviewAssignment`가 `BIZ-\d{2}`만 수집). | 확인. 이견: 사용자 분석은 "contract reviewer는 AC 수준"이라고 했지만, reviewer가 **기계적으로** 내야 하는 것은 BIZ 단위 trace다. AC 수준 판단은 reviewer가 재량으로 읽을 때만 일어난다. AC 단위 점검은 작성자에게도, reviewer ledger에도 명시돼 있지 않다. |

## 2. 검토 기준이 작성자 프롬프트에 반영되는가

### 2.1 assignment에 실제로 들어가는 것

`buildAssignment`(`stage-assignment.mjs`)는 GUIDE 전문, input JSON, 축약한 schema를 inline한다. `STAGE_REFERENCES`(`stage-references.mjs`)는 tactical-design에 `deepening.md`·`template.md`를, interface에 세 template을 붙인다. 그러나 다음 조건에서는 빠진다.

- reference 합계가 32KB를 넘으면 **전부** 빠진다(`referenceBlocks`).
- Codex는 assignment 전체가 24,000자를 넘으면 큰 reference부터 경로 포인터로 강등된다. 소비자 세션의 tactical-design assignment는 56KB(input만 32KB)였고, interface는 31KB였다. 그래서 두 stage 모두 **모든 reference가 `not-inlined`** 상태였다.
- interface의 GUIDE는 2.3KB짜리 포인터 문서다. 실제 지시가 담긴 `tactical-technology`·`tactical-ui`·`tactical-api`·`tactical-data` GUIDE(합계 약 35KB)는 어느 provider에서도 inline되지 않는다.
- reviewer 기준 문서(`downstream-needs.md`, `design-granularity.md`)는 어디에도 inline되지 않는다.

결론: 사용자 분석("GUIDE만 inline, 기준은 링크")은 이 Codex 세션에서는 사실이다. Claude Code에서는 template·deepening이 inline되지만, 검토 기준은 두 provider 모두에서 링크뿐이다. 작업자가 링크를 실제로 열었는지는 `native-observations.jsonl`에 읽기 기록이 없어 **검증하지 못했다**.

### 2.2 점검 항목별 대조

| 점검 | 강제 주체 | 작성자가 듣는가 | 조치 |
|---|---|---|---|
| `rule_coverage` 완전성·모델·메서드 존재 | `domain_model_check`(`checkRuleCoverage`) | 예. GUIDE 5·6단계와 `--result` 사전검사(4eabe013) | W3에서 carry 원천 확대 |
| tactical-design 문서 형식·섹션·링크 | `domain_model_check`, `harness-check --section` | 예. 섹션별 self-check | 유지 |
| design-freeze(`UNTRACED_ITEM`, `REQUIREMENT_UNCOVERED`, `INFRASTRUCTURE_BINDING_*`) | `design_freeze_check` | 예. tactical-data GUIDE와 사전검사 명령. 단 interface에서는 링크된 section GUIDE 안에만 있다 | checklist에 코드 이름으로 포함 |
| 화면 coverage | freeze는 BIZ 단위, reviewer는 재량 | BIZ 단위만 | checklist `C-SURFACE`(AC 단위 질문, gate는 추가하지 않음) |
| `downstream-needs.md` 여섯 질문 | `tactical_contract_reviewer` | tactical-design·domain-model·aggregate·AS·context-boundary·api·data GUIDE에 링크. **tactical-ui에는 없음** | checklist로 흡수해 inline |
| `design-granularity.md` MUST/DEFERRED | reviewer | 대부분의 GUIDE에 링크. **tactical-ui에는 없음** | checklist에 요약하고 원문 링크 유지 |
| 요구사항별 진입→AS→port→저장/사용자 결과 trace | reviewer(`traces`, `INCOMPLETE` 검증) | 아니오. reviewer GUIDE에만 있음 | checklist `C-TRACE`, 작성자 자체 점검 |
| 기존 코드 적합성(재사용 주장 검증, 기존 gateway·controller가 호출을 받는지) | reviewer | 부분적. tactical-design 통합 검토 목록 일부만 | checklist `C-EXISTING` |
| 구체 기술·연결(엔진·라이브러리·실행 방식) | reviewer(interface 모드) | tactical-technology GUIDE(링크) | checklist `C-TECH` |
| actor별 권한·가시성(AC가 말하는 행위자와 API 권한의 일치) | 아무도 명시적으로 강제하지 않음(AC-82가 늦게 발견된 원인) | 아니오 | checklist `C-ACTOR` 신설(질문만, gate 없음) |
| `contradiction` / `wrong_citation` / `decision_not_propagated` | `design_consistency_reviewer` → sweep | 아니오. tactical-data GUIDE는 "reviewer를 시작하라"고만 한다 | checklist `C-CONSIST`를 interface 마지막 자체 점검에 |
| 요구사항 `상태: fixed` | 작업자 판단만(`deepening.md:8`) | 예. 단 잘못된 반환 코드로 | W2: requirements 완료 gate로 이동 |
| 문서 소유권 | `stage_document_ownership_check` | 예 | 유지 |

모순 하나를 함께 고친다. tactical-design·context-boundary GUIDE는 "통합 검토는 하류 질문에 적힌 질문만 적용"이라고 하지만, design 모드 reviewer는 기존 코드 적합성과 trace까지 본다. 작성자가 믿는 검토 범위가 실제 범위보다 좁다.

### 2.3 공통 checklist 제안

- 정본은 파일 하나다. `.harness/internal-skills/tactical-contract-review/references/checklist.md`에 둔다. 항목마다 `ID`, 적용 stage·section, 질문 한 줄, 강제 주체(gate 코드 또는 reviewer), 범위 밖(DEFERRED) 예시를 적는다. `downstream-needs.md`의 여섯 질문을 흡수하고, 그 파일은 checklist의 해당 절로 옮기는 링크만 남긴다.
- 전달은 Harness가 한다. `stage-references.mjs`에 `checklistBlock(stage)`를 추가해 해당 stage·section의 행만 뽑는다. `buildAssignment`는 이 블록을 일반 reference와 따로 다루어 32KB 일괄 탈락과 Codex 강등의 **대상에서 빼고**, 대신 stage당 4KB 상한을 테스트로 고정한다. reviewer에게는 `tacticalReviewAssignment`의 결과에 같은 블록을 `checklist` 필드로 넣는다. 두 경로 모두 provider 독립 포트이므로 어댑터는 바뀌지 않는다.
- reviewer는 finding `summary` 앞에 `[C-xxx]`를 붙인다. finding schema(`validTacticalFinding`의 키 집합)는 바꾸지 않아 기존 결과와 호환된다. checklist에 없는 이유로는 차단하지 않는다는 기존 경계를 checklist 머리에 둔다.

## 3. 작업 항목(우선순위)

### W1 (P0) 없는 문서를 reviewer에게 배정하지 않기 — P3

- 파일: `.harness/src/workflow/tactical-contract-review.mjs`(`tacticalContractReviewDocuments`, `SECTION_DOCUMENTS`), `.harness/internal-skills/design-consistency-review/GUIDE.md`, `.harness/internal-skills/tactical-contract-review/GUIDE.md`
- 동작: reviewer assignment의 `documents`에는 실제 존재하는 문서(초안 또는 정본)만 넣는다. `tacticalContractSnapshot`은 지금처럼 전체 목록을 해시해 부재를 `null`로 기록한다. 이렇게 하면 기존 review snapshot이 무효화되지 않고, 나중에 문서가 생기는 것도 계속 감지된다. 두 reviewer GUIDE는 고정 목록 대신 "assignment의 `documents`만 읽는다. 배정되지 않은 문서의 부재는 발견이 아니다"로 바꾼다.
- 테스트: `tests/tactical_contract_review.test.mjs`에 세 경우를 추가한다. 레거시 문서 없음 → `documents`에서 빠지고 snapshot은 그대로. 레거시 문서만 있는 구형 plan set → 포함. 레거시 파일 생성 → snapshot 변경. `tests/design_consistency_sweep.test.mjs`에서 dispatch envelope의 `documents`를 확인한다.
- 위험: 낮다. 구형 plan set(`domain-model.md`만 있음)은 존재하므로 계속 배정된다.
- 수용 기준: 레거시 문서가 없는 plan set에서 reviewer assignment에 `domain-model.md`·`ui-handoff.md`가 나타나지 않는다. 기존 통과 review가 이 변경만으로 STALE이 되지 않는다.

### W2 (P0) 요구사항 확정 조건을 소유 stage에서 강제 — P2

- 파일: `.harness/src/workflow/requirements-document-gate.mjs`, `.harness/internal-skills/domain-model/references/deepening.md`, `docs/architecture/enforcement.md`
- 동작:
  1. 원인 제거: requirements stage가 `completed/OK`일 때, 머리글과 모든 BIZ의 `상태`가 `fixed`가 아니면 gate가 `REQUIREMENTS_NOT_FIXED`(owner `requirements`)로 거부한다. 같은 stage가 같은 실행 안에서 고친다.
  2. 이미 지나간 plan set을 위한 반환 계약: `deepening.md:8`을 "`requirements.md`가 없거나 `fixed`가 아니면 `blocked / DEPENDENCY_INCOMPLETE`, `owner_stage: requirements`, `dependency_gap`에 현재 상태 행 인용"으로 바꾼다. 그러면 기존 `reopenOwner` 경로가 사용자에게 묻지 않고 requirements를 다시 연다. unblock 답변 처리(`harness.mjs:859`)는 바꾸지 않는다.
- 테스트: `tests/requirements_stages.test.mjs`(문서 gate)에 `draft` 머리글 거부와 `fixed` 통과를 추가한다. `tests/next_reply_protocol.test.mjs`에서 tactical-design이 `DEPENDENCY_INCOMPLETE`/`requirements`를 반환하면 같은 stage가 아니라 requirements가 열리는지 확인한다(기존 경로 회귀).
- 위험: discover가 쓰는 `draft` 초안 단계와 혼동할 수 있다. gate는 requirements stage 완료 시점에만 적용한다. 진행 중인 requirements 실행은 다음 finish에서 한 번 더 고치게 될 수 있다.
- 수용 기준: tactical-design이 `draft` 요구사항으로 시작되지 않는다. 시작되더라도 첫 실행에서 requirements reopen으로 이어지고 사용자 답변을 요구하지 않는다.

### W3 (P0) `rule_coverage` 재작성·폐기 제거 — P1

- 파일: `.harness/scripts/harness-native-stage.mjs`(merge 원천), `.harness/src/workflow/domain-model-gate.mjs`(`mergeRuleCoverage`, 실패 메시지), `.harness/scripts/harness-domain-model-check.mjs`(`--result` 사전검사), `.harness/internal-skills/tactical-design/GUIDE.md`, `domain-model/references/deepening.md`
- 동작(권장안):
  - carry 원천을 "같은 plan set의 이전 tactical-design 실행 중 가장 최근에 `rule_coverage`를 낸 출력"으로 넓힌다. 거부·실패한 실행의 `output.json`도 포함한다. 안전성은 원천이 아니라 gate가 보장한다. gate는 합친 목록을 **현재 문서**에 대해 항목별로 다시 검증한다. 현재 문서에 없는 BC·모델·메서드를 가리키는 carry 항목은 버리고 `RULE_COVERAGE_MISSING`으로 드러낸다.
  - 사전검사 `--result`는 gate와 **같은 merge 함수**를 호출해 같은 판정을 낸다(현재 4eabe013의 사전검사는 merge 없이 검사한다).
  - 작업자 지시: 첫 실행은 전체를 적는다. 이후 실행은 모델·메서드를 바꾼 규칙만 적는다. 오류 메시지에는 carry 원천 실행 id를 적는다.
  - `harness-native-stage.mjs:820` 주석과 GUIDE를 한 문장으로 일치시킨다.
- 테스트: `tests/domain_model_check.test.mjs`에서 (a) 거부된 이전 출력에서 carry, (b) 사라진 메서드를 가리키는 carry 항목은 MISSING, (c) 사전검사와 gate가 같은 결과. 메서드 이름 영어화로 기존 carry 항목이 모두 무효가 되면 한 번 전체 제출로 수렴하는 경우도 확인한다.
- 위험: 의미상 낡은 매핑(메서드는 남았지만 규칙 담당이 바뀐 경우)이 조용히 이어질 수 있다. 이 위험은 4eabe013 이전 설계와 같은 수준이며, gate는 존재만 검사한다. 이 위험을 받아들일지는 사용자 결정 D1이다.
- 수용 기준: 문서 변경 없는 재실행에서 작업자가 `rule_coverage`를 0~수 개만 적어도 통과한다. 거부 뒤 재실행에서 148개를 다시 쓰지 않는다.

### W4 (P1) 리뷰 무효화의 원인을 보이게 하고 결과 보존 — P5

- 파일: `.harness/scripts/harness-agent-event.mjs`(SubagentStart/Stop snapshot 기록), `.harness/src/workflow/tactical-contract-review.mjs`, `.harness/src/workflow/design-consistency-sweep.mjs`, `.harness/scripts/harness-native-stage.mjs`(거부 안내)
- 동작: snapshot과 함께 경로별 해시 맵을 실행 디렉터리에 저장한다. `UNVERIFIED`·`STALE` 거부 메시지에는 바뀐 경로를 "이 실행의 초안", "소스", "다른 단계 문서"로 나누어 적는다. 작업자가 reviewer 실행 중에 초안을 고쳤는지, 추적되지 않은 생성물이 snapshot을 흔드는지 바로 알 수 있다. 판정 규칙은 바꾸지 않는다.
- 테스트: `tests/tactical_contract_review.test.mjs`와 `tests/design_consistency_sweep.test.mjs`에서 바뀐 경로 분류 메시지를 확인한다.
- 위험: 해시 맵 파일이 커질 수 있다(소스 파일 수에 비례). 실행 디렉터리에만 두고 커밋하지 않는다.
- 수용 기준: 모든 STALE/UNVERIFIED 거부가 바뀐 경로를 하나 이상 적는다. 결과 JSON 보존은 W3의 carry로 충족한다.

### W5 (P1) 공통 checklist 도입 — 2.3절, P6

- 파일: 새 파일 `.harness/internal-skills/tactical-contract-review/references/checklist.md`. 수정 파일은 `downstream-needs.md`(축소), `.harness/src/workflow/stage-references.mjs`, `stage-assignment.mjs`, `tactical-contract-review.mjs`(`tacticalReviewAssignment`), GUIDE `tactical-design`·`tactical-ui`·`tactical-api`·`tactical-data`·`tactical-technology`·`context-boundary`·`interface`·`tactical-contract-review`·`design-consistency-review`, `docs/architecture/enforcement.md`
- 동작: 2.3절과 같다. 첫 판의 항목은 `C-ENTRY`, `C-FLOW`, `C-STATE`, `C-FAIL`, `C-CONSIST`, `C-REQCONFLICT`(기존 여섯 질문), `C-TRACE`, `C-EXISTING`, `C-TECH`, `C-ACTOR`, `C-SURFACE`, freeze 코드 참조다. GUIDE의 "하류 질문만 적용" 문장은 "checklist 항목만 적용"으로 바꾼다.
- 테스트: `tests/stage_references.test.mjs`와 `tests/prompt_budget.test.mjs`에서 checklist 블록이 Codex 강등·32KB 탈락 뒤에도 남고 stage당 4KB 이하인지 확인한다. `tests/stage_assignment_profiles.test.mjs`에서 tactical-design·interface assignment에 해당 행이 들어가는지, `tests/tactical_contract_review.test.mjs`에서 reviewer assignment에 같은 블록이 들어가는지 확인한다.
- 위험: assignment가 커진다(prompt-size-reduction 계획과 상충). 행 단위 추출과 상한으로 억제한다. 항목이 늘면 reviewer가 더 많이 차단할 수 있으므로, "checklist 밖 이유로 차단 금지"를 함께 둔다.
- 수용 기준: tactical-design·interface 작성자와 두 reviewer가 같은 ID 목록을 받는다. reviewer finding의 90% 이상이 `[C-xxx]`를 갖는다.

### W6 (P2) 재시도 측정 도구 — 7절

- 파일: `.harness/src/workflow/execution-audit.mjs`, `.harness/scripts/harness-execution-audit.mjs`
- 동작: plan set과 stage별로 실행 수, 거부 gate 코드별 횟수, 같은 이유의 연속 차단, unblock 뒤 같은 차단, reviewer 무효화(STALE/UNVERIFIED/MISSING), `rule_coverage` 제출 항목 수를 집계하는 읽기 전용 `retry-summary`를 만든다.
- 테스트: fixture 실행 디렉터리로 집계 단위 테스트를 만든다.
- 수용 기준: 이 소비자 세션에서 1절의 숫자를 재현한다.

`WORKER_NOT_ORCHESTRATOR`(P4)는 작업 항목이 없다. W6 지표로 재발만 감시한다.

## 4. 의도적으로 유지하는 차단

- reviewer의 `blocking`·`needs_verification` 발견(AC-82, 준비 화면 같은 실제 계약 빈틈)
- review 신선도(STALE/UNVERIFIED). 바이트가 다르면 다시 검토한다.
- 문서 소유권. tactical-design은 `requirements.md`를 고치지 않는다.
- 최종 gate의 `rule_coverage` 완전성 검사. 원천만 넓히고 검사는 그대로다.
- design-freeze BIZ coverage, `design_consistency` 미결 충돌의 사용자 결정
- AC 단위 기계 gate는 **추가하지 않는다**. checklist 질문으로만 다룬다.

## 5. 진행 중인 plan set 호환성

- W1: snapshot 계산을 바꾸지 않으므로 기존 통과 review가 유지된다. 소비자 plan set에 새로 생긴 `docs/specs/<id>/domain-model.md`는 자동으로 지우지 않는다(D2).
- W2: 이미 tactical 단계에 있고 `draft`인 plan set은 다음 tactical-design 실행에서 requirements reopen이 한 번 일어난다. 이번 소비자 plan set은 이미 `fixed`(c3e00fe04)라 영향이 없다.
- W3: `return.schema.json`에 `rule_coverage`가 없는 실행은 지금처럼 제외된다(`requiresRuleCoverage`). 전체 제출은 계속 유효하다.
- W5: finding schema가 바뀌지 않는다. 실행 중인 작업자는 시작 시 만든 assignment를 쓰므로 다음 launch부터 적용된다.

## 6. 소비자 설치·update 영향

- 바뀌는 파일은 모두 managed asset(`.harness/src`, `.harness/scripts`, `.harness/internal-skills/**`)이다. 새 `checklist.md`는 `update.mjs`의 internal-skills 탐색으로 lock에 들어간다. `.codex/agents`·`.claude/agents`와 사용자 소유 파일(`harness.yaml`, guidance, `execution.json`)은 건드리지 않는다.
- 릴리스 절차는 EXEC 설치 절을 따른다. upstream push → 소비자 update → Doctor(lock 해시 일치) → 소비자 `git status`가 변경 없음인지 확인한다. 소비자 `.io` 실행 기록은 update 대상이 아니다.
- `docs/architecture/enforcement.md`에 `REQUIREMENTS_NOT_FIXED`, checklist의 강제 주체 표를 반영한다.

## 7. 재시도 감소 측정

- 기준선(이 세션 12-14): tactical-design 12회 실행(그중 `rule_coverage` 거부 5회, requirements `draft` 차단 4회, review 무효 1회), interface 9회(실행 디렉터리 mtime, UTC 12-14 기준). interface→tactical-design reopen 3회 중 1회는 레거시 문서 오탐이다.
- 지표(W6): (1) 같은 plan set·stage에서 같은 gate 코드로 거부된 횟수, (2) unblock 뒤 같은 차단 횟수(목표 0), (3) 오탐 reopen 수(레거시 문서 부재, 목표 0), (4) 거부 뒤 재실행에서 제출한 `rule_coverage` 항목 수(목표: 변경 규칙 수), (5) STALE/UNVERIFIED 중 원인 경로가 기록된 비율(목표 100%), (6) 발견이 처음 나온 단계(tactical-design reviewer 대 interface reviewer)의 비율.
- 평가 시점은 `downstream-needs.md`의 "효과 확인"과 같다. 다음 plan set이 `to-ticket`까지 끝난 뒤 실행 기록으로만 평가하고, fixture 통과를 효과로 보고하지 않는다.

## 8. 사용자 결정 사항

2026-12-14 결정: W1~W5를 구현한다. D1은 넓힌 carry + 변경분 제출, D2는 `tactical-design.md`에 합치고 삭제, D3은 checklist 질문으로만 둔다. D4는 정하지 않았다.

- D1: `rule_coverage`. W3 권장안(넓힌 carry + 변경분 제출)으로 갈지, 4eabe013의 "매번 전체 제출"을 유지하고 비용을 받아들일지 정한다.
- D2: 소비자 plan set에 오탐으로 생긴 `docs/specs/<id>/domain-model.md`를 처리하는 방법. 내용이 `tactical-design.md`와 겹치면 tactical-design reopen으로 흡수하고 삭제할지, 그대로 둘지 정한다.
- D3: AC 단위 점검을 checklist 질문으로만 둘지(권장), reviewer `traces`를 AC까지 넓힐지(reviewer 비용 증가) 정한다.
- D4: interface의 section GUIDE 네 개가 어느 provider에서도 inline되지 않는 문제. checklist로 충분한지 보고 나서 별도로 다룰지 정한다(prompt-size-reduction 계획과 충돌).
