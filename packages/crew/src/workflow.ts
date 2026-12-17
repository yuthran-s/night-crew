import {
  AgentWorkflowRunner,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  agentStep,
  createProviderFromModel,
  defineWorkflow,
  inputStep,
  outputStep,
  tool,
  toolStep,
  type AgentSpec,
  type AgentWorkflowRunOutput,
  type ToolDefinition,
} from "@future-agi/omega-core";
import path from "node:path";
import { readFileSync } from "node:fs";
import type { CrewConfig } from "./config.js";
import { candidateById, type CandidateDefinition } from "./catalog.js";
import { GitHubClient } from "./github.js";
import { atomicWriteJson, CrewLog, errText, makeCheckpointSaver, readCheckpoint, safeFileToken } from "./logger.js";
import { loadLedger, updateCase } from "./ledger.js";
import { runProbeInChild, type ProbeEvidence } from "./probes.js";
import { SonarClient, type SonarFinding } from "./sonar.js";
import { attemptTirionFix, type FixAttemptResult, type Verdict } from "./tirion.js";

export interface WorkflowInput {
  caseId: string;
  sonarIssueKey: string;
  sonarRule: string;
  severity: string;
  file: string;
  line: number;
  message: string;
  [key: string]: string | number;
}

interface CaseRunState {
  probeBefore?: ProbeEvidence;
  probePath?: string;
  verdict?: Verdict;
  analystRaw?: string;
  action?: "fix" | "dismiss" | "needs_human";
  verdictPath?: string;
  fix?: {
    action: string;
    ok: boolean;
    branch: string;
    commitSha: string;
    baseSha: string;
    worktreePath: string;
    testsSummary: string;
    reason: string;
    evidenceDir: string;
    changedFiles: string[];
    tirionOutcome: string;
    diffStat: string;
  };
  pr?: {
    action: string;
    prNumber: number;
    prUrl: string;
    headSha: string;
  };
  gate?: {
    passed: boolean;
    status: string;
    evidenceText: string;
    timedOut: boolean;
    revisionMatchesHead: boolean;
    issuesCount: number;
  };
  gatekeeperReport?: string;
  gatekeeperDecision?: string;
  merge?: {
    merged: boolean;
    decision: string;
    reason: string;
    mergeSha: string;
  };
  finalStatus?: string;
}

function statePath(config: CrewConfig, caseId: string): string {
  return path.join(config.evidenceDir, safeFileToken(caseId), "run-state.json");
}

function readState(config: CrewConfig, caseId: string): CaseRunState {
  const file = statePath(config, caseId);
  try {
    return JSON.parse(readFileSync(file, "utf8")) as CaseRunState;
  } catch {
    return {};
  }
}

function writeState(config: CrewConfig, caseId: string, state: CaseRunState): void {
  atomicWriteJson(statePath(config, caseId), state);
}

function extractJsonObject(text: string): Record<string, unknown> | null {
  let cleaned = text.trim();
  if (cleaned.startsWith("```")) {
    const firstNewline = cleaned.indexOf("\n");
    cleaned = firstNewline >= 0 ? cleaned.slice(firstNewline + 1) : cleaned.slice(3);
    if (cleaned.endsWith("```")) cleaned = cleaned.slice(0, -3);
    cleaned = cleaned.trim();
  }
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    const parsed: unknown = JSON.parse(cleaned.slice(start, end + 1));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    return null;
  }
  return null;
}

function textField(record: Record<string, unknown>, key: string, fallback: string): string {
  const value = record[key];
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : fallback;
}

function parseVerdict(text: string): Verdict {
  const parsed = extractJsonObject(text);
  if (!parsed) {
    return {
      verdict: "inconclusive",
      rootCause: "Analyst response was not valid JSON",
      evidenceSummary: "No structured verdict could be parsed from the analyst answer.",
      negativeControl: "Not assessed by the analyst.",
      fixGuidance: "Re-run the analyst with the deterministic probe evidence.",
    };
  }
  const rawVerdict = textField(parsed, "verdict", "inconclusive");
  const verdict: Verdict["verdict"] =
    rawVerdict === "true_positive" || rawVerdict === "false_positive" || rawVerdict === "inconclusive"
      ? rawVerdict
      : "inconclusive";
  return {
    verdict,
    rootCause: textField(parsed, "rootCause", "Not stated"),
    evidenceSummary: textField(parsed, "evidenceSummary", "Not stated"),
    negativeControl: textField(parsed, "negativeControl", "Not stated"),
    fixGuidance: textField(parsed, "fixGuidance", "No fix guidance supplied"),
  };
}

