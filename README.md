# Night Crew

**An evidence-gated security remediation crew that works while you sleep.**

Built for the [WeMakeDevs Night Shift hackathon](https://www.wemakedevs.org/hackathons/nightshift) with **Tirion** and **Omega**.

Night Crew consumes a SonarQube Cloud finding queue, treats every finding as a *lead* until deterministic probes verify it, routes confirmed issues to **Tirion** for a minimal fix, and refuses to merge until the SonarQube pull-request gate and the `SonarCloud Code Analysis` check run both pass for the exact head commit. Verified false positives are retired in SonarQube with evidence. Inconclusive evidence goes to a human with a note instead of an automatic change.

The bundled `apps/harbor-api` service is a small Node.js/TypeScript harbor-notes API with deliberate, realistic security defects and a couple of safe patterns that look suspicious. The initial commits hold the vulnerable baseline; the run log, evidence directory, PRs and SonarQube timeline show the repair work.

## The crew

| Role | Runtime | Responsibility |
| --- | --- | --- |
| **Scout** | Omega agent | Reads the SonarQube lead and surrounding code, names the untrusted input and dangerous path, and proposes the concrete check that settles it. |
| **Analyst** | Omega agent | Independent verifier. Receives Scout's scope and deterministic probe evidence and returns `true_positive`, `false_positive`, or `inconclusive` as JSON. Never edits code. |
| **Fixer** | Tirion (`tirion --prompt`) | For confirmed issues only, edits an isolated git worktree and returns a patch summary. Every production code change is made through Tirion; the Night Crew wrapper validates the diff and runs typecheck/behavior/regression checks. |
| **Gatekeeper** | Omega agent | Reads local checks and SonarQube PR evidence. Approves only if the exploit no longer reproduces, checks passed, the SonarCloud check run for the PR head succeeded, the quality gate is `OK`, and no unresolved PR issues remain. |
| **Scribe** | Omega agent | Writes the plain-English handover note in the morning report from recorded facts only. |

The deterministic outer loop is an Omega workflow. Every superstep is checkpointed atomically to `.night-crew/checkpoints/<case>.json` before the next step starts. A killed process resumes from the last saved step; completed steps do not run again. External effects are idempotent: branches derive from case IDs, PR lookup is by head branch, merges pin the expected head SHA, and SonarQube transitions are one-way.

## What one case looks like

```mermaid
flowchart LR
  A[load_candidate] --> B[Scout agent]
  B --> C[run_verification_probe]
  C --> D[Analyst agent]
  D --> E[record_verdict gate]
  E -->|confirmed| F[fix_with_tirion]
  E -->|false positive| X[comment + transition in SonarQube]
  E -->|inconclusive| H[needs human]
  F --> G[open_pull_request]
  G --> P[wait_sonar_gate]
  P --> K[Gatekeeper agent]
  K --> M[merge_after_gate]
  X --> R[record_issue_result]
  H --> R
  M --> R
```

- **No blind fixes.** A candidate needs a positive proof, a negative control that does not show the protected effect, and two consistent replays before the workflow allows a fix. The `record_verdict` tool double-checks that the Analyst's verdict matches the deterministic evidence; a mismatch is routed to `needs_human`.
- **No direct writes.** Scout, Analyst and Gatekeeper have `tools: []`. The only code-changing operation is the child-process call to Tirion inside `fix_with_tirion`; the wrapper rejects edits outside the case's allowlist before committing.
- **No trust-based merge.** Gatekeeper is independent, but `merge_after_gate` also re-checks the deterministic booleans: gate passed, SonarCloud check run passed on the head SHA, zero unresolved PR issues, and `decision === "approve"`. A missing check blocks the merge.
- **False positives are evidence too.** The allowlisted public-asset read is flagged as path traversal by static analysis, but the probe cannot escape the allowlist. The Analyst retires it and the tool posts the evidence as a SonarQube comment before transitioning it to **False Positive**.

## Verification probes

The probes run in a fresh child process against the exact checkout root, drive the real HTTP surface, and write JSON evidence to `runs/evidence/<case>/probe-before.json`:

| Case | SonarQube rule | Probe |
| --- | --- | --- |
| `HARBOR-CMD-01` | `tssecurity:S2076` | Shell marker through `/api/diagnostics?host=127.0.0.1; printf NIGHT_CREW_PWNED` vs legitimate loopback ping |
| `HARBOR-PATH-01` | `tssecurity:S2083` | Encoded `../private/internal-notes.txt` request vs `sample-receipt.txt` |
| `HARBOR-SSRF-01` | `tssecurity:S5144` | `/api/webhooks/preview` against a loopback-only internal endpoint vs a public path |
| `HARBOR-XSS-01` | `tssecurity:S5131` | `<img onerror=...>` reflected into a `text/html` response vs benign name |
| `HARBOR-REDIRECT-01` | `tssecurity:S5146` | `/dashboard?next=https://evil.example/phish` vs `/dashboard?next=/health` |
| `HARBOR-EVAL-01` | `typescript:S1523` | `globalThis` assignment through `/api/reports/calculate` vs ordinary arithmetic |
| `HARBOR-COOKIE-01` | `typescript:S2092`, `typescript:S3330` | `Set-Cookie` flags from `/api/session` (one fix resolves both findings) |
| `HARBOR-SAFE-01` | `tssecurity:S2083` | Allowlisted public-asset route: traversal rejected, `welcome.txt` readable (false positive) |

The probe output includes a deterministic `evidenceVerdict` (`confirmed`, `not_reproduced`, or `inconclusive`) derived from the three gates. The `after` probe runs inside the worktree after Tirion's edit and must no longer observe the exploit.

## SonarQube Cloud + Tirion + Omega

- **SonarQube Cloud CI-based analysis** runs in `.github/workflows/sonar.yml` on pushes to `main` and pull requests targeting `main`. It analyses `apps/harbor-api/src` and `packages/crew/src`, uploads `coverage/lcov.info` from `npm run test:coverage`, and enables the full `tssecurity`/`jssecurity` taint rules. The free plan supports pull-request analysis into `main`; branch analysis and Vortex are paid features and are not required for this run.
- **SonarQube is the system of record:** `sonar.ts` lists open issues and hotspots, reads PR issues and gate status, posts false-positive evidence comments, and transitions issues. Automatic analysis is disabled; CI-based analysis is used because it receives the full taint-rule set.
- **Tirion is the only editor:** `tirion.ts` prepares a dedicated git worktree, calls `tirion --prompt --mode build --access workspace --prompt-permission-mode fail-on-ask --format result-json` with the verified evidence and Sonar-recognized fix instructions, validates changed files, runs typecheck/behavior/regression checks plus the after-probe, commits, and pushes.
- **Omega is the team runtime:** `workflow.ts` builds the Scout → Analyst → Gatekeeper workflow with plain agent specs and deterministic tools; `shift.ts` schedules patrols and owns crash recovery; `logger.ts` saves each `workflow.checkpointed` event atomically and optionally pauses for the SIGKILL drill.
- **GitHub is the release gate:** PR creation, labels, check-run lookup and guarded squash merge run through `github.ts`. The merge is pinned to the PR head SHA and allowed only after `SonarCloud Code Analysis` completes on that commit with the PR gate `OK` and zero unresolved PR issues.

The app intentionally uses module-scope Express route registration because SonarQube's Express entrypoint model does not discover handlers registered inside a factory function. `createApp()` remains as a thin test accessor over the module-scope app.

## Quick start

Requirements: Node.js **22.18+**, npm, Git, a local [Ollama](https://ollama.com) server with `qwen3-coder:30b`, and a SonarQube Cloud project with this public repo imported.

```bash
git clone https://github.com/yuthran-s/night-crew.git
cd night-crew
npm ci
ollama pull qwen3-coder:30b

# Tirion CLI (desktop app not required)
curl -fsSL https://raw.githubusercontent.com/tirioncode/tirion/main/install.sh | sh -s -- --no-app
```

Configure Tirion for the local model in `~/.tirion/config/user-settings.toml`:

```toml
schema_version = 1

[provider_profiles.ollama]
authentication = { primary = { source = "none" } }

[model_profiles.night-crew-local]
provider_profile = "ollama"
base_model = "qwen3-coder:30b"

[roles]
build = "night-crew-local"
```

Copy `.env.example` to `.env` and fill in:

- `SONAR_TOKEN` — SonarQube Cloud personal access token (`https://sonarcloud.io/account/security`), also stored as the `SONAR_TOKEN` GitHub Actions secret for this repo.
- `GITHUB_TOKEN` — token with contents and pull-requests write (a classic token with `repo` is enough for this public repo).
- Keep `SONAR_PROJECT_KEY=yuthran-s_night-crew`, `SONAR_ORGANIZATION=yuthran-s`, `GITHUB_REPOSITORY=yuthran-s/night-crew`.
- `.env` is ignored; never commit it.

### Smoke checks

```bash
npm run typecheck
npm run test:behavior      # 10 normal-behavior tests (always green)
npm run test:security      # regression tests; red on unfixed findings, green after fixes
npm run test:coverage      # route coverage exercise used for SonarQube's lcov report
npm run sonar:status       # gate, latest revision, open findings mapped to cases
npm run smoke-omega        # one tiny Omega agent call on the configured model
npm run verify -- HARBOR-CMD-01
```

### Pull-the-plug drill

```bash
npm run drill
```

The drill selects a live pending SonarQube case, starts a child process, and lets it finish Scout, analysis and verification. The checkpoint writer saves `after_superstep` with completed nodes `[input, load_candidate, scout, run_verification_probe, analyst]` and next node `record_verdict`, writes `runs/drill-ready.json`, then blocks. The parent sends **SIGKILL**, confirms the signal and the checkpoint on disk, and starts a brand-new process (`drill-resume.ts`) that calls Omega's `runner.resume(...)`. The resumed run must not execute `analyst` or any other completed node again. `runs/drill-summary.json` records `killSignal`, `completedNodeIds`, `stepsAfterResume` and `repeatedStep`.

### The unattended night shift

```bash
NIGHT_CREW_MAX_HOURS=7 NIGHT_CREW_PATROL_MINUTES=50 npm run shift
```

The shift resumes any in-flight checkpoint first, then runs a patrol loop: one eligible case per interval, heartbeats every ten minutes, a final main-branch gate check, and an automatic morning report. A case's PR workflow runs the repo's GitHub Actions Sonar scan with the `SONAR_TOKEN` secret; the agent waits for both the Sonar gate and the `SonarCloud Code Analysis` check run before merging. If a workflow step fails or a merge is blocked, the case is recorded as failed/blocked in the ledger and the shift continues. Process exits are handled; logs are written continuously to `runs/night-shift.log` (human) and `runs/night-shift.jsonl` (machine), with Omega events in `runs/omega-events.jsonl`.

### Morning report

```bash
npm run report
```

Writes `reports/morning-report.md`, `reports/morning-report.html`, and `reports/summary.json` from the ledger, evidence, and fresh SonarQube gate status. The HTML report is a self-contained dark dashboard with stat cards, fixed/rejected/needs-you tables, and the pull-the-plug proof. The Scribe agent writes the short handover note from facts only; if its model call fails, a deterministic fallback note is used and reported.

## Repository layout

```text
apps/harbor-api/                  Real TypeScript Express service (the repaired target)
  data/                           Safe local fixtures (sample receipt, public welcome, internal note)
  src/app.ts                      Module-scope routes; the vulnerable-to-fixed surface
  src/security/adminKey.ts        Reads HARBOR_ADMIN_PASSWORD at request time
  src/services/formula.ts         Report formula parser
  src/config.ts                   Data paths and port
  test/behavior.test.ts           Normal behavior tests
  test/security.test.ts           Regression tests that flip from red to green as findings are fixed
packages/crew/src/
  catalog.ts                      Sonar finding -> case, probe, line hint, secure fix guidance
  config.ts / env.ts              Configuration and .env loading
  sonar.ts                        SonarQube Cloud API client, PR gate + check-run polling
  github.ts                       PR, label, comment, check-run lookup, guarded merge
  probes.ts / probe-runner.ts     Deterministic HTTP probes in a fresh child process
  tirion.ts                       Worktree isolation, Tirion headless run, diff allowlist, checks, push
  workflow.ts                     Omega Scout/Analyst/Gatekeeper workflow and tools
  ledger.ts / logger.ts           Durable case ledger, atomic checkpoints, event logs
  report.ts                       Morning report (Markdown + HTML) and Scribe call
  shift.ts                        Patrolled shift scheduler and resume
  drill.ts / drill-child.ts / drill-resume.ts   Real SIGKILL resume drill
  cli.ts                          npm script entry points
scripts/coverage-exercise.ts      Route coverage exercise for changed-line coverage
.github/workflows/sonar.yml       SonarQube Cloud CI scan on main and PRs into main
sonar-project.properties          Sonar project, source/test scopes, lcov path
runs/                             Real shift log, Omega events, evidence, drill summary
reports/                          Generated morning report artifacts
```

## Design decisions

- **Evidence before action.** Scout and Analyst are separate fresh agents; Analyst sees the Scout's scope and the deterministic probe output, not the other way around. A verdict without confirming evidence is not allowed to trigger a fix.
- **Safe APIs over regex denylists.** `catalog.ts` carries the known-good remediation pattern for each case (argv-based commands, startup receipt map, URL protocol/host allowlist, plain-text greeting, redirect allowlist, arithmetic parser, env password, secure cookie flags). SonarQube's taint engine catches the original pattern and must accept the fixed pattern on the next PR scan.
- **PR gate on the exact commit.** The repository relies on SonarQube Cloud's pull-request analysis into `main`; the poller waits for both `api/qualitygates/project_status?pullRequest=N` and GitHub's `SonarCloud Code Analysis` check run for the pushed head SHA. Merge uses `sha` in the GitHub API so a moved branch cannot merge unreviewed code.
- **Crash safety without a second database.** Checkpoints are temp-file-and-rename JSON. Active-case pointer is a separate atomic file. Restart reads the active pointer, verifies the checkpoint exists, and calls Omega `resume`; a completed step's ID is never executed again. External operations are idempotent by case branch/PR lookup/head SHA.
- **No hidden unsupported features.** The repo explicitly documents that Vortex and branch analysis require paid SonarCloud features; it uses the free plan's PR-into-main analysis and Sonar's Web API for the full loop. The feedback form records what worked and what was missing.

## Verification recorded during the hackathon

The actual run artifacts live in `runs/` and `reports/`:

- `runs/night-shift.log` / `runs/night-shift.jsonl` — shift timeline and every case event.
- `runs/omega-events.jsonl` — superstep checkpoints and workflow events.
- `runs/drill-summary.json` and `runs/drill-console.log` — SIGKILL time, saved checkpoint, resume steps, `repeatedStep: false`.
- `runs/evidence/<case>/` — probe-before, verdict, Tirion prompt/result, diff, checks, probe-after, Sonar PR gate.
- `reports/morning-report.html` / `.md` — the handover dashboard.

Final run results and the demo video link are in the hackathon submission. See [LICENSE](LICENSE) (Apache-2.0).
