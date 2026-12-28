# ui.md 템플릿

`docs/implementation/<plan-set-id>/ui.md`는 frontend-design-brief가 소유하는 화면 추적표다. UI가 적용될 때만 쓴다. 화면이 무엇을 보여 주는지만 적고 배치·스타일은 적지 않는다. 표의 열 이름은 실행기의 검증 계약이다. 사용자 문서인 `ui-handoff.md`는 이 문서로 대신하지 않고 수정하지 않는다.

```markdown
# UI 화면

| 화면 | AS | 필요 응답 필드 | 근거 |
|---|---|---|---|
| 로그인 | AS-03 | `token`, `user.name` | AS-03 (BIZ-02) |
```

- `AS`: 화면이 호출하는 `tactical-design.md`의 Application Service 메서드. 설계에 없으면 `UI_FIELD_UNKNOWN_AS`로 거절된다.
- `필요 응답 필드`: 화면이 그 AS 결과에서 표시할 필드 식별자를 쉼표로 적는다. 같은 AS를 추적하는 `api.md` endpoint의 `응답 필드`에 없으면 `UI_FIELD_NOT_IN_RESPONSE`로 tactical-api가 다시 열린다.
- `근거`: `AS-xx`나 BIZ/INV/EX/AC ID. 추적되지 않는 화면은 적지 않는다.
