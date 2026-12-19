# Runtime requirements

The ordinary suite, synthetic importer and incident grouping use Node 24 and the locked npm dependencies. Development used Node 24.24.0, npm 11.21.3 and Omega Core 1.5.0 on Ubuntu 22.04 under WSL2. State belongs on private Linux storage. See [commands](../README.md).

## Local investigations

Live triage uses Ollama 0.40.23 and Qwen2.5 1.5B. The endpoint is pinned to loopback. Use a new run identifier after a blocked investigation. The two agent roles use the same model and have no editing tools.

## Supervised repair

The first adapter is specific to the development machine layout. It expects an authenticated Tirion 0.5.0.983 workspace for `~/nightops-ai`, the local OAuth profile identified in [isolation.ts](../src/repair/isolation.ts), a working Bubblewrap user namespace and the user-local Git 2.56.1 tree. It requires trusted binaries and a clean checkout of the defective base. The verifier mounts the installed dependencies read-only and disables networking. The editor sends the pinned synthetic importer to its model provider. Keep authentication and all runtime state out of Git. Missing prerequisites block the repair.

The standalone timeout drill checks a fixed Linux x64 Node installation and shared libraries. It uses two disposable processes with no model calls. This host-specific check is separate from the portable offline suite.

## SonarQube Cloud

The workflow separates test execution from the trusted main scan. Cloud CI requires protected environment `nightops-sonar-main`, environment secret `SONAR_TOKEN` and repository variables `SONAR_PROJECT_KEY`, `SONAR_ORGANIZATION` and `SONAR_GATE_NAME`. The EU checker requires the current build identifier, task, analysis, revision, gate, conditions and public main ref to agree. Only after confirming CI analysis is the selected method should a maintainer set `NIGHTOPS_SONAR_ENABLED` to literal `true`. Do not run automatic and CI analysis together. A skipped job supplies no gate evidence.
