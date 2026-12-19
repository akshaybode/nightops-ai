# NightOps AI

NightOps runs a synthetic batch importer and groups repeat failures into incidents for the morning engineer. Detective proposes a cause from the observed facts. Reviewer checks the evidence and can escalate the incident. Omega saves progress between the two agents.

**Night Shift 2026 prototype.** The importer has a known final-page defect, tracked by a separate failing regression. The batch tool cannot edit code, publish changes or deploy. It accepts only the built-in synthetic workload. A separate repair command lets Omega supervise Tirion on one eligible incident. It produces a local patch for human review. SonarQube Cloud verification, the morning report and the qualifying six-hour run remain open.

## Failure checks and CI

Run `node tools/timeout-drill.ts` on the configured Linux x64 host to test Omega process cleanup without a model call. The repair CLI now reports known usage and the number of missing receipts. See the [failure checks](docs/RESULTS.md).

The [GitHub workflow](.github/workflows/verification.yml) tests main and pull requests targeting main. Its SonarQube Cloud job requires explicit activation and a protected environment. See the [scan requirements](docs/SETUP.md#sonarqube-cloud).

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

Tirion is the primary builder. It wrote the application, package manifest, automated tests, process drill, GitHub workflow and SonarQube configuration using gpt-6.2-sol via the participant's ChatGPT sign-in. OpenAI Codex researched the rules, set up WSL and the local model, prepared prompts, reviewed changes, ran npm and verification commands, recorded results and wrote documentation. npm generated the dependency lock. Omega Core orchestrates Detective and Reviewer with Qwen2.5 1.5B via Ollama. Its CommandSubagentRunner also supervised Tirion generating the B01 candidate. Codex packaged the checked patch on a separate local review branch. See the [contribution record](docs/AI_USAGE.md).

## License

[MIT](LICENSE) for original work. The pinned Omega Core and Omega Memory packages carry their own Apache-2.0 licenses. No model weights or external binaries are bundled.
