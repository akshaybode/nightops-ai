# Verification results

## Overnight run · 20–21 December 2026 IST

The [timestamped run summary](../runs/n08-20dec-overnight-01/README.md) covers 27 completed passes and three investigations. See the [morning briefing](../runs/n08-20dec-overnight-01/morning.md) for job-level decisions. A fresh archive of the executed revision passed 191 offline tests. Local line coverage was 4,132 of 5,211 lines across 29 TypeScript sources. This count is independent of hosted analysis.

## Earlier repair and recovery evidence

[Draft 1](https://github.com/akshaybode/nightops-ai/pull/1) changes only the final cursor check. The same four regression cases went from three passing on the original importer to four passing on the patch. The [hosted verification](https://github.com/akshaybode/nightops-ai/actions/runs/50502005975) and [Sonar analysis](https://sonarcloud.io/summary/overall?id=akshaybode_nightops-ai&pullRequest=1) for `8f52b3d` passed against base `5d0056b`. Automatic analysis omitted new-code coverage. The strict release check remained blocked.

A separate restart drill stopped verification after draft discovery. A fresh process reused the same draft without a second PR. An injected rating failure exercised one real isolated Tirion correction. Replay made no second edit. The failed rating was a test input. No hosted gate was changed.

## Baseline · 19 December 2026 IST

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
| After failure handling changes | All 73 ordinary tests passed locally both on the base and in an isolated snapshot with the prior patch. The candidate was subsequently published as draft 1 |
| Timeout and cancellation | The local drill confirmed both the disposable parent and child exited in each case. A separate network-disabled triage run preserved its failure without another provider call |

The public main branch retains the original exercise. The [regression](../tests/regression/pagination.test.ts) checks that the importer publishes every row exactly once and in order. The editor cannot change that test. Review is required before applying a candidate.