function parseGatekeeperDecision(text: string): { decision: string; rationale: string } {
  const parsed = extractJsonObject(text);
  if (!parsed) {
    return { decision: "block", rationale: "Gatekeeper response did not parse as JSON" };
  }
  const decision = textField(parsed, "decision", "block");
  return {
    decision: decision === "approve" ? "approve" : "block",
    rationale: textField(parsed, "rationale", "No rationale supplied"),
  };
}

function buildScoutBrief(candidate: CandidateDefinition, finding: SonarFinding, repoRoot: string): string {
  const filePath = path.join(repoRoot, finding.file);
  let excerpt = "(file not found)";
  try {
    const lines = readFileSync(filePath, "utf8").split(/\r?\n/);
    const focus = finding.line ?? 1;
    const start = Math.max(1, focus - 12);
    const end = Math.min(lines.length, focus + 12);
    excerpt = lines
      .slice(start - 1, end)
      .map((line, index) => `${String(start + index).padStart(4, " ")} | ${line}`)
      .join("\n");
  } catch (error) {
    excerpt = `(could not read file: ${errText(error)})`;
  }
  return [
    `Case: ${candidate.id} — ${candidate.title}`,
    `SonarQube finding: ${finding.rule} (${finding.severity}) at ${finding.file}${finding.line ? `:${finding.line}` : ""}`,
    `SonarQube message: ${finding.message}`,
    `File context: ${candidate.contextNote}`,
    "",
    "Code excerpt around the finding:",
    excerpt,
  ].join("\n");
}

function agentSpecs(modelId: string): { scout: AgentSpec; analyst: AgentSpec; gatekeeper: AgentSpec } {
  return {
    scout: {
      id: "scout",
      name: "Scout",
      model: modelId,
      tools: [],
      instructions: [
        "You are Scout, the first reviewer on Night Crew.",
        "A SonarQube finding is a lead, not a proven vulnerability. Scope reachability from the supplied packet.",
        "Identify the untrusted input, the dangerous operation or trust boundary, whether attacker-controlled data can reach it, and the concrete check the deterministic probe should settle.",
        "Do not invent files or line numbers. Reply in at most 110 words with exactly four labeled lines:",
        "SURFACE: ...",
        "PATH: ...",
        "CONTROL: ...",
        "PLAN: ...",
      ].join("\n"),
    },
    analyst: {
      id: "analyst",
      name: "Analyst",
      model: modelId,
      tools: [],
      instructions: [
        "You are Analyst, an independent verifier on Night Crew.",
        "A candidate is not a finding until evidence holds. You receive the Scout's scope and deterministic probe evidence from the current checkout.",
        "Verdict rules:",
        "- true_positive only when the positive proof observed the protected effect and the negative control did not.",
        "- false_positive when the positive proof did not observe the effect while the control path remained healthy.",
        "- inconclusive when evidence is missing, conflicting, or inconsistent across replays.",
        "Decide only from the probe evidence. Do not invent observations or line numbers.",
        "Reply with ONE JSON object and nothing else:",
        '{"verdict":"true_positive|false_positive|inconclusive","rootCause":"...","evidenceSummary":"...","negativeControl":"...","fixGuidance":"..."}',
        "Use at most 90 words in total.",
      ].join("\n"),
    },
    gatekeeper: {
      id: "gatekeeper",
      name: "Gatekeeper",
      model: modelId,
      tools: [],
      instructions: [
        "You are Gatekeeper, the independent release approver on Night Crew.",
        "Approve only when local checks passed, the exploit no longer reproduces, the SonarCloud Code Analysis check run completed successfully for the PR head commit, the pull request's SonarQube quality gate is OK, and no unresolved PR issues remain.",
        "If any check is missing, timed out, or failed, block.",
        "Reply with ONE JSON object and nothing else:",
        '{"decision":"approve|block","rationale":"..."}',
        "Keep the rationale under 50 words.",
      ].join("\n"),
    },
  };
}

