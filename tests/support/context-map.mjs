// A CONTEXT-MAP.md that places the business of a plan set, for fixtures whose requirements run completes.
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const contextMap = (planSetId, biz = ['BIZ-01', 'BIZ-02']) => `# 컨텍스트 맵

## 2. 경계

| Context ID | Bounded Context | 책임 | 경계 이유 |
|---|---|---|---|
| community | 커뮤니티 | 글을 다룬다 | 한 언어를 쓴다 |

## 서브도메인

| 요구사항 | SD | 이름 | 업무 범위 | 포함 업무 | 분류 | 근거 | 상태 |
|---|---|---|---|---|---|---|---|
| docs/specs/${planSetId}/requirements.md | SD-01 | 게시판 | 글을 쓰고 지운다 | community(${biz.join(', ')}) | core | 차별점이다 | fixed |

## 3. 관계
`;
export const writeContextMap = (root, planSetId, biz) => writeFileSync(join(root, 'CONTEXT-MAP.md'), contextMap(planSetId, biz));
