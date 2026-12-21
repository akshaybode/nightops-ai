# How this project was built

This public repository starts from a reviewed snapshot of work created for Night Shift 2026 on 17–19 December. The original local history and terminal records are retained privately. The public initial commit records publication time. It does not reconstruct earlier commits.

| Contributor | Work |
|---|---|
| Participant | Project concept, requirements and approval decisions |
| Tirion | Primary builder using gpt-6.2-sol via ChatGPT sign-in. Wrote the TypeScript application, importer, tests, repair guard, failure drill, CI workflow, Cloud checker, package metadata and MIT license file |
| OpenAI Codex | Researched prerequisites, prepared build instructions, reviewed changes, verified tests and recovery, wrote documentation and prepared the public release |
| Omega Core | Orchestrated the Detective and Reviewer agents and supervised Tirion for a local repair |
| Ollama and Qwen2.5 1.5B | Provided local model inference for the two triage roles |

The [results](RESULTS.md) distinguish local observations from remote qualification. No model output approves, merges or deploys changes.

## Overnight update · 21 December 2026 IST

Tirion wrote the GitHub and SonarQube verification adapter, draft recovery and one-retry policy, shift budget, scheduler, Windows launcher, reports and their tests. Codex prepared scoped instructions, reviewed the implementation, ran the checks, launched and monitored the shift, and cross-checked the output. The [redacted log](../runs/n08-20dec-overnight-01/night-shift.jsonl) combines observed timestamps and counts from the shift and child records. Codex prepared this publication from the reviewed development files. Original private Git history, raw checkpoints, authentication material and local execution paths are excluded.

The overnight observation profile used local inference only. A deterministic renderer wrote the morning report from the saved shift. Earlier Tirion-assisted code changes and hosted checks were separate operations.

## Late arrivals and candidate verification · 21 December 2026

Tirion implemented the rolling workload, clock and budget checks, read-only handoff, Windows launcher extension, revision checks and offline tests. Codex scoped the tasks, reviewed the files, ran the checks and wrote the reproduction notes. The two investigators still use the local model through Omega. The independent repair step uses Tirion through Omega. The short interrupted exercise and the earlier uninterrupted shift are separate observations.
