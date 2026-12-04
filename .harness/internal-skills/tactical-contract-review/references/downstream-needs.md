# 하류 단계가 묻는 경로 완결성

뒤 단계(tactical-api, tactical-data, context-boundary 통합 검토)는 아래 여섯 질문만 묻는다. 작성자는 끝내기 전에 설계를 읽어 각 질문에 답한다. 새 섹션이나 표를 더하지 않고, 답이 없으면 그 자리에서 고치거나 소유 stage로 돌려 보낸다. 범위는 [설계 해상도](design-granularity.md)의 MUST 목록이며 DEFERRED 세부는 묻지 않는다.

## 질문

1. **진입**: 요구가 말하는 바깥 결과마다 그것을 일으키는 호출자(endpoint, 이벤트, 다른 AS)가 있고 Application Service에 닿는가. 누가 묻나: tactical-api.
2. **흐름**: AS가 쓰는 입력 개념마다 만드는 쪽(호출자 또는 앞 단계)이 있고, 만들어진 결과마다 쓰는 쪽이 있는가. 누가 묻나: context-boundary, tactical-api.
3. **상태와 자료**: INV·EX·AC가 말하는 상태 변경과 저장 자료 종류마다 그것을 수행하는 모델 메서드·호출과 그 시점이 있는가. 누가 묻나: tactical-data, context-boundary.
4. **실패 결과**: AS가 부르는 port마다 AS가 분기하는 실패 결과가 이름으로 적혀 있는가. 누가 묻나: context-boundary, tactical-data.
5. **문서 일치**: 같은 업무 결과를 다시 적은 문서(technology, data, api, 설계, 다이어그램)끼리 결과가 어긋나지 않는가. 누가 묻나: 모든 뒤 단계.
6. **요구 충돌**: 요구와 CONTEXT가 충돌해 설계로 풀 수 없는가. 그렇다면 설계로 우회하지 말고 requirements-fix로 보낸다. 누가 묻나: 모든 단계.

## 경계

이 목록 밖의 이유로는 되돌리지 않는다. 필드 타입·수치 한도·이름 같은 DEFERRED 세부는 이 질문에 속하지 않는다.
