# NightOps morning briefing

**Overnight · Synthetic fixtures · completed**
Briefing v1 / ledger v1. Overnight schedule only. No six-hour eligibility claim.

## Executive summary

**Start with daily-import &#40;B01, P1&#41;. Reproduce the failure and review the patch before any release.**

For daily-import &#40;B05&#41;, obtain source availability, request status and timing before proposing a fix.

The Detective and Reviewer completed 3 of 3 investigations on Omega, supporting 2 diagnoses and escalating 1 case. Human review is needed for 2 high-priority incidents and 1 medium-priority incident.

Zero verified fixes this shift. Only investigation was in scope. No verified prior B01 patch evidence in this report.

## Shift timeline

Start 2026-12-20T15:50:00.979Z. End 2026-12-20T22:20:06.933Z. Last evidence 2026-12-20T22:20:06.933Z.
Schedule elapsed 23405944 ms. Measured in process 23405944 ms. Wall-clock span 23405954 ms. Planned span 23400000 ms with 900000 ms between passes.

Pass gaps measure time in the same process. A dash means no measurement. Restart gaps are wall-clock estimates, not proof of continuity.

| Pass | Target ms | Start (UTC) | Captured (UTC) | End (UTC) | Elapsed at start ms | Duration ms | Drift ms | Gap ms | Healthy | Failed |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | 0 | 2026-12-20T15:50:01.009Z | 2026-12-20T15:50:01.028Z | 2026-12-20T15:50:32.092Z | 20 | 31083 | 20 | — | 1 | 5 |
| 2 | 900000 | 2026-12-20T16:05:01.060Z | 2026-12-20T16:05:06.920Z | 2026-12-20T16:05:06.926Z | 900071 | 5866 | 71 | 868968 | 1 | 5 |
| 3 | 1800000 | 2026-12-20T16:20:01.090Z | 2026-12-20T16:20:06.867Z | 2026-12-20T16:20:06.874Z | 1800101 | 5784 | 101 | 894164 | 1 | 5 |
| 4 | 2700000 | 2026-12-20T16:35:01.089Z | 2026-12-20T16:35:06.733Z | 2026-12-20T16:35:06.739Z | 2700100 | 5650 | 100 | 894215 | 1 | 5 |
| 5 | 3600000 | 2026-12-20T16:50:01.089Z | 2026-12-20T16:50:06.316Z | 2026-12-20T16:50:06.324Z | 3600100 | 5235 | 100 | 894350 | 1 | 5 |
| 6 | 4500000 | 2026-12-20T17:05:01.089Z | 2026-12-20T17:05:06.544Z | 2026-12-20T17:05:06.550Z | 4500101 | 5460 | 101 | 894766 | 1 | 5 |
| 7 | 5400000 | 2026-12-20T17:20:01.091Z | 2026-12-20T17:20:06.767Z | 2026-12-20T17:20:06.774Z | 5400102 | 5683 | 102 | 894541 | 1 | 5 |
| 8 | 6300000 | 2026-12-20T17:35:01.090Z | 2026-12-20T17:35:07.069Z | 2026-12-20T17:35:07.078Z | 6300101 | 5988 | 101 | 894316 | 1 | 5 |
| 9 | 7200000 | 2026-12-20T17:50:01.089Z | 2026-12-20T17:50:06.468Z | 2026-12-20T17:50:06.474Z | 7200101 | 5385 | 101 | 894012 | 1 | 5 |
| 10 | 8100000 | 2026-12-20T18:05:01.089Z | 2026-12-20T18:05:06.733Z | 2026-12-20T18:05:06.738Z | 8100100 | 5649 | 100 | 894614 | 1 | 5 |
| 11 | 9000000 | 2026-12-20T18:20:01.014Z | 2026-12-20T18:20:06.252Z | 2026-12-20T18:20:06.258Z | 9000025 | 5244 | 25 | 894276 | 1 | 5 |
| 12 | 9900000 | 2026-12-20T18:35:01.067Z | 2026-12-20T18:35:06.698Z | 2026-12-20T18:35:06.707Z | 9900078 | 5641 | 78 | 894809 | 1 | 5 |
| 13 | 10800000 | 2026-12-20T18:50:01.045Z | 2026-12-20T18:50:06.677Z | 2026-12-20T18:50:06.683Z | 10800056 | 5638 | 56 | 894337 | 1 | 5 |
| 14 | 11700000 | 2026-12-20T19:05:01.024Z | 2026-12-20T19:05:06.416Z | 2026-12-20T19:05:06.424Z | 11700035 | 5400 | 35 | 894341 | 1 | 5 |
| 15 | 12600000 | 2026-12-20T19:20:01.089Z | 2026-12-20T19:20:06.604Z | 2026-12-20T19:20:06.611Z | 12600100 | 5522 | 100 | 894665 | 1 | 5 |
| 16 | 13500000 | 2026-12-20T19:35:01.086Z | 2026-12-20T19:35:06.577Z | 2026-12-20T19:35:06.584Z | 13500097 | 5498 | 97 | 894475 | 1 | 5 |
| 17 | 14400000 | 2026-12-20T19:50:01.048Z | 2026-12-20T19:50:06.958Z | 2026-12-20T19:50:06.966Z | 14400060 | 5917 | 60 | 894465 | 1 | 5 |
| 18 | 15300000 | 2026-12-20T20:05:01.007Z | 2026-12-20T20:05:06.421Z | 2026-12-20T20:05:06.428Z | 15300018 | 5421 | 18 | 894041 | 1 | 5 |
| 19 | 16200000 | 2026-12-20T20:20:01.087Z | 2026-12-20T20:20:06.408Z | 2026-12-20T20:20:06.417Z | 16200098 | 5330 | 98 | 894659 | 1 | 5 |
| 20 | 17100000 | 2026-12-20T20:35:01.061Z | 2026-12-20T20:35:06.314Z | 2026-12-20T20:35:06.320Z | 17100072 | 5259 | 72 | 894644 | 1 | 5 |
| 21 | 18000000 | 2026-12-20T20:50:01.087Z | 2026-12-20T20:50:06.451Z | 2026-12-20T20:50:06.461Z | 18000099 | 5373 | 99 | 894768 | 1 | 5 |
| 22 | 18900000 | 2026-12-20T21:05:01.081Z | 2026-12-20T21:05:06.809Z | 2026-12-20T21:05:06.817Z | 18900092 | 5736 | 92 | 894620 | 1 | 5 |
| 23 | 19800000 | 2026-12-20T21:20:01.087Z | 2026-12-20T21:20:06.446Z | 2026-12-20T21:20:06.454Z | 19800098 | 5367 | 98 | 894270 | 1 | 5 |
| 24 | 20700000 | 2026-12-20T21:35:01.089Z | 2026-12-20T21:35:06.785Z | 2026-12-20T21:35:06.795Z | 20700100 | 5706 | 100 | 894635 | 1 | 5 |
| 25 | 21600000 | 2026-12-20T21:50:01.215Z | 2026-12-20T21:50:07.156Z | 2026-12-20T21:50:07.163Z | 21600226 | 5948 | 226 | 894420 | 1 | 5 |
| 26 | 22500000 | 2026-12-20T22:05:01.139Z | 2026-12-20T22:05:06.876Z | 2026-12-20T22:05:06.884Z | 22500150 | 5745 | 150 | 893976 | 1 | 5 |
| 27 | 23400000 | 2026-12-20T22:20:01.058Z | 2026-12-20T22:20:06.918Z | 2026-12-20T22:20:06.925Z | 23400069 | 5867 | 69 | 894174 | 1 | 5 |