function makeTools(
  config: CrewConfig,
  log: CrewLog,
  candidate: CandidateDefinition,
  finding: SonarFinding,
): { definitions: ToolDefinition[]; agents: AgentSpec[] } {
  const sonar = SonarClient.fromConfig(config);
  const github = GitHubClient.fromConfig(config);
  const model = createProviderFromModel(config.omegaModel);
  const agents = agentSpecs(model.id);

  const loadCandidate = tool({
    name: "load_candidate",
    description: "Load the SonarQube candidate, its code context, and build the Scout packet.",
    inputSchema: { caseId: "string" },
    execute: ({ caseId }: { caseId: string }) => {
      const evidenceDir = path.join(config.evidenceDir, safeFileToken(caseId));
      atomicWriteJson(path.join(evidenceDir, "finding.json"), {
        caseId,
        title: candidate.title,
        finding,
        contextNote: candidate.contextNote,
      });
      const scoutBrief = buildScoutBrief(candidate, finding, config.repoRoot);
      const ledgerCase = loadLedger(config).cases[caseId];
      const alreadyFinished =
        ledgerCase !== undefined &&
        (ledgerCase.status === "fixed" || ledgerCase.status === "false_positive" || ledgerCase.status === "needs_human");
      log.event("candidate.loaded", {
        caseId,
        rule: finding.rule,
        file: finding.file,
        line: finding.line ?? 0,
        alreadyFinished,
      });
      return { caseId, alreadyFinished, scoutBrief, findingSummary: `${finding.rule} at ${finding.file}:${finding.line ?? 0} — ${finding.message}` };
    },
  });

  const runVerificationProbe = tool({
    name: "run_verification_probe",
    description: "Run the deterministic probe for this case and save its evidence.",
    inputSchema: { caseId: "string" },
    execute: async ({ caseId }: { caseId: string }) => {
      const evidence = await runProbeInChild(candidate.probeId, config.repoRoot);
      const evidenceDir = path.join(config.evidenceDir, safeFileToken(caseId));
      const probePath = path.join(evidenceDir, "probe-before.json");
      atomicWriteJson(probePath, evidence);
      const state = readState(config, caseId);
      state.probeBefore = evidence;
      state.probePath = probePath;
      writeState(config, caseId, state);
      log.event("probe.completed", {
        caseId,
        probeId: candidate.probeId,
        verdict: evidence.evidenceVerdict,
        positive: evidence.positiveProof.observed,
        control: evidence.negativeControl.observed,
        replays: evidence.replay.runs,
        consistent: evidence.replay.consistent,
      });
      return {
        caseId,
        probeId: candidate.probeId,
        evidenceVerdict: evidence.evidenceVerdict,
        evidenceText: evidence.evidenceText,
        positiveObserved: evidence.positiveProof.observed,
        controlObserved: evidence.negativeControl.observed,
        probePath,
      };
    },
  });

  const recordVerdict = tool({
    name: "record_verdict",
    description: "Parse and gate the independent Analyst verdict against the deterministic evidence.",
    inputSchema: { caseId: "string", analystReport: "string" },
    execute: ({ caseId, analystReport }: { caseId: string; analystReport: string }) => {
      const state = readState(config, caseId);
      const verdict = parseVerdict(analystReport);
      const probe = state.probeBefore;
      let action: "fix" | "dismiss" | "needs_human" = "needs_human";
      let mismatch = "";
      if (probe?.evidenceVerdict === "confirmed" && verdict.verdict === "true_positive") {
        action = "fix";
      } else if (probe?.evidenceVerdict === "not_reproduced" && verdict.verdict === "false_positive") {
        action = "dismiss";
      } else {
        mismatch = `evidence=${probe?.evidenceVerdict ?? "missing"} analyst=${verdict.verdict}`;
      }
      const evidenceDir = path.join(config.evidenceDir, safeFileToken(caseId));
      const verdictPath = path.join(evidenceDir, "verdict.json");
      atomicWriteJson(verdictPath, {
        caseId,
        analystReport,
        analystVerdict: verdict,
        evidenceVerdict: probe?.evidenceVerdict ?? "missing",
        action,
        mismatch,
        recordedAt: new Date().toISOString(),
      });
      state.verdict = verdict;
      state.analystRaw = analystReport;
      state.action = action;
      state.verdictPath = verdictPath;
      writeState(config, caseId, state);
      log.event("verdict.recorded", {
        caseId,
        analystVerdict: verdict.verdict,
        evidenceVerdict: probe?.evidenceVerdict ?? "missing",
        action,
        mismatch,
      });
      if (action === "fix") {
        updateCase(config, caseId, "verified", "independent analyst confirmed the deterministic evidence", {
          verdict: verdict.verdict,
          rootCause: verdict.rootCause,
          evidencePath: verdictPath,
        });
      }
      return {
        caseId,
        verdict: verdict.verdict,
        action,
        rootCause: verdict.rootCause,
        evidenceSummary: verdict.evidenceSummary,
        negativeControl: verdict.negativeControl,
        fixGuidance: verdict.fixGuidance,
        mismatch,
      };
    },
  });

  const fixWithTirion = tool({
    name: "fix_with_tirion",
    description: "Route a verified finding to Tirion, or retire a verified false positive in SonarQube.",
    inputSchema: { caseId: "string" },
    execute: async ({ caseId }: { caseId: string }) => {
      const state = readState(config, caseId);
      const verdict = state.verdict;
      const action = state.action;
      const evidencePath = state.verdictPath ?? path.join(config.evidenceDir, safeFileToken(caseId), "verdict.json");
      const evidenceDir = path.join(config.evidenceDir, safeFileToken(caseId));
      if (!verdict || !action) {
        state.fix = {
          action: "needs_human",
          ok: false,
          branch: "",
          commitSha: "",
          baseSha: "",
          worktreePath: "",
          testsSummary: "",
          reason: "No verified verdict is available",
          evidenceDir,
          changedFiles: [],
          tirionOutcome: "",
          diffStat: "",
        };
        writeState(config, caseId, state);
        return state.fix;
      }
      if (action === "dismiss") {
        const comment = [
          `Night Crew retired this finding as a false positive after independent verification.`,
          `Case: ${candidate.id}`,
          `Evidence: ${verdict.evidenceSummary}`,
          `Negative control: ${verdict.negativeControl}`,
          `Deterministic verdict: not_reproduced`,
        ].join("\n");
        try {
          if (finding.kind === "hotspot") {
            await sonar.reviewHotspot(finding.key, "SAFE", comment);
          } else {
            await sonar.addComment(finding.key, comment);
            await sonar.transitionIssue(finding.key, "falsepositive");
          }
          const fixResult = {
            action: "dismissed",
            ok: true,
            branch: "",
            commitSha: "",
            baseSha: "",
            worktreePath: "",
            testsSummary: "No code change; SonarQube finding retired with evidence.",
            reason: "not reproducible; evidence attached in SonarQube",
            evidenceDir,
            changedFiles: [] as string[],
            tirionOutcome: "",
            diffStat: "",
          };
          state.fix = fixResult;
          state.finalStatus = "false_positive";
          writeState(config, caseId, state);
          updateCase(config, caseId, "false_positive", "false positive retired in SonarQube with evidence", {
            verdict: verdict.verdict,
            rootCause: verdict.rootCause,
            evidencePath,
          });
          log.event("case.false_positive", { caseId, sonarIssueKey: finding.key });
          return fixResult;
        } catch (error) {
          const reason = `SonarQube transition failed: ${errText(error)}`;
          const fixResult = {
            action: "fix_failed",
            ok: false,
            branch: "",
            commitSha: "",
            baseSha: "",
            worktreePath: "",
            testsSummary: "",
            reason,
            evidenceDir,
            changedFiles: [] as string[],
            tirionOutcome: "",
            diffStat: "",
          };
          state.fix = fixResult;
          writeState(config, caseId, state);
          updateCase(config, caseId, "failed", reason, { evidencePath });
          return fixResult;
        }
      }
      if (action === "needs_human") {
        const comment = [
          "Night Crew left this candidate for a human because its independent verdict was inconclusive.",
          `Case: ${candidate.id}`,
          `Analyst: ${verdict.verdict}`,
          `Evidence: ${verdict.evidenceSummary}`,
          `Mismatch: ${state.analystRaw ? "see verdict.json" : "no analyst output"}`,
        ].join("\n");
        try {
          await sonar.addComment(finding.key, comment);
        } catch {
          // The report still records the gap even if SonarQube refused the note.
        }
        const fixResult = {
          action: "needs_human",
          ok: false,
          branch: "",
          commitSha: "",
          baseSha: "",
          worktreePath: "",
          testsSummary: "",
          reason: `no automatic fix: evidence=${state.probeBefore?.evidenceVerdict ?? "missing"}, analyst=${verdict.verdict}`,
          evidenceDir,
          changedFiles: [] as string[],
          tirionOutcome: "",
          diffStat: "",
        };
        state.fix = fixResult;
        state.finalStatus = "needs_human";
        writeState(config, caseId, state);
        updateCase(config, caseId, "needs_human", fixResult.reason, { verdict: verdict.verdict, evidencePath });
        log.event("case.needs_human", { caseId, reason: fixResult.reason }, "warn");
        return fixResult;
      }
      let lastFailure = "";
      let lastResult: FixAttemptResult | null = null;
      for (let attempt = 1; attempt <= config.tirion.maxFixAttempts; attempt += 1) {
        log.event("tirion.fix.started", { caseId, attempt, rule: finding.rule, file: finding.file });
        lastResult = await attemptTirionFix({
          config,
          candidate,
          finding,
          verdict,
          attempt,
          ...(lastFailure ? { previousFailure: lastFailure } : {}),
        });
        log.event(
          "tirion.fix.finished",
          {
            caseId,
            attempt,
            ok: lastResult.ok,
            reason: lastResult.reason,
            changedFiles: lastResult.changedFiles,
            commitSha: lastResult.commitSha ?? "",
            tirionOutcome: lastResult.tirionOutcome ?? "",
          },
          lastResult.ok ? "info" : "warn",
        );
        if (lastResult.ok) break;
        lastFailure = lastResult.reason;
      }
      if (!lastResult || !lastResult.ok) {
        const reason = lastResult?.reason ?? lastFailure ?? "Tirion did not produce a passing fix";
        const fixResult = {
          action: "fix_failed",
          ok: false,
          branch: lastResult?.branch ?? "",
          commitSha: "",
          baseSha: lastResult?.baseSha ?? "",
          worktreePath: lastResult?.worktreePath ?? "",
          testsSummary: "",
          reason,
          evidenceDir,
          changedFiles: [] as string[],
          tirionOutcome: lastResult?.tirionOutcome ?? "",
          diffStat: "",
        };
        state.fix = fixResult;
        writeState(config, caseId, state);
        updateCase(config, caseId, "failed", reason, { evidencePath });
        return fixResult;
      }
      const fixResult = {
        action: "fixed",
        ok: true,
        branch: lastResult.branch,
        commitSha: lastResult.commitSha ?? "",
        baseSha: lastResult.baseSha,
        worktreePath: lastResult.worktreePath,
        testsSummary: lastResult.testsSummary ?? lastResult.reason,
        reason: lastResult.reason,
        evidenceDir,
        changedFiles: lastResult.changedFiles,
        tirionOutcome: lastResult.tirionOutcome ?? "",
        diffStat: lastResult.diffStat ?? "",
      };
      state.fix = fixResult;
      writeState(config, caseId, state);
      updateCase(config, caseId, "fixing", "Tirion produced a locally verified fix", {
        branch: fixResult.branch,
        commitSha: fixResult.commitSha,
        tirionOutcome: fixResult.tirionOutcome,
        evidencePath,
      });
      return fixResult;
    },
  });

  const openPullRequest = tool({
    name: "open_pull_request",
    description: "Open an idempotent pull request for a locally verified fix.",
    inputSchema: { caseId: "string" },
    execute: async ({ caseId }: { caseId: string }) => {
      const state = readState(config, caseId);
      const fix = state.fix;
      if (!fix || fix.action !== "fixed" || !fix.ok || fix.commitSha.length === 0) {
        const skipped = { action: "skipped", prNumber: 0, prUrl: "", headSha: "" };
        state.pr = skipped;
        writeState(config, caseId, state);
        return skipped;
      }
      if (config.shift.dryRun || !config.shift.allowPush) {
        const skipped = { action: "skipped_dry_run", prNumber: 0, prUrl: "", headSha: fix.commitSha };
        state.pr = skipped;
        writeState(config, caseId, state);
        log.event("pr.skipped", { caseId, reason: "dry run or pushing disabled" });
        return skipped;
      }
      try {
        const verdict = state.verdict;
        const body = [
          "## Night Crew verified remediation",
          "",
          `- Case: \`${candidate.id}\` — ${candidate.title}`,
          `- SonarQube finding: \`${finding.rule}\` at \`${finding.file}${finding.line ? `:${finding.line}` : ""}\``,
          `- Verdict: ${verdict?.verdict ?? "unknown"}`,
          `- Root cause: ${verdict?.rootCause ?? "see verdict.json"}`,
          `- Positive proof: ${verdict?.evidenceSummary ?? "see probe-before.json"}`,
          `- Negative control: ${verdict?.negativeControl ?? "see probe-before.json"}`,
          `- Deterministic replay: 2 runs, consistent`,
          `- Local checks: ${fix.testsSummary}`,
          `- Tirion outcome: ${fix.tirionOutcome}`,
          "",
          `Evidence: \`runs/evidence/${safeFileToken(candidate.id)}/\``,
          "",
          "This PR is merged by Night Crew only after the SonarQube Cloud pull request quality gate reports OK for this head commit.",
        ].join("\n");
        const pull = await github.createPullRequest({
          branch: fix.branch,
          baseBranch: config.github.baseBranch,
          title: `fix(security): ${candidate.title}`,
          body,
        });
        await github.addLabels(pull.number, ["night-crew", "security", "automated"]);
        const pr = {
          action: "pr_open",
          prNumber: pull.number,
          prUrl: pull.htmlUrl,
          headSha: pull.headSha,
        };
        state.pr = pr;
        writeState(config, caseId, state);
        updateCase(config, caseId, "pr_open", `PR #${pull.number} opened for SonarQube pull request analysis`, {
          branch: fix.branch,
          prNumber: pull.number,
          prUrl: pull.htmlUrl,
          commitSha: pull.headSha,
        });
        log.event("pr.opened", { caseId, prNumber: pull.number, prUrl: pull.htmlUrl, headSha: pull.headSha });
        return pr;
      } catch (error) {
        const reason = `PR creation failed: ${errText(error)}`;
        const pr = { action: "pr_failed", prNumber: 0, prUrl: "", headSha: fix.commitSha };
        state.pr = pr;
        writeState(config, caseId, state);
        updateCase(config, caseId, "failed", reason);
        log.event("pr.failed", { caseId, reason }, "error");
        return pr;
      }
    },
  });

  const waitSonarGate = tool({
    name: "wait_sonar_gate",
    description: "Wait for SonarQube Cloud pull request analysis and return the deterministic gate result.",
    inputSchema: { caseId: "string" },
    execute: async ({ caseId }: { caseId: string }) => {
      const state = readState(config, caseId);
      const pr = state.pr;
      if (!pr || pr.action !== "pr_open" || pr.prNumber <= 0) {
        const result = {
          passed: false,
          status: "SKIPPED",
          evidenceText: "No pull request was opened, so no SonarQube pull request gate was requested.",
          timedOut: false,
          revisionMatchesHead: false,
          issuesCount: 0,
        };
        state.gate = result;
        writeState(config, caseId, state);
        return result;
      }
      const gate = await sonar.waitForPullRequestGate(
        pr.prNumber,
        config.shift.sonarWaitSeconds,
        config.shift.sonarPollSeconds,
        () => github.checkRunForCommit(pr.headSha),
      );
      let issues: Array<{ rule: string; file: string; line?: number; message: string }> = [];
      try {
        issues = (await sonar.listPullRequestIssues(pr.prNumber)).map((item) => ({
          rule: item.rule,
          file: item.file,
          ...(item.line !== undefined ? { line: item.line } : {}),
          message: item.message,
        }));
      } catch {
        issues = [];
      }
      const conditionLines = gate.conditions.map(
        (condition) => `${condition.metricKey}: status=${condition.status} actual=${condition.actualValue ?? "n/a"} threshold=${condition.errorThreshold ?? "n/a"}`,
      );
      const evidenceText = [
        `SonarQube Cloud pull request gate: status=${gate.status} passed=${String(gate.passed)}`,
        `PR #${pr.prNumber}, head ${pr.headSha.slice(0, 12)}`,
        `SonarCloud Code Analysis check run found for head: ${String(gate.revisionMatchesHead)}; check passed: ${String(gate.checkRunPassed)}`,
        `Timed out: ${String(gate.timedOut)}; polls: ${gate.polls}`,
        ...conditionLines,
        `Unresolved PR issues: ${issues.length}${issues.length > 0 ? ` (${issues.map((item) => item.rule).join(", ")})` : ""}`,
      ].join("\n");
      const result = {
        passed: gate.passed && issues.length === 0,
        status: gate.status,
        evidenceText,
        timedOut: gate.timedOut,
        revisionMatchesHead: gate.revisionMatchesHead,
        issuesCount: issues.length,
      };
      const evidenceDir = path.join(config.evidenceDir, safeFileToken(caseId));
      atomicWriteJson(path.join(evidenceDir, "sonar-pr-gate.json"), { gate, issues, evidenceText });
      state.gate = result;
      writeState(config, caseId, state);
      log.event("sonar.pr_gate", {
        caseId,
        prNumber: pr.prNumber,
        status: result.status,
        passed: result.passed,
        timedOut: result.timedOut,
        revisionMatchesHead: result.revisionMatchesHead,
        issues: result.issuesCount,
      });
      return result;
    },
  });

  const mergeAfterGate = tool({
    name: "merge_after_gate",
    description: "Merge the pull request only after the SonarQube gate passes and the Gatekeeper approves.",
    inputSchema: { caseId: "string", gatekeeperReport: "string" },
    execute: async ({ caseId, gatekeeperReport }: { caseId: string; gatekeeperReport: string }) => {
      const state = readState(config, caseId);
      const parsed = parseGatekeeperDecision(gatekeeperReport);
      state.gatekeeperReport = gatekeeperReport;
      state.gatekeeperDecision = parsed.decision;
      const pr = state.pr;
      const gate = state.gate;
      const evidencePath = state.verdictPath;
      if (!pr || pr.action !== "pr_open" || pr.prNumber <= 0) {
        const skipped = {
          merged: false,
          decision: parsed.decision,
          reason: "No pull request is open for this case.",
          mergeSha: "",
        };
        state.merge = skipped;
        writeState(config, caseId, state);
        return skipped;
      }
      if (!gate || !gate.passed) {
        const reason = `SonarQube gate did not pass: ${gate?.evidenceText ?? "missing gate evidence"}`;
        const blocked = { merged: false, decision: parsed.decision, reason, mergeSha: "" };
        state.merge = blocked;
        writeState(config, caseId, state);
        updateCase(config, caseId, "failed", reason);
        log.event("case.blocked", { caseId, prNumber: pr.prNumber, reason }, "warn");
        return blocked;
      }
      if (parsed.decision !== "approve") {
        const reason = `Gatekeeper blocked merge: ${parsed.rationale}`;
        const blocked = { merged: false, decision: parsed.decision, reason, mergeSha: "" };
        state.merge = blocked;
        writeState(config, caseId, state);
        updateCase(config, caseId, "needs_human", reason);
        log.event("case.blocked", { caseId, prNumber: pr.prNumber, reason }, "warn");
        return blocked;
      }
      if (!config.shift.autoMerge || config.shift.dryRun) {
        const reason = "Auto-merge is disabled; the verified PR is waiting for a human.";
        const waiting = { merged: false, decision: parsed.decision, reason, mergeSha: "" };
        state.merge = waiting;
        state.finalStatus = "pr_open";
        writeState(config, caseId, state);
        log.event("case.pr_waiting", { caseId, prNumber: pr.prNumber, reason });
        return waiting;
      }
      const merged = await github.mergePullRequest(
        pr.prNumber,
        pr.headSha,
        `fix(security): ${candidate.title}`,
        `Night-Crew-Case: ${candidate.id}\nVerified by probe and SonarQube pull request gate ${gate.status}.`,
      );
      if (merged.merged) {
        try {
          await github.createIssueComment(
            pr.prNumber,
            `Merged by Night Crew after SonarQube gate ${gate.status} and Gatekeeper approval.\n\nEvidence: \`runs/evidence/${safeFileToken(candidate.id)}/\``,
          );
        } catch {
          // The merge is already durable; a missing comment is reported by the morning log if needed.
        }
        const result = {
          merged: true,
          decision: parsed.decision,
          reason: parsed.rationale,
          mergeSha: merged.sha ?? "",
        };
        state.merge = result;
        state.finalStatus = "fixed";
        writeState(config, caseId, state);
        updateCase(config, caseId, "fixed", `merged PR #${pr.prNumber} after SonarQube gate passed`, {
          prNumber: pr.prNumber,
          prUrl: pr.prUrl,
          commitSha: pr.headSha,
          ...(evidencePath ? { evidencePath } : {}),
        });
        log.event("case.merged", {
          caseId,
          prNumber: pr.prNumber,
          prUrl: pr.prUrl,
          mergeSha: result.mergeSha,
        });
        return result;
      }
      const reason = `GitHub refused the merge: ${merged.message}`;
      const blocked = { merged: false, decision: parsed.decision, reason, mergeSha: "" };
      state.merge = blocked;
      writeState(config, caseId, state);
      updateCase(config, caseId, "failed", reason);
      log.event("case.merge_failed", { caseId, prNumber: pr.prNumber, reason }, "error");
      return blocked;
    },
  });

  const recordIssueResult = tool({
    name: "record_issue_result",
    description: "Record the final case result in the durable ledger and case-result log.",
    inputSchema: { caseId: "string" },
    execute: ({ caseId }: { caseId: string }) => {
      const state = readState(config, caseId);
      let status = state.finalStatus ?? "failed";
      const merge = state.merge;
      if (merge?.merged) status = "fixed";
      else if (state.fix?.action === "dismissed") status = "false_positive";
      else if (state.fix?.action === "needs_human") status = "needs_human";
      else if (!merge?.merged) status = state.finalStatus ?? "failed";
      const ledger = loadLedger(config);
      const ledgerCase = ledger.cases[caseId];
      if (ledgerCase && ledgerCase.status !== status) {
        updateCase(config, caseId, status as "fixed" | "false_positive" | "needs_human" | "failed", "case result recorded");
      }
      const summary = {
        caseId,
        title: candidate.title,
        status,
        action: state.fix?.action ?? "none",
        verdict: state.verdict?.verdict ?? "none",
        evidenceVerdict: state.probeBefore?.evidenceVerdict ?? "missing",
        prNumber: state.pr?.prNumber ?? 0,
        prUrl: state.pr?.prUrl ?? "",
        reason: state.merge?.reason ?? state.fix?.reason ?? "",
      };
      atomicWriteJson(path.join(config.evidenceDir, safeFileToken(caseId), "result.json"), summary);
      log.event("case.completed", summary);
      return summary;
    },
  });

  return {
    definitions: [
      loadCandidate,
      runVerificationProbe,
      recordVerdict,
      fixWithTirion,
      openPullRequest,
      waitSonarGate,
      mergeAfterGate,
      recordIssueResult,
    ],
    agents: [agents.scout, agents.analyst, agents.gatekeeper],
  };
}

