# Runtime requirements

The ordinary suite, synthetic importer and incident grouping use Node 24 and the locked npm dependencies. Development used Node 24.24.0, npm 11.21.3 and Omega Core 1.5.0 on Ubuntu 22.04 under WSL2. State belongs on private Linux storage. See [commands](../README.md).

## Local investigations

Live triage uses Ollama 0.40.23 and Qwen2.5 1.5B. The endpoint is pinned to loopback. Use a new run identifier after a blocked investigation. The two agent roles use the same model and have no editing tools.

## Supervised repair

The first adapter is specific to the development machine layout. It expects an authenticated Tirion 0.5.0.983 workspace for `~/nightops-ai`, the local OAuth profile identified in [isolation.ts](../src/repair/isolation.ts), a working Bubblewrap user namespace and the user-local Git 2.56.1 tree. It requires trusted binaries and a clean checkout of the defective base. The verifier mounts the installed dependencies read-only and disables networking. The editor sends the pinned synthetic importer to its model provider. Keep authentication and all runtime state out of Git. Missing prerequisites block the repair.

The standalone timeout drill checks a fixed Linux x64 Node installation and shared libraries. It uses two disposable processes with no model calls. This host-specific check is separate from the portable offline suite.

## SonarQube Cloud

The workflow separates test execution from the trusted main scan. Cloud CI requires protected environment `nightops-sonar-main`, environment secret `SONAR_TOKEN` and repository variables `SONAR_PROJECT_KEY`, `SONAR_ORGANIZATION` and `SONAR_GATE_NAME`. The EU checker requires the current build identifier, task, analysis, revision, gate, conditions and public main ref to agree. Only after confirming CI analysis is the selected method should a maintainer set `NIGHTOPS_SONAR_ENABLED` to literal `true`. Do not run automatic and CI analysis together. A skipped job supplies no gate evidence.

## Windows host

The optional [PowerShell 7 launcher](../tools/Start-NightOpsShift.ps1) expects Ubuntu-22.04 in WSL, `~/nightops-ai`, user-local Node v24.24.0 and Ollama under `~/.local/bin`. Start the loopback server and pull Qwen first. Run from a local Windows checkout with the same code. Keep the machine plugged in, the lid open and the session running.

```powershell
pwsh -NoProfile -File .\tools\Start-NightOpsShift.ps1 -CheckOnly
pwsh -NoProfile -File .\tools\Start-NightOpsShift.ps1 -Probe
$shiftId = 'night-' + [DateTimeOffset]::UtcNow.ToUnixTimeSeconds()
pwsh -NoProfile -File .\tools\Start-NightOpsShift.ps1 -ShiftId $shiftId -Profile overnight
```

The preflight checks AC, the CLI, Node and model availability. The probe briefly requests and releases wake protection. The launcher holds a temporary wake request while the shift runs on AC. It releases that request when WSL returns, AC becomes unavailable or the time limit expires. It leaves the power plan unchanged. A restart, manual sleep or closed lid can interrupt the process. If the wrapper exits with 125, inspect the Linux shift before deciding what to do. The wrapper cannot confirm a successful completion in that case.

## Checking an existing repair

The following advanced paths require a completed local B01 repair, its original batch ID and matching GitHub evidence. They are specific to this repository. Use the full 40-character candidate SHA.

```bash
node src/repair.ts gate "$batch" B01 "$pr" "$head_sha"
node src/repair.ts recover "$batch" B01 "$head_sha"
```

The read-only `gate` command checks a single existing draft against current main, the exact patch, GitHub Actions and SonarQube Cloud. Its commit must have current main as its only parent. The [historical draft](https://github.com/akshaybode/nightops-ai/pull/1) targets the earlier revision `5d0056b`. Once main advances, a fresh check must reject that old base.

Use `recover` only with authorization for one possible local Tirion correction. It searches for the existing draft, saves its identity and reconciles interrupted work. Only a confirmed actionable PR rating failure with passing main can trigger that correction. A reserved retry stays spent if its outcome is lost. Completed decisions are historical on replay. Neither command publishes, approves, merges or deploys changes.
