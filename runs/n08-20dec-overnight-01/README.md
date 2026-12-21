# NightOps AI · Overnight run

**20–21 December 2026 IST** · [Morning report](morning.md) · [Offline dashboard](morning.html) · [Structured report](morning.json) · [Redacted timeline](night-shift.jsonl)

All 27 scheduled passes finished during **6 h 30 min 5.944 s** of measured process time. The importer ran 162 synthetic jobs. It produced 27 healthy results and 135 failures. Grouping left three incidents and suppressed 132 repeat alerts. The incidents need human review. The shift had no authority to edit, publish or deploy.

| Observation | Result |
|---|---|
| Run | `n08-20dec-overnight-01` on local revision `52d2835` |
| Start | 20 December 2026, 21:20:00.979 IST (15:50:00.979 UTC) |
| End | 21 December 2026, 03:50:06.933 IST (20 December, 22:20:06.933 UTC) |
| Wall-clock span | 23,405.954 seconds |
| Monotonic span | 23,405.944 seconds |
| First pass start to final pass end | 23,405.916 seconds |
| Schedule | 27 of 27 slots, every 15 minutes. Largest start offset 226 ms |
| Pass failures, missed slots and restarts | 0 each |
| Agent work | 3 investigations, 6 local calls, no repeated calls |
| New API charges | ₹0. Electricity was unmeasured |

## Morning decisions

| Job and incident | Failures | Repeats | Review |
|---|---:|---:|---|
| daily-import · B01 | 54 | 53 | Reproduce the omitted final cursor and review the existing draft separately. |
| reconcile-import · B01 | 27 | 26 | Confirm that the same cursor handling is valid for reconciliation. |
| daily-import · B05 | 54 | 53 | Obtain upstream availability, status and timing. The generic failure cannot establish a cause. |

The first pass reserved and completed two Omega agents per incident group. Detective proposed a diagnosis and Reviewer checked it using Qwen2.5 1.5B through local Ollama. The other 26 passes each ran six new importer jobs and checked the prior investigations. The alerts recurred without a new group. The launcher waited between scheduled passes. The elapsed time includes those waits. No model ran continuously. No code repair, pull request, Sonar scan or remote review was part of this run.

## Evidence and verification

The included JSON Lines file is a redacted projection of the saved shift and child timelines cross-checked against the captured launcher output. All timestamps ending in `Z` are UTC. The event time for each `pass_finished` is its end. The same row includes the start, capture time, incremental job counts and cumulative totals. Passes are numbered 1 through 27. Use the final totals directly. The report and the log are separate views of the same evidence.

The Windows host and WSL launcher completed with exit code 0. One process recorded all 85 shift events and no restarts. No workflow prompt received a human answer. Codex monitored read-only status, including a user-requested status check. No command changed the shift during the window. The separate restart drills were outside this run.

All 162 distinct job IDs and record digests matched the cumulative batch. Each child timeline matched its saved completion digest. All six model reservations matched agent checkpoints and six successful loopback responses. The 31 source, package and launcher file digests matched before and after the shift. Re-export preserved all 12 checked state, timeline and report file hashes. The host clock and process duration differed by 10 ms. These checks establish local consistency. Organizer review and public submission remain separate.

Original records stay in private storage. The log omits process IDs, private paths, individual request IDs, model text and raw checkpoints. The original timeline digest in its terminal row refers to the private source. The report JSON digest refers to the accompanying UTF-8 file with LF line endings. On 21 December 2026, after initial publication, the HTML was generated again from a copy of the same saved ledger to improve the timing table on narrow screens. All 27 timing rows and 118 timestamps matched the original. The log, Markdown and JSON in Git are unchanged. Git copies omit trailing spaces in Markdown and HTML. The original report files remain in private storage.

## Reproduce a separate run

Use the documented pinned Linux checkout with the local model already running. Choose a new ID for every independent attempt. The following command was used from the local Windows checkout with the WSL project under `~/nightops-ai`. The ID shown here is already occupied.

```powershell
pwsh -NoProfile -NonInteractive -File .\tools\Start-NightOpsShift.ps1 -ShiftId n08-20dec-overnight-01 -Profile overnight
```

The Windows launcher checked AC and requested temporary wake protection. The laptop stayed on AC through the guard's final check. Closing the lid, manually sleeping, rebooting or losing WSL can still end a future run. The observed schedule and records apply to this run only.