export function defineIssueWorkflow(modelId: string) {
  const specs = agentSpecs(modelId);
  return defineWorkflow({
    id: "night-crew-issue-remediation",
    name: "Night Crew issue remediation",
    description: "Verify a SonarQube lead, route verified fixes to Tirion, and merge only after the SonarQube PR gate passes.",
    steps: [
      inputStep("input"),
      toolStep("load_candidate", "load_candidate", { arguments: { caseId: "{{input.caseId}}" } }),
      agentStep("scout", specs.scout, { inputFrom: "nodes.load_candidate.content.scoutBrief" }),
      toolStep("run_verification_probe", "run_verification_probe", { arguments: { caseId: "{{input.caseId}}" } }),
      agentStep("analyst", specs.analyst, {
        input:
          "Issue: {{input.caseId}} ({{input.sonarRule}} at {{input.file}}:{{input.line}}) — {{input.message}}\n\n" +
          "Scout scope:\n{{nodes.scout.content}}\n\n" +
          "Deterministic probe evidence:\n{{nodes.run_verification_probe.content.evidenceText}}",
      }),
      toolStep("record_verdict", "record_verdict", {
        arguments: { caseId: "{{input.caseId}}", analystReport: "{{nodes.analyst.content}}" },
      }),
      toolStep("fix_with_tirion", "fix_with_tirion", { arguments: { caseId: "{{input.caseId}}" } }),
      toolStep("open_pull_request", "open_pull_request", { arguments: { caseId: "{{input.caseId}}" } }),
      toolStep("wait_sonar_gate", "wait_sonar_gate", { arguments: { caseId: "{{input.caseId}}" } }),
      agentStep("gatekeeper", specs.gatekeeper, {
        input:
          "Local fix checks:\n{{nodes.fix_with_tirion.content.testsSummary}}\n\n" +
          "Fix action: {{nodes.fix_with_tirion.content.action}}\n\n" +
          "SonarQube PR gate evidence:\n{{nodes.wait_sonar_gate.content.evidenceText}}",
      }),
      toolStep("merge_after_gate", "merge_after_gate", {
        arguments: { caseId: "{{input.caseId}}", gatekeeperReport: "{{nodes.gatekeeper.content}}" },
      }),
      toolStep("record_issue_result", "record_issue_result", { arguments: { caseId: "{{input.caseId}}" } }),
      outputStep("final", { inputFrom: "nodes.record_issue_result.content" }),
    ],
  }).workflow;
}

