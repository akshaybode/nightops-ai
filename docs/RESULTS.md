# Local evidence • 19 December 2026 IST

These observations come from the original private development checkout. They describe synthetic workload executions and separate safety drills. They do not establish a hosted analysis or a six-hour run.

| Check | Observation |
|---|---|
| First six imports | One successful control, three pagination failures across two jobs, two upstream failures and three distinct alerts |
| Replay | No new occurrences for identical request IDs |
| Live triage | Omega passed Detective's findings to Reviewer. Ambiguous upstream failures stayed blocked from editing |
| Original pagination regression | Three controls passed. Omitting the last cursor raised a TypeError |
| Local repair | A rejected tool receipt stayed blocked. On a fresh window, Omega supervised one Tirion patch after a read-only check |
| Recovery | The process was killed after it saved the edit. A new process rebuilt the candidate and ran tests. Repeating resume returned the same completed result |
| Candidate | The same four regression cases passed. Four imports succeeded and two upstream failures remained visible |
| After failure handling changes | All 73 ordinary tests passed locally both on the base and in an isolated snapshot with the prior patch. The unmerged candidate remains private |
| Timeout and cancellation | The local drill confirmed both the disposable parent and child exited in each case. A separate network-disabled triage run preserved its failure without another provider call |

The public main branch retains the original exercise. The [regression](../tests/regression/pagination.test.ts) checks that the importer publishes every row exactly once and in order. The editor cannot change that test. Review is required before applying a candidate.
