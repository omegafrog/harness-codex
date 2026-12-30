# requirements: 좁은 변경

The requirements are written. This run only puts the user's answers into them, the decisions the user took in event storming (`Decisions of the user to write down`, each with its question id), or the changes a request of the user names (`User revision` in this assignment). `<change_brief>` holds all you need of the documents: the answers, the activities concerned and their review rows. When the request reaches further than these activities, search the draft for just what is missing. Do not read `requirements.md`, `stakeholder-analysis.md`, the template, the coverage checklist, the previous result or the full GUIDE, except where a step here sends you.

1. Run `node .harness/scripts/harness-requirements.mjs draft --execution-id <execution_id>`. It prints the paths of the draft; edit only that.
2. In one edit write every answer and every requested change down, in the draft and in `requirements-review.md`:
   - The answer goes into the rule or exception it settles. State it in exactly one entry. An answer about one failure holds for the same kind of failure in the other steps of these activities.
   - Whatever else the user's words ask for is done too, and whatever the change makes untrue is corrected.
   - A request that only rewords an entry keeps its meaning, its id and its source row.
   - Keep the look: one fact per line, at most 35 characters, ending on a noun or an action; `상황`, `처리`, `재실패` lines in an exception; bare ids. Drop no condition, limit or result.
   - In `requirements-review.md`: the 6.5 row and the 6.6 `GAP` row become `확정` with the id of the entry, and section 7 gets one row for that id: `사용자 답변` and the question id, or `사용자 수정 지시` when the request changes a rule.
   - An answer that is itself a question, a doubt or another proposal: read step 9 of the GUIDE first.
3. Run `node .harness/scripts/harness-requirements.mjs verify --execution-id <execution_id> --final --no-domain-change`. While it prints `gap_rows.reviewer_waits_for`, repair that first, together with every other error it names, and run it again. When `gap_rows.reviewer_needed` is true, start one fresh `requirements_gap_reviewer` with exactly the text of `gap_rows.reviewer_prompt`. That one run checks the gaps and the answers; edit nothing while it runs. Correct what it returns, then run the command again. Start another reviewer only when the command still asks for one.
4. A new question is asked only for a `high` gap that follows from an answer; steps 7 and 8 of the GUIDE say how. The number of attempts of internal work is no question.
5. When the header is still `draft` or the command names contexts, terms or the common sections, do steps 10 and 12 to 17 of the GUIDE for them; read just those steps. Otherwise leave these documents alone.
6. Submit when the command prints `ready: true`: `completed/OK` with `requirements.md`, `requirements-review.md` and `CONTEXT-MAP.md`. `result.summary` is for the user's approval, in Korean: at most 12 lines, one per activity with the number of rules, exceptions and completion conditions and its core, last the path of the document.