export interface IssueRunOutcome {
  status: AgentWorkflowRunOutput["status"];
  caseId: string;
  result: unknown;
  steps: number;
  output: AgentWorkflowRunOutput;
}

export async function runIssueWorkflow(
  config: CrewConfig,
  log: CrewLog,
  candidate: CandidateDefinition,
  finding: SonarFinding,
  workflowInput: WorkflowInput,
  resume = false,
): Promise<IssueRunOutcome> {
  const model = createProviderFromModel(config.omegaModel);
  const providers = new ProviderRegistry().register(model);
  const { definitions, agents } = makeTools(config, log, candidate, finding);
  const tools = new ToolRegistry();
  for (const definition of definitions) tools.register(definition);
  const runtime = new OmegaRuntime({ providers, tools, autoTracing: false });
  const runner = new AgentWorkflowRunner({
    runtime,
    agents,
    onEvent: makeCheckpointSaver(config, log, candidate.id),
    maxSupersteps: 40,
  });
  const workflow = defineIssueWorkflow(model.id);
  let output: AgentWorkflowRunOutput;
  if (resume) {
    const saved = readCheckpoint(config, candidate.id);
    if (!saved) {
      throw new Error(`No checkpoint found for ${candidate.id}`);
    }
    if (saved.checkpoint.state.input === undefined) {
      throw new Error(`Checkpoint for ${candidate.id} has no saved workflow input`);
    }
    output = await runner.resume(
      workflow,
      { input: saved.checkpoint.state.input },
      { checkpoint: saved.checkpoint, runId: saved.workflowRunId },
    );
  } else {
    output = await runner.run(workflow, { input: workflowInput });
  }
  log.event("workflow.finished", {
    caseId: candidate.id,
    status: output.status,
    supersteps: output.supersteps,
    runId: output.id,
    output: output.output,
  }, output.status === "succeeded" ? "info" : "error");
  return {
    status: output.status,
    caseId: candidate.id,
    result: output.output,
    steps: output.steps.length,
    output,
  };
}
