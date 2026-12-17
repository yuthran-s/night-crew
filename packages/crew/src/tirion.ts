import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { CrewConfig } from "./config.js";
import type { CandidateDefinition } from "./catalog.js";
import { atomicWriteJson, errText, safeFileToken } from "./logger.js";
import { runProbeInChild, type ProbeEvidence } from "./probes.js";
import type { SonarFinding } from "./sonar.js";

export interface CommandResult {
  ok: boolean;
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

export interface Verdict {
  verdict: "true_positive" | "false_positive" | "inconclusive";
  rootCause: string;
  evidenceSummary: string;
  negativeControl: string;
  fixGuidance: string;
}

export interface FixAttemptResult {
  ok: boolean;
  reason: string;
  worktreePath: string;
  branch: string;
  baseSha: string;
  changedFiles: string[];
  commitSha?: string;
  diffStat?: string;
  testsSummary?: string;
  tirionOutcome?: string;
  evidenceDir: string;
  probeAfter?: ProbeEvidence;
}

interface CommandOptions {
  cwd: string;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
}

async function runCommand(command: string, args: string[], options: CommandOptions): Promise<CommandResult> {
  const { promise, resolve } = Promise.withResolvers<CommandResult>();
  const child = spawn(command, args, {
    cwd: options.cwd,
    env: options.env ?? process.env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  let timedOut = false;
  const append = (current: string, chunk: Buffer): string => {
    const next = current + chunk.toString("utf8");
    return next.length > 8 * 1024 * 1024 ? next.slice(-8 * 1024 * 1024) : next;
  };
  child.stdout.on("data", (chunk: Buffer) => {
    stdout = append(stdout, chunk);
  });
  child.stderr.on("data", (chunk: Buffer) => {
    stderr = append(stderr, chunk);
  });
  const timeoutMs = options.timeoutMs ?? 0;
  const timer =
    timeoutMs > 0
      ? setTimeout(() => {
          timedOut = true;
          child.kill("SIGKILL");
        }, timeoutMs)
      : undefined;
  child.on("error", (error) => {
    clearTimeout(timer);
    resolve({ ok: false, exitCode: -1, stdout, stderr: `${stderr}\n${errText(error)}`.trim(), timedOut });
  });
  child.on("close", (code) => {
    clearTimeout(timer);
    resolve({ ok: !timedOut && code === 0, exitCode: code ?? -1, stdout, stderr, timedOut });
  });
  return promise;
}

async function git(cwd: string, args: string[]): Promise<CommandResult> {
  return runCommand("git", args, { cwd, timeoutMs: 120_000 });
}

function requireGit(result: CommandResult, operation: string): string {
  if (!result.ok) {
    throw new Error(`git ${operation} failed (exit ${result.exitCode}): ${(result.stderr || result.stdout).trim().slice(0, 600)}`);
  }
  return result.stdout.trim();
}

export function branchNameFor(caseId: string): string {
  return `night-crew/${safeFileToken(caseId)}`;
}

export async function prepareWorktree(config: CrewConfig, candidate: CandidateDefinition): Promise<{ worktreePath: string; branch: string; baseSha: string }> {
  const slug = safeFileToken(candidate.id);
  const branch = branchNameFor(candidate.id);
  const worktreePath = path.join(config.worktreeDir, slug);
  requireGit(await git(config.repoRoot, ["fetch", "origin", config.github.baseBranch]), `fetch origin ${config.github.baseBranch}`);
  if (existsSync(worktreePath)) {
    await git(config.repoRoot, ["worktree", "remove", "--force", worktreePath]);
    if (existsSync(worktreePath)) rmSync(worktreePath, { recursive: true, force: true });
  }
  await git(config.repoRoot, ["worktree", "prune"]);
  const branches = await git(config.repoRoot, ["branch", "--list", branch]);
  if (branches.stdout.trim().length > 0) {
    await git(config.repoRoot, ["branch", "-D", branch]);
  }
  requireGit(
    await git(config.repoRoot, ["worktree", "add", "-b", branch, worktreePath, `origin/${config.github.baseBranch}`]),
    `create worktree for ${branch}`,
  );
  const rootNodeModules = path.join(config.repoRoot, "node_modules");
  const worktreeNodeModules = path.join(worktreePath, "node_modules");
  if (existsSync(rootNodeModules) && !existsSync(worktreeNodeModules)) {
    symlinkSync(rootNodeModules, worktreeNodeModules, "dir");
  }
  const baseSha = requireGit(await git(worktreePath, ["rev-parse", "HEAD"]), "rev-parse worktree HEAD");
  return { worktreePath, branch, baseSha };
}

async function listChangedFiles(worktreePath: string, baseSha: string): Promise<string[]> {
  const tracked = requireGit(await git(worktreePath, ["diff", "--name-only", baseSha]), "list modified files");
  const untracked = requireGit(await git(worktreePath, ["ls-files", "--others", "--exclude-standard"]), "list untracked files");
  return [...new Set([...tracked.split("\n"), ...untracked.split("\n")].map((line) => line.trim()).filter(Boolean))].sort(
    (left, right) => left.localeCompare(right),
  );
}

function validateChangedFiles(files: string[], candidate: CandidateDefinition): string | null {
  if (files.length === 0) return "Tirion made no file changes";
  const allowed = new Set(candidate.fixScope);
  const disallowed = files.filter((file) => !allowed.has(file) && !file.startsWith("apps/harbor-api/test/"));
  if (disallowed.length > 0) {
    return `Tirion changed files outside the approved scope: ${disallowed.join(", ")}`;
  }
  return null;
}

function buildFixPrompt(
  candidate: CandidateDefinition,
  finding: SonarFinding,
  verdict: Verdict,
  attempt: number,
  previousFailure?: string,
): string {
  const allowed = [...candidate.fixScope, "apps/harbor-api/test/security.test.ts"].join(", ");
  const failedSection = previousFailure
    ? `\nPrevious attempt failed validation: ${previousFailure}\nRefine the change so the checks below pass this time.\n`
    : "";
  return `You are Tirion, the Fixer on the Night Crew. Work only inside this isolated git worktree.
Fix exactly one verified security issue.

Case: ${candidate.id} — ${candidate.title}
SonarQube finding: ${finding.rule} at ${finding.file}${finding.line ? `:${finding.line}` : ""}
SonarQube message: ${finding.message}
Verified root cause: ${verdict.rootCause}
Positive proof: ${verdict.evidenceSummary}
Negative control: ${verdict.negativeControl}
Fix guidance: ${verdict.fixGuidance}
Recommended secure implementation: ${candidate.fixInstructions}
Context: ${candidate.contextNote}

Allowed files to edit: ${allowed}. Prefer changing only the production source file; never weaken or delete a test.
Success criteria:
- The concrete exploit no longer reproduces.
- Legitimate behavior still works.
- TypeScript compiles and the behavior tests pass.
- The SonarQube finding is actually removed: avoid sanitizers the taint engine may not recognize, and follow the recommended secure implementation above.
Do not run shell commands or tests: the Night Crew wrapper runs npm run typecheck, npm run test:behavior and the targeted security regression test immediately after you finish, and feeds any failure back to you.
Do not commit, push, install packages, edit dependencies, or touch files outside the allowed list.${failedSection}
End with a short plain-text summary of what you changed.`;
}

interface TirionResultFile {
  final_text?: string;
  outcome?: { status?: string };
  error?: string | null;
}

function readTirionOutcome(resultPath: string): { outcome: string; finalText: string } {
  try {
    const parsed = JSON.parse(readFileSync(resultPath, "utf8")) as TirionResultFile;
    return {
      outcome: parsed.outcome?.status ?? "unknown",
      finalText: parsed.final_text ?? "",
    };
  } catch {
    return { outcome: "unparsed", finalText: "" };
  }
}

async function runTirion(
  config: CrewConfig,
  worktreePath: string,
  prompt: string,
  evidenceDir: string,
  attempt: number,
): Promise<{ command: CommandResult; outcome: string; finalText: string; resultPath: string }> {
  const resultPath = path.join(evidenceDir, `tirion-attempt-${attempt}.json`);
  const stderrPath = path.join(evidenceDir, `tirion-attempt-${attempt}.stderr.log`);
  const promptPath = path.join(evidenceDir, `tirion-attempt-${attempt}.prompt.md`);
  writeFileSync(promptPath, `${prompt}\n`, "utf8");
  const env: NodeJS.ProcessEnv = { ...process.env };
  const args = [
    "-C",
    worktreePath,
    "--mode",
    "build",
    "--access",
    "workspace",
    "--prompt-permission-mode",
    "fail-on-ask",
    "--format",
    "result-json",
    "--timeout",
    String(Math.max(60, config.tirion.timeoutSeconds)),
    "--prompt",
    prompt,
  ];
  const command = await runCommand(config.tirion.bin, args, {
    cwd: worktreePath,
    env,
    timeoutMs: (config.tirion.timeoutSeconds + 30) * 1000,
  });
  writeFileSync(resultPath, command.stdout, "utf8");
  writeFileSync(stderrPath, command.stderr, "utf8");
  const parsed = command.stdout.trim().length > 0 ? readTirionOutcome(resultPath) : { outcome: "no-output", finalText: "" };
  return { command, outcome: parsed.outcome, finalText: parsed.finalText, resultPath };
}

interface CheckResult {
  passed: boolean;
  summary: string;
  output: string;
}

async function runChecks(
  config: CrewConfig,
  worktreePath: string,
  candidate: CandidateDefinition,
): Promise<CheckResult> {
  const commands: Array<{ label: string; args: string[] }> = [
    { label: "typecheck", args: ["run", "typecheck"] },
    { label: "behavior tests", args: ["run", "test:behavior"] },
  ];
  if (candidate.securityTestName) {
    commands.push({
      label: "security regression",
      args: ["--import", "tsx", "--test", "--test-name-pattern", candidate.securityTestName, "apps/harbor-api/test/security.test.ts"],
    });
  }
  const outputs: string[] = [];
  for (const item of commands) {
    const useNpm = item.args[0] === "run";
    const command = useNpm ? "npm" : process.execPath;
    const result = await runCommand(command, item.args, {
      cwd: worktreePath,
      timeoutMs: 180_000,
    });
    outputs.push(`## ${item.label}\nexit=${result.exitCode}\n${result.stdout}\n${result.stderr}`.trim());
    if (!result.ok) {
      return { passed: false, summary: `${item.label} failed`, output: outputs.join("\n\n") };
    }
  }
  const probe = await runProbeInChild(candidate.probeId, worktreePath);
  outputs.push(`## probe after fix\nverdict=${probe.evidenceVerdict}\n${probe.evidenceText}`);
  if (probe.positiveProof.observed) {
    return { passed: false, summary: "exploit still reproduces after fix", output: outputs.join("\n\n") };
  }
  return { passed: true, summary: `typecheck, behavior and regression checks passed; probe=${probe.evidenceVerdict}`, output: outputs.join("\n\n") };
}

export async function attemptTirionFix(input: {
  config: CrewConfig;
  candidate: CandidateDefinition;
  finding: SonarFinding;
  verdict: Verdict;
  attempt: number;
  previousFailure?: string;
}): Promise<FixAttemptResult> {
  const { config, candidate, finding, verdict, attempt } = input;
  const evidenceDir = path.join(config.evidenceDir, safeFileToken(candidate.id));
  mkdirSync(evidenceDir, { recursive: true });
  let prepared: { worktreePath: string; branch: string; baseSha: string };
  try {
    prepared = await prepareWorktree(config, candidate);
  } catch (error) {
    return {
      ok: false,
      reason: `could not prepare worktree: ${errText(error)}`,
      worktreePath: "",
      branch: branchNameFor(candidate.id),
      baseSha: "",
      changedFiles: [],
      evidenceDir,
    };
  }
  const { worktreePath, branch, baseSha } = prepared;
  const prompt = buildFixPrompt(candidate, finding, verdict, attempt, input.previousFailure);
  const tirion = await runTirion(config, worktreePath, prompt, evidenceDir, attempt);
  const changedFiles = await listChangedFiles(worktreePath, baseSha);
  if (changedFiles.length > 0) {
    const diff = await git(worktreePath, ["diff", "--no-color", baseSha]);
    const untrackedDiffs: string[] = [];
    for (const file of changedFiles) {
      if (diff.stdout.includes(`diff --git a/${file} `)) continue;
      const fileDiff = await git(worktreePath, ["diff", "--no-index", "--", "/dev/null", file]);
      if (fileDiff.stdout.trim().length > 0) untrackedDiffs.push(fileDiff.stdout);
    }
    writeFileSync(path.join(evidenceDir, `attempt-${attempt}.diff.patch`), `${diff.stdout}\n${untrackedDiffs.join("\n")}`.trimStart(), "utf8");
  }
  const scopeError = validateChangedFiles(changedFiles, candidate);
  if (scopeError) {
    return {
      ok: false,
      reason: scopeError,
      worktreePath,
      branch,
      baseSha,
      changedFiles,
      ...(tirion.outcome ? { tirionOutcome: tirion.outcome } : {}),
      evidenceDir,
    };
  }
  const checks = await runChecks(config, worktreePath, candidate);
  writeFileSync(path.join(evidenceDir, `attempt-${attempt}.checks.log`), checks.output, "utf8");
  if (!checks.passed) {
    const failureExcerpt = checks.output.slice(-1400);
    return {
      ok: false,
      reason: `${checks.summary}\n${failureExcerpt}`,
      worktreePath,
      branch,
      baseSha,
      changedFiles,
      tirionOutcome: tirion.outcome,
      evidenceDir,
    };
  }
  const stat = await git(worktreePath, ["diff", "--stat", baseSha]);
  const message = `fix(security): ${candidate.title}\n\nNight-Crew-Case: ${candidate.id}\nNight-Crew-Verification: positive proof, negative control, replay\nSonar-Rule: ${finding.rule}`;
  const currentHeadBeforeCommit = requireGit(await git(worktreePath, ["rev-parse", "HEAD"]), "rev-parse HEAD");
  const statusBeforeCommit = requireGit(await git(worktreePath, ["status", "--porcelain"]), "git status");
  let commitSha: string;
  if (currentHeadBeforeCommit === baseSha || statusBeforeCommit.trim().length > 0) {
    const add = await git(worktreePath, ["add", "--", ...changedFiles]);
    if (!add.ok) {
      return {
        ok: false,
        reason: `git add failed: ${add.stderr.trim().slice(0, 300)}`,
        worktreePath,
        branch,
        baseSha,
        changedFiles,
        tirionOutcome: tirion.outcome,
        evidenceDir,
      };
    }
    const commit = await git(worktreePath, [
      "commit",
      "-m",
      message.split("\n")[0] ?? candidate.title,
      "-m",
      message.split("\n").slice(2).join("\n"),
    ]);
    if (!commit.ok) {
      return {
        ok: false,
        reason: `git commit failed: ${commit.stderr.trim().slice(0, 300)}`,
        worktreePath,
        branch,
        baseSha,
        changedFiles,
        tirionOutcome: tirion.outcome,
        evidenceDir,
      };
    }
    commitSha = requireGit(await git(worktreePath, ["rev-parse", "HEAD"]), "rev-parse commit");
  } else {
    commitSha = currentHeadBeforeCommit;
  }
  if (config.shift.allowPush && !config.shift.dryRun) {
    const push = await git(worktreePath, ["push", "-u", "origin", branch]);
    if (!push.ok) {
      const retryPush = await git(worktreePath, ["push", "--force-with-lease", "origin", branch]);
      if (!retryPush.ok) {
        return {
          ok: false,
          reason: `git push failed: ${push.stderr.trim().slice(-400)}`,
          worktreePath,
          branch,
          baseSha,
          changedFiles,
          commitSha,
          tirionOutcome: tirion.outcome,
          evidenceDir,
        };
      }
    }
  }
  const probeAfter = await runProbeInChild(candidate.probeId, worktreePath);
  atomicWriteJson(path.join(evidenceDir, `attempt-${attempt}.summary.json`), {
    caseId: candidate.id,
    branch,
    baseSha,
    commitSha,
    changedFiles,
    checks: checks.summary,
    tirionOutcome: tirion.outcome,
    probeAfter: probeAfter.evidenceVerdict,
  });
  return {
    ok: true,
    reason: checks.summary,
    worktreePath,
    branch,
    baseSha,
    changedFiles,
    commitSha,
    ...(stat.stdout.trim() ? { diffStat: stat.stdout.trim() } : {}),
    testsSummary: checks.summary,
    tirionOutcome: tirion.outcome,
    evidenceDir,
    probeAfter,
  };
}
