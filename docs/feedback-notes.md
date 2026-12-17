# Night Crew — feedback for Sonar and Future AGI

## What worked well

- **Omega's checkpoint/resume did exactly what the docs promised.** The pull-the-plug drill saved `after_superstep` with `[input, load_candidate, scout, run_verification_probe, analyst]` complete and `record_verdict` next. After SIGKILL, a brand-new process resumed at `record_verdict`; Scout, the probe and Analyst did not run again. The `AgentWorkflowRunner` + custom atomic checkpoint saver pattern from cookbook 39 was clear and reliable.
- **Tirion `--prompt --format result-json` is a workable coding worker.** With local `qwen3-coder:30b`, Tirion read files, applied patches, ran typechecks/tests when available, and returned a parseable JSON result plus a session log. Isolating it in a git worktree and validating the diff before commit made the integration trustworthy.
- **SonarQube Cloud PR analysis + the `SonarCloud Code Analysis` check run make a strong merge gate.** The free plan supports pull requests into `main`; polling the PR quality gate together with the head commit's SonarCloud check run gives precise "do not merge until SonarQube passes" behavior. Issue comments and the `falsepositive` transition also give a readable audit trail when a lead is rejected with evidence.
- **Deterministic probes made the agents more trustworthy.** Positive proof, a negative control, and two replays kept the LLM agents scoped to reasoning over evidence instead of guessing from a static warning.

## What broke or added friction

- **Vortex is not available on the free SonarCloud organization.** `tirion vortex setup --cloud eu --organization ... --project ...` refused the organization; the docs note Vortex needs a separate paid annual Team subscription. The crew therefore uses the SonarQube Cloud Web API directly for issue intake, comments, false-positive transitions, PR issues and the PR quality gate.
- **Sonar's Express entrypoint model ignores routes registered inside a factory function.** The same vulnerable handlers were invisible to `tssecurity` taint rules while wrapped in `createApp()`. Moving route registration to module scope (keeping `createApp()` as a thin accessor) made Sonar detect the intended S2076/S2083/S5144/S5131/S5146 findings.
- **Automatic analysis did not give us the full taint findings or coverage.** Switching to CI-based analysis with `.github/workflows/sonar.yml` brought in the `tssecurity`/`jssecurity` taint sensor and lcov support. The free-plan distinction between PR-into-main analysis and paid branch analysis is easy to miss.
- **The taint engine does not treat regex denylists as sanitizers.** A first attempt changed `execSync` to a regex-validated `spawnSync` and cleared the exploit, but SonarQube raised `tssecurity:S6350` and `typescript:S4036` on the PR. Removing the OS process entirely (native DNS lookup) was the fix SonarQube accepted. Documenting accepted remediations for common cases would help agent builders.
- **Tirion self-checks and coding-model behavior needed a supervising wrapper.** The local model occasionally wrote a tool call as XML text, committed despite "do not commit", or marked its run incomplete when its sandboxed test command failed even though the patch was correct. Treating the wrapper's own typecheck/behavior/segmented-security checks as authoritative, detecting changes relative to the base SHA, and feeding failures back made the worker reliable. A durable tool journal for `tirion --prompt` is not set up by default, so Omega prints `OMEGA_WORKFLOW_TOOL_JOURNAL_ABSENT` on resume.
- **The workflow needs a precise fix pattern for each Sonar rule.** Vague analyst guidance produced patches that fixed behavior but left the Sonar finding (and thus the PR gate) red. Carrying a Sonar-recognized secure implementation pattern per case, plus a coverage exercise that drives rejection branches, made the loop deterministic.

## What is missing

- A free/low-cost Vortex or equivalent "check my agent's change with SonarQube" endpoint for small teams; the current docs require a separate paid subscription.
- A clear "PR analysis into main is free, branch analysis is paid" walkthrough in the main get-started flow, plus a note that automatic analysis is insufficient for taint-heavy TypeScript projects.
- Better generated guidance for migrating away from regex sanitizers to safe APIs, and a native way for coding agents to wait on SonarCloud's check run for a specific head commit.
- An Omega cookbook recipe that supervises `tirion --prompt` as a durable worker with a file-backed tool journal and the exact `TIRION_*`/worktree setup (the pieces exist across recipes 52 and 39, but not in one place).
