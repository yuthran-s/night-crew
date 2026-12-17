# Night Crew

**An evidence-gated security remediation crew that works while you sleep.**

Built for the [WeMakeDevs Night Shift hackathon](https://www.wemakedevs.org/hackathons/nightshift) with **Tirion** and **Omega**.

Night Crew takes a SonarQube Cloud finding queue, treats every finding as a *lead*, verifies it with deterministic executable probes, sends only confirmed issues to **Tirion** for a minimal fix, and refuses to merge until the SonarQube Cloud pull-request quality gate reports `OK` for the exact PR head commit. Verified false positives are retired in SonarQube with their evidence. Anything inconclusive goes to a human with a comment and an honest morning report.

The bundled `apps/harbor-api` service is a small Node.js/TypeScript harbor-notes API with deliberate, realistic security defects. The crew is repairing it during the hackathon; the initial commit shows the vulnerable baseline, and the run log and PRs show the evidence trail.

## The crew

| Role | Runtime | Responsibility |
| --- | --- | --- |
| **Scout** | Omega agent | Reads a SonarQube lead and its surrounding code, names the untrusted input and dangerous path, and proposes the concrete check to settle it. |
| **Analyst** | Omega agent | Independent verifier. Receives the Scout's scope and deterministic probe evidence and returns `true_positive`, `false_positive`, or `inconclusive` as JSON. Never edits code. |
| **Fixer** | Tirion (`tirion --prompt`) | For confirmed issues only, edits the isolated worktree, runs the checks, and returns a short summary. Every code change is made by Tirion. |
| **Gatekeeper** | Omega agent | Reads local checks and the SonarQube pull-request quality gate. Approves only if the exploit no longer reproduces, checks passed, the gate is `OK`, the analysis revision matches the PR head, and no unresolved PR issues remain. |
| **Scribe** | Omega agent | Writes the plain-English handover note in the morning report from recorded facts only. |

The deterministic outer loop is an Omega workflow: every superstep is checkpointed atomically to `.night-crew/checkpoints/<case>.json`. A killed process resumes from the last saved step; finished steps do not run again. External side effects are idempotent: branch names are derived from case IDs, PR lookup is by head branch, merges use the expected head SHA, and SonarQube transitions are one-way.

## How the verification works

SonarQube findings alone are treated as leads, never findings. Before a candidate can reach Tirion it must pass evidence gates modelled on an evidence-first security-review workflow:

1. **Positive proof** — a minimal deterministic probe demonstrates the effect (shell marker in command output, internal file contents, loopback-only response body, raw HTML in the rendered page, JavaScript execution side effect, cookie header missing flags, exported source key accepted by admin auth).
2. **Negative control** — the same code path with the trust element removed or with a benign input does **not** show the protected effect (and legitimate behavior remains healthy).
3. **Replay determinism** — the positive probe is replayed twice; inconsistent observations produce `inconclusive`, never a fix.
4. **Scoped evidence** — the probe runs in a fresh child process against the exact checkout root and records the exact commands, outputs, and timestamps in `runs/evidence/<case>/`.
5. **Independent release gate** — after Tirion's change, local typecheck/behavior/regression checks must pass, the original probe must no longer reproduce the effect, and SonarQube Cloud's PR quality gate must pass for the pushed head commit. Only then may Gatekeeper approve and the merge tool squash-merge.

A false positive is equally valuable evidence: if the probe reproduces nothing while the control path works, the Analyst can retire it, and the tool posts the evidence as a SonarQube comment before transitioning the issue to **False Positive**. Inconclusive evidence is never auto-accepted.

## Why the two tools work together

- **SonarQube Cloud** is the system of record: issue intake (`/api/issues/search`), hotspot intake (`/api/hotspots/search`), comments and false-positive transitions, automatic PR analysis, and the pull-request quality gate (`/api/qualitygates/project_status`).
- **Tirion** is the only component allowed to change production code. The `fix_with_tirion` workflow tool starts Tirion headlessly in a dedicated git worktree with `--mode build --access workspace --prompt-permission-mode fail-on-ask` and verifies the diff before committing or pushing.
- **Omega** owns the team, the long-running shift, the persisted checkpoints, and the resume path. The crew runs for hours on its own; the log is written continuously to `runs/night-shift.log` and `runs/night-shift.jsonl`.

The SonarQube Cloud free plan provides automatic pull-request analysis against `main` (branch analysis is limited to `main`; Vortex is a separate paid annual add-on and is not enabled on this free organization). The crew therefore uses the public SonarQube Cloud Web API and PR quality gate directly, and can additionally use Tirion's Vortex connection when a paying environment provides one. `tirion vortex status` is safe to run before a shift in such an environment.

## Quick start

Requirements: Node.js **22.18+**, npm, Git, a local [Ollama](https://ollama.com) server with `qwen3-coder:30b`, and a SonarQube Cloud organization with this public repo imported (automatic analysis on).

```bash
git clone https://github.com/yuthran-s/night-crew.git
cd night-crew
npm install

# Local model used by both Omega and Tirion
ollama pull qwen3-coder:30b

# Install Tirion (CLI only is enough)
curl -fsSL https://raw.githubusercontent.com/tirioncode/tirion/main/install.sh | sh
```

Configure Tirion for the same local model. The equivalent `~/.tirion/config/user-settings.toml` snippet is:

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

- `SONAR_TOKEN` — SonarQube Cloud personal access token (`https://sonarcloud.io/account/security`).
- `GITHUB_TOKEN` — token with `repo` contents and pull-requests write (a classic token with `repo` is fine for this public repo).
- Keep `SONAR_PROJECT_KEY=yuthran-s_night-crew`, `SONAR_ORGANIZATION=yuthran-s`, `GITHUB_REPOSITORY=yuthran-s/night-crew`.
- For the unattended run, `NIGHT_CREW_AUTO_MERGE=true`, `NIGHT_CREW_MAX_HOURS=7`, `NIGHT_CREW_PATROL_MINUTES=35`.

Never commit `.env`; it is ignored.

### Smoke checks

```bash
npm run typecheck
npm run test:behavior      # Harbor API normal behavior (passes)
npm run test:security      # regression tests that turn green as issues are fixed
npm run sonar:status       # list live SonarQube findings and case mapping
npm run smoke:omega        # one tiny Omega agent call on the configured model
```

### Run the night shift

```bash
npm run shift
```

The shift starts a patrol immediately, resolves a resumable in-flight case if one exists, processes at most one case per patrol (rate-limited so a bad merge cannot cascade), and keeps running until `NIGHT_CREW_MAX_HOURS` elapses. Logs and checkpoints land in `runs/` and `.night-crew/`.

### Pull-the-plug drill

The drill runs one case workflow, pauses at a checkpoint after a finished step, kills the child with `SIGKILL`, and resumes in a brand-new process from the saved checkpoint:

```bash
npm run drill
```

The log prints the last completed step and the first step run after resume; the "before" step must not appear twice. The demo video was recorded from this real drill.

### Morning report

```bash
npm run report
```

Writes `reports/morning-report.md`, `reports/morning-report.html`, and `reports/summary.json` from the ledger, evidence, and Omega events. The report separates **fixed**, **rejected false positives**, **failed/blocked**, and **needs you**; if something went wrong it says so.

## Repository layout

```text
apps/harbor-api/            Real TypeScript service with the target defects and tests
  data/                     Safe local fixtures (sample receipts, public asset, internal note)
  src/                      HTTP routes and services
  test/behavior.test.ts     Normal behavior tests
  test/security.test.ts     Regression tests that pass after each verified fix
packages/crew/src/
  catalog.ts                Sonar finding → deterministic probe mapping
  config.ts / env.ts        Configuration and .env loading
  sonar.ts                  SonarQube Cloud Web API client + PR gate polling
  github.ts                 PR, label, comment and guarded merge API
  probes.ts / probe-runner  Deterministic verification probes (fresh child process)
  tirion.ts                 Tirion headless runner, worktree isolation, diff/test validation
  workflow.ts               Omega multi-agent workflow with checkpointing
  ledger.ts / logger.ts     Durable case ledger and timestamped logs
  report.ts                 Morning report, Markdown + HTML
  shift.ts                  Long-running patrolled shift and resume logic
  cli.ts                    npm script entry points
runs/                       Real shift logs, evidence, and demo drill artifacts
reports/                    Generated morning reports
```

## Design decisions

- **No silent fixes.** A SonarQube rule is a lead. The crew only fixes what a deterministic probe reproduces, and retires false positives with evidence.
- **No direct edits by agents.** Scout, Analyst and Gatekeeper never have file-write tools. Tirion edits the code inside an isolated git worktree; the outer tool validates the changed-file allowlist before committing.
- **No merge on trust.** Gatekeeper is independent, but the merge tool also re-checks the deterministic conditions (`gate.passed`, `revisionMatchesHead`, zero unresolved PR issues, and `decision === "approve"`).
- **Crash-safe by construction.** Omega checkpoints every superstep before the next one starts. The checkpoint writer uses temp-file + rename. The active case pointer is a separate atomic file. Resume reads the saved checkpoint and only runs nodes with no recorded output.
- **Honest morning report.** The Scribe is constrained to facts recorded in `reports/summary.json`; if a model call fails, the report falls back to a deterministic handover instead of inventing prose.

## Verification observed during the hackathon

The actual six-hour run, pull-the-plug drill, SonarQube project link, morning report and 3-minute demo are linked from the [hackathon submission](https://www.wemakedevs.org/hackathons/nightshift). Final results and exact run timeline are published in `runs/` and `reports/`.

## License

Apache-2.0. See [LICENSE](LICENSE).
