# NightOps AI

NightOps turns repeated batch failures into a morning review queue. It runs a synthetic importer, groups failures by job and symptom, then sends each group to two agents on Omega Core. **Detective** proposes a cause. **Reviewer** checks the observations and flags gaps that need a human decision.

[Morning report](runs/n08-20dec-overnight-01/morning.md) · [Run summary](runs/n08-20dec-overnight-01/README.md) · [UTC log](runs/n08-20dec-overnight-01/night-shift.jsonl) · [SonarQube Cloud](https://sonarcloud.io/summary/overall?id=akshaybode_nightops-ai) · [GitHub Actions](https://github.com/akshaybode/nightops-ai/actions/workflows/verification.yml)

## What happened overnight

From 21:20 IST on 20 December to 03:50 IST on 21 December 2026, the launcher ran **27 scheduled passes in 6 h 30 min 5.944 s** with no restarts. Every pass executed six fresh jobs. Of 162 jobs, 27 succeeded and 135 failed. Grouping suppressed 132 repeat alerts.

| Incident | Failures | Morning decision |
|---|---:|---|
| Daily import · missing cursor | 54 | Reproduce the last-page failure and review the proposed patch |
| Reconciliation · missing cursor | 27 | Check that the same end condition applies to this job |
| Daily import · upstream failure | 54 | Collect source status and timing before changing code |

The first pass used six local model calls. The remaining passes checked earlier investigations and collected fresh occurrences. The shift had no editor or publication access. The [separate supervised repair](#propose-a-repair-for-the-missing-cursor) lets Omega invoke Tirion for a guarded edit. The [one-line draft](https://github.com/akshaybode/nightops-ai/pull/1) remains unmerged so the regression is reproducible.

To open the dashboard after cloning, open [morning.html](runs/n08-20dec-overnight-01/morning.html) locally. The page works offline. Keep the adjacent Markdown and [JSON](runs/n08-20dec-overnight-01/morning.json) files with it.

## Failure checks and CI

Run `node tools/timeout-drill.ts` on the configured Linux x64 host to test Omega process cleanup without a model call. The repair CLI now reports known usage and the number of missing receipts. See the [failure checks](docs/RESULTS.md).

The [GitHub workflow](.github/workflows/verification.yml) tests main and pull requests targeting main. SonarQube Cloud runs automatic analysis separately. That analysis does not import the LCOV artifact. The optional protected scanner job stays disabled. See the [scan requirements](docs/SETUP.md#sonarqube-cloud).

## Run the prototype

Use Linux or WSL2 with Node 24 x64 and npm. See the [setup guide](docs/SETUP.md) for the optional model server and editor. The following commands run the ordinary test suite and a synthetic batch without model access.

```bash
git clone https://github.com/akshaybode/nightops-ai.git
cd nightops-ai
npm ci --ignore-scripts --no-audit --no-fund
npm test
node src/batch.ts start "offline-$(date +%s)"
```

The ordinary suite includes actual importer executions and labeled fixtures. Run the separate regression described below to see the known failure.

## Detect recurring batch failures

Use an ID for a single observation window. From the Linux project root run the following commands. Detection and replay run offline. Before running investigate, confirm the local server is running and has the model with `ollama list`. See the server instructions below for first-time setup. A failed model call can block the investigation.

```bash
window="shift-$(date +%s)"
node src/batch.ts start "$window"
node src/batch.ts replay "$window"
node src/batch.ts collect "$window"
node src/batch.ts investigate "$window"
node src/batch.ts inspect "$window"
```

Each collection invokes the importer six times. The first workload on the defective base should produce the following results.

| Job and symptom | Failed executions | Incidents | Operator decision |
|---|---:|---:|---|
| Daily import, omitted cursor on page two | 2 | 1 | Reproduce before considering a repair |
| Reconciliation import, same cursor error | 1 | 1 | Keep the separate job visible |
| Daily import, indistinguishable source failures | 2 | 1 | Ask for source status and timing |

The sixth invocation uses an explicit end marker and succeeds. Replaying the same execution IDs adds nothing. Collecting again adds new occurrences under the same three fingerprints. A fingerprint describes a shared symptom for one job. It cannot establish that two upstream failures have the same cause.

**Known failing regression.** Run `npm run reproduce` separately. The omitted-cursor case currently raises a TypeError before publication. Three controls should pass and this one case should exit nonzero. The ordinary `npm test` suite checks unaffected behavior and detection. The [repair results](docs/RESULTS.md) compare the same four assertions before and after the edit.

The batch commands print JSON. Each window has a private ledger under `~/.local/state/nightops-ai/<window>/` and one saved investigation per fingerprint. A ledger holds 256 executions at most, allowing 42 full collections. Use a fresh window after a code or evidence change. Repeated investigation checks each saved timeline and reuses completed work. If an investigation is blocked, preserve the ledger for review. A saved intent with missing child state cannot safely be retried.

## See a new incident arrive mid-run

The original overnight run above investigated the three groups it saw on the first pass. A **separate rolling exercise** changes the workload while the program runs. The importer, validator, grouping code and two Omega agents operate on real executions with synthetic responses. The input schedule controls when a fault first appears. The investigator selects work from pending fingerprints in the ledger.

| Pass | Change in the input | Expected new calls |
| --- | --- | ---: |
| 1 | The daily importer receives two pages and no final cursor | 2 |
| 2–3 | New daily failures repeat that symptom | 0 |
| 4 | Reconciliation encounters the same error for the first time | 2 |
| 5 | Both jobs repeat | 0 |
| 6 | A missing source and a timeout produce the same outward error | 2 |
| 7 | All three symptoms recur | 0 |

With [the local model ready](docs/SETUP.md) on the defective base, run this short exercise from the project root. It takes several minutes on a CPU.

```bash
id="rolling-$(date +%s)"
node src/rolling.ts start "$id"
node src/rolling.ts inspect "$id"
node src/rolling.ts resume "$id"
```

Look for 42 jobs, 22 failures, 19 repeats and three groups. The third group needs human review. Check each pass's `newGroups` and `reservedModelCalls`. Completed work is read from disk on resume. If an investigation may already have started and its result is uncertain, preserve the state for inspection. Each new group reserves two of six local calls. The rolling exercise cannot edit files in the repository or create PRs.

<details>
<summary>Recorded short run · 21 December 2026 · 42 executions</summary>

These UTC times come from the seven completed passes and their child timelines. Each pair of reservations ran Detective and then Reviewer. Repeated symptoms kept their original investigation. The ambiguous fetch failure required a person.

| Pass | Start (UTC) | Failures | Repeats | New investigation | Model reservations (UTC) |
| ---: | --- | ---: | ---: | --- | --- |
| 1 | 12:26:28.912 | 2 | 1 | daily-import B01 | 12:26:36.332, 12:26:45.050 |
| 2 | 12:27:05.962 | 2 | 2 | — | — |
| 3 | 12:27:15.586 | 2 | 2 | — | — |
| 4 | 12:27:26.682 | 3 | 2 | reconcile-import B01 | 12:27:40.355, 12:27:52.321 |
| 5 | 12:28:03.008 | 3 | 3 | — | — |
| 6 | 12:28:16.842 | 5 | 4 | daily-import B05 | 12:28:37.044, 12:28:40.138 |
| 7 | 12:28:48.267 | 5 | 5 | — | — |

The run ended at 12:29:06.152 UTC with 20 healthy jobs and 22 failures. Of those failures, 19 repeated a known symptom. Resuming the completed run returned the identical report. No edits were allowed in this exercise.

</details>

In a development rehearsal we stopped the process after two completed passes. A different process resumed the same exercise, investigated the later arrivals and finished with reservations of `2, 0, 0, 2, 0, 2, 0`. The last group was escalated. A second resume returned identical output. This interrupted check is separate from the original 27-pass run.

For a separate long exercise use a fresh ID and `node src/rolling.ts start "$id" overnight`. The target is seven passes 65 minutes apart. The overnight profile checks the boot clock and rejects a start more than five minutes late. It records a restart separately and caps elapsed time at 6 hours 45 minutes. The Windows host also accepts `-Profile rolling-overnight`. A short test or an interrupted exercise cannot establish continuous overnight operation. The [original recorded shift](runs/n08-20dec-overnight-01/README.md) remains the qualification record.

### Follow the repair into review

After the rolling exercise completes, use its `batchId` in place of the batch window in the [supervised repair steps](#propose-a-repair-for-the-missing-cursor). Only a supported daily B01 qualifies. The original test, an isolated Tirion edit and verification of the unchanged tests must all succeed before review. A human controls publication. Keep the local receipt on the same checkout.

For an already approved and published draft, the read-only command below invokes Omega's GitHub and Sonar verification. Use the full expected head commit and the actual PR number. It cannot create a branch or PR.

```bash
node src/repair.ts gate "$batch_id" B01 "$pr_number" "$head_sha"
```

The verifier checks the exact local base revision for new candidates, single-file diff, CI results, branch references and matching Sonar results. In a live check, the original draft returned `ref_changed` when its original base no longer matched main. It retains its pinned historical branch. The next candidate uses `codex/b01-cursor-v2`. A passed automatic analysis can still omit new-code coverage. Human review remains required and the strict release decision stays blocked.

## Propose a repair for the missing cursor

On the [configured WSL host](docs/SETUP.md), start from a clean defective base after the investigation above. This uses the existing Tirion subscription and sends the synthetic importer to the model. Check quota first.

```bash
npm run repair -- start "$window" B01
npm run repair -- inspect "$window" B01
```

Only a supported daily-import B01 diagnosis qualifies. The command reproduces the original error, checks a read-only Tirion turn and permits one patch call in an isolated copy. It accepts only a narrow change to the pagination end condition. A separate, network-disabled test process runs the unchanged regression and the full ordinary suite. A successful result reports `local_candidate` and a patch path relative to `~/.local/state/nightops-ai/`. Review the diff before taking any action. No branch creation, push, approval or deployment happens in the command.

For an interrupted run with a saved edit, use `npm run repair -- resume "$window" B01` on the same Git revision. Repeating resume on a completed attempt returns the saved result. Preserve a blocked attempt for investigation. Starting again with the same ID is refused. See the [actual recovery drill](docs/RESULTS.md).

## Start the model and try individual cases

In one Linux terminal start the local server if needed. Leave it running for live tests.

```bash
OLLAMA_NO_CLOUD=1 OLLAMA_HOST=127.0.0.1:11434 OLLAMA_NUM_PARALLEL=1 \
  OLLAMA_MAX_LOADED_MODELS=1 OLLAMA_CONTEXT_LENGTH=4096 ollama serve
```

In a second terminal at the project root, pull the model once. The following standalone examples use fixed templates for testing the handoff. Use the batch commands above to capture actual importer executions.

```bash
ollama pull qwen2.5:1.5b
run="triage-$(date +%s)"
node src/cli.ts start "$run" B01
node src/cli.ts inspect "$run"
node src/cli.ts start "$run-unknown" B05
```

Read the final JSON line. A `finished` event can be a human escalation. A `failed` event exits nonzero. Inspect replays the recorded events offline. Resume of a terminal run returns its saved outcome. Use a fresh ID for a new investigation. Run IDs begin with a letter or number and allow up to 64 ASCII letters, numbers, underscores or hyphens.

## Run an unattended shift

Start Ollama and pull the model as described above. Run one of the two profiles from the Linux checkout with a fresh ID. Leave the terminal and model server running until the report path appears. A rehearsal takes about 30 minutes.

```bash
shift_id="night-$(date +%s)"
node src/shift.ts start "$shift_id" rehearsal
```

| Profile | Cadence | Passes | Maximum jobs | Planned duration |
|---|---|---:|---:|---|
| `rehearsal` | 5 minutes | 7 | 42 | 30 minutes |
| `overnight` | 15 minutes | 27 | 162 | 6 hours 30 minutes |

For the long run use `overnight` in place of `rehearsal`. Each shift reserves at most six local model starts, with zero paid calls, editor turns, Git writes or new PRs. Use AC power and prevent idle sleep. See [Windows setup](docs/SETUP.md#windows-host) for the optional foreground wrapper used in the recorded run.

- `node src/shift.ts inspect "$shift_id"` reads the saved progress without taking over the run.
- `node src/shift.ts resume "$shift_id"` records a restart after an interruption. It checks completed work against saved evidence. It never replays uncertain model calls. Run interruption drills separately from an uninterrupted shift.
- `node src/shift.ts export "$shift_id"` regenerates the briefing from the ledger. Each complete export has HTML, Markdown and JSON. Failed or incomplete evidence stays visible.

The optional Linux `--review` flag rechecks a specific historical draft. It requires the original private repair record and current matching public evidence. A fresh clone cannot reproduce those private receipts. The recorded overnight run omitted this flag.

## Repeat the recovery drill

In a separate disposable run, use `node src/cli.ts start drill-01 B01 --hold-after-detective`. Wait for the **hold_after_detective** event with Reviewer next. It pauses for 60 seconds. In another shell, verify the printed PID belongs to this disposable Node command with `ps -p PID -o args=`. Only during that pause, replace PID with the verified number and run `kill -KILL PID`. Wait for the first shell to report termination. From the project root run the following commands.

```bash
node src/cli.ts resume drill-01
node src/cli.ts resume drill-01
node src/cli.ts inspect drill-01
```

Expect the same run ID, a new PID for Reviewer, one call reservation per agent and one finished event. The second resume prints that saved event again. Choose a new ID on each drill. Keep this separate from unattended qualification.

Private run state lives under `~/.local/state/nightops-ai/<run-id>/`. The optional `NIGHTOPS_STATE_DIR` must be an absolute private Linux path outside Git. The CLI pins the local endpoint and model and rejects conflicting overrides. No .env loader or API key is needed. Keep state, raw transcripts and credentials out of the repository.

## AI disclosure

Tirion is the primary builder. It wrote the application, package manifest, automated tests, process drill, GitHub workflow and SonarQube configuration using gpt-6.2-sol via the participant's ChatGPT sign-in. OpenAI Codex researched the rules, set up WSL and the local model, prepared prompts, reviewed changes, ran npm and verification commands, recorded results and wrote documentation. npm generated the dependency lock. Omega Core orchestrates Detective and Reviewer with Qwen2.5 1.5B via Ollama. Its CommandSubagentRunner also supervised Tirion generating the B01 candidate. Tirion also implemented the draft verification and recovery paths, bounded shift launcher, Windows wake guard, report renderer and tests. Codex packaged the [draft](https://github.com/akshaybode/nightops-ai/pull/1), monitored the overnight run and prepared the redacted evidence. See the [contribution record](docs/AI_USAGE.md).

**Demo production.** Codex wrote the script, edited the recorded terminal excerpts, and created the charts, score and captions. HeyGen generated the Indian English narration using its Neha AI voice. The demo distinguishes the uninterrupted overnight run from the separate recovery drill and repair replay.

## License

[MIT](LICENSE) for original work. The pinned Omega Core and Omega Memory packages carry their own Apache-2.0 licenses. No model weights or external binaries are bundled.