No recorded restart.

## Incidents and next actions

162 jobs captured, 27 healthy and 135 failed. Incidents 3. Suppressed 132. Replays 0.

High &#40;P1&#41; marks a synthetic cursor failure with an unchanged batch. Medium &#40;P2&#41; marks a synthetic fetch failure with an unknown cause. These are not production impact ratings.

| Job | Incident | Severity | Occurrences | Repeats | First seen (UTC) | Last seen (UTC) | Investigation | Clue | Uncertainty | Priority / owner | Next action |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| daily-import | B01 | High | 54 | 53 | 2026-12-20T15:50:01.021Z | 2026-12-20T22:20:01.096Z | finished | Missing final cursor, TypeError, and unchanged prior batch. | The evidence points to cursor handling. A fix still needs verification. | P1 / Import job maintainer | Reproduce the failure and review the patch before any release. |
| reconcile-import | B01 | High | 27 | 26 | 2026-12-20T15:50:01.021Z | 2026-12-20T22:20:01.096Z | finished | Missing final cursor, TypeError, and unchanged prior batch. | The evidence points to cursor handling. A fix still needs verification. | P1 / Import job maintainer | Reproduce the failure and review the patch before any release. |
| daily-import | B05 | Medium | 54 | 53 | 2026-12-20T15:50:01.022Z | 2026-12-20T22:20:01.096Z | finished | Generic fetch failure without status or timing. | The alert cannot distinguish a transport problem from an upstream response failure. | P2 / Upstream service owner | Obtain source availability, request status and timing before proposing a fix. |

Counts and timing use verified shift records. Healthy jobs are counted but not named.

## Prior B01 review (not work from this shift)

Not requested

This shift created no PR, performed no deployment, and made no Git writes.

## Budget and unknowns

| Budget | Cap | Reserved | Actual / confirmed |
| --- | --- | --- | --- |
| Batches | 1 | 1 | 1 |
| Passes | 27 | 27 | 27 |
| Executions | 162 | 162 | 162 |
| Model starts | 6 | 6 | 6 |
| Prior review checks | 0 | 0 | 0 |
| New paid calls &#40;INR&#41; | 0 | — | 0 |
| Editor turns | 0 | — | 0 |
| Git writes | 0 | — | 0 |
| PRs created | 0 | — | 0 |
| Elapsed time &#40;ms&#41; | 23520000 | — | 23405944 |
| Clock drift limit per check &#40;ms&#41; | 30000 | — | Full drift not measured |

Electricity was not measured.
