import { existsSync, readFileSync, rmSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import type { CrewConfig } from "./config.js";
import { candidateById, matchCandidate, type CandidateDefinition } from "./catalog.js";
import { CrewLog, atomicWriteJson, errText } from "./logger.js";
import {
  appendShiftProcessed,
  ensureCase,
  isTerminalStatus,
  loadLedger,
  recordShiftEnd,
  recordShiftStart,
  saveLedger,
  updateCase,
  type CaseStatus,
} from "./ledger.js";
import { generateMorningReport } from "./report.js";
import { SonarClient, type SonarFinding } from "./sonar.js";
import { runIssueWorkflow, type IssueRunOutcome, type WorkflowInput } from "./workflow.js";

export interface ActiveCase {
  caseId: string;
  candidateId: string;
  shiftId: string;
  startedAt: string;
  finding: SonarFinding;
  input: WorkflowInput;
}

export interface ShiftOptions {
  maxHours?: number;
  patrolMinutes?: number;
  maxIssues?: number;
  skipReport?: boolean;
}

interface GateSnapshot {
  status: string;
  revision: string;
  conditions: number;
}

function severityRank(severity: string): number {
  if (severity === "BLOCKER") return 5;
  if (severity === "CRITICAL") return 4;
  if (severity === "MAJOR") return 3;
  if (severity === "MINOR") return 2;
  return 1;
}

export function readActiveCase(config: CrewConfig): ActiveCase | null {
  if (!existsSync(config.activePath)) return null;
  try {
    return JSON.parse(readFileSync(config.activePath, "utf8")) as ActiveCase;
  } catch {
    return null;
  }
}

function writeActive(config: CrewConfig, active: ActiveCase): void {
  atomicWriteJson(config.activePath, active);
}

export function clearActive(config: CrewConfig): void {
  if (existsSync(config.activePath)) rmSync(config.activePath, { force: true });
}

function activeIsIncomplete(config: CrewConfig): boolean {
  return readActiveCase(config) !== null;
}

export async function mainGateSnapshot(config: CrewConfig): Promise<GateSnapshot> {
  const sonar = SonarClient.fromConfig(config);
  const gate = await sonar.projectStatus({ branch: config.github.baseBranch });
  const analysis = await sonar.latestAnalysis({ branch: config.github.baseBranch });
  return {
    status: gate?.status ?? "NONE",
    revision: analysis?.revision ?? "",
    conditions: gate?.conditions.length ?? 0,
  };
}

export async function prepareNextCase(config: CrewConfig, log: CrewLog, shiftId: string): Promise<ActiveCase | null> {
  const sonar = SonarClient.fromConfig(config);
  const findings = await sonar.listAllOpenFindings();
  const ledger = loadLedger(config);
  const mapped = findings
    .map((finding) => ({ finding, candidate: matchCandidate(finding) }))
    .filter((item): item is { finding: SonarFinding; candidate: CandidateDefinition } => item.candidate !== undefined)
    .sort((left, right) => {
      const severity = severityRank(right.finding.severity) - severityRank(left.finding.severity);
      if (severity !== 0) return severity;
      return left.candidate.id.localeCompare(right.candidate.id);
    });
  const unmapped = findings.length - mapped.length;
  if (unmapped > 0) {
    log.event("sonar.unmapped_findings", { count: unmapped }, "warn");
  }
  for (const item of mapped) {
    const existing = ledger.cases[item.candidate.id];
    if (existing) {
      if (isTerminalStatus(existing.status)) continue;
      if (existing.sonarIssueKey && existing.sonarIssueKey !== item.finding.key) {
        log.event(
          "candidate.ambiguous",
          {
            caseId: item.candidate.id,
            existingIssue: existing.sonarIssueKey,
            newIssue: item.finding.key,
            rule: item.finding.rule,
          },
          "warn",
        );
        continue;
      }
      if (existing.status === "pr_open" || existing.status === "failed" || existing.status === "verified" || existing.status === "fixing") {
        continue;
      }
    }
    ensureCase(config, ledger, {
      caseId: item.candidate.id,
      title: item.candidate.title,
      sonarIssueKey: item.finding.key,
      sonarRule: item.finding.rule,
      file: item.finding.file,
    });
    saveLedger(config, ledger);
    const input: WorkflowInput = {
      caseId: item.candidate.id,
      sonarIssueKey: item.finding.key,
      sonarRule: item.finding.rule,
      severity: item.finding.severity,
      file: item.finding.file,
      line: item.finding.line ?? 0,
      message: item.finding.message,
    };
    const active: ActiveCase = {
      caseId: item.candidate.id,
      candidateId: item.candidate.id,
      shiftId,
      startedAt: new Date().toISOString(),
      finding: item.finding,
      input,
    };
    writeActive(config, active);
    log.event("candidate.selected", {
      caseId: item.candidate.id,
      sonarIssueKey: item.finding.key,
      rule: item.finding.rule,
      severity: item.finding.severity,
      file: item.finding.file,
      line: item.finding.line ?? 0,
    });
    return active;
  }
  log.event("patrol.no_eligible_case", { openFindings: findings.length, mapped: mapped.length });
  return null;
}

export async function executePreparedCase(config: CrewConfig, log: CrewLog, active: ActiveCase): Promise<IssueRunOutcome | null> {
  const candidate = candidateById(active.candidateId);
  if (!candidate) throw new Error(`Unknown candidate ${active.candidateId}`);
  log.event("case.started", { caseId: active.caseId, shiftId: active.shiftId, rule: active.finding.rule });
  try {
    const outcome = await runIssueWorkflow(config, log, candidate, active.finding, active.input, false);
    if (outcome.status === "succeeded") {
      clearActive(config);
      appendShiftProcessed(config, active.shiftId, active.caseId);
      log.event("case.workflow_succeeded", { caseId: active.caseId, result: outcome.result });
      return outcome;
    }
    log.event("case.workflow_incomplete", { caseId: active.caseId, status: outcome.status }, "warn");
    return outcome;
  } catch (error) {
    log.event("case.workflow_error", { caseId: active.caseId, reason: errText(error) }, "error");
    return null;
  }
}

export async function resumeActiveCase(config: CrewConfig, log: CrewLog, shiftId: string): Promise<IssueRunOutcome | null> {
  const active = readActiveCase(config);
  if (!active) return null;
  const candidate = candidateById(active.candidateId);
  if (!candidate) {
    log.event("resume.unknown_candidate", { caseId: active.caseId }, "error");
    clearActive(config);
    return null;
  }
  const outcome = await runIssueWorkflow(config, log, candidate, active.finding, active.input, true);
  if (outcome.status === "succeeded") {
    clearActive(config);
    appendShiftProcessed(config, shiftId, active.caseId);
    log.event("case.resumed_and_finished", { caseId: active.caseId, shiftId, result: outcome.result });
  } else {
    log.event("case.resume_incomplete", { caseId: active.caseId, status: outcome.status }, "warn");
  }
  return outcome;
}

function markFailedAfterRetries(config: CrewConfig, log: CrewLog, caseId: string): void {
  updateCase(config, caseId, "failed", "workflow did not succeed after one automatic resume attempt");
  clearActive(config);
  log.event("case.abandoned", { caseId }, "error");
}

async function postWebhook(config: CrewConfig, log: CrewLog, text: string): Promise<void> {
  if (!config.shift.webhookUrl) return;
  try {
    const response = await fetch(config.shift.webhookUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text }),
      signal: AbortSignal.timeout(10_000),
    });
    log.event("report.webhook", { status: response.status, ok: response.ok });
  } catch (error) {
    log.event("report.webhook_failed", { reason: errText(error) }, "warn");
  }
}

export async function runShift(config: CrewConfig, log: CrewLog, options: ShiftOptions = {}): Promise<void> {
  const startedAt = new Date().toISOString();
  const shiftId = `shift-${startedAt.replaceAll(":", "-").replaceAll(".", "-")}`;
  log.shiftId = shiftId;
  const maxHours = Math.max(0.02, options.maxHours ?? config.shift.maxHours);
  const patrolMinutes = Math.max(0.05, options.patrolMinutes ?? config.shift.patrolMinutes);
  const maxIssues = Math.max(1, options.maxIssues ?? config.shift.maxIssues);
  const startedMs = Date.now();
  const endMs = startedMs + maxHours * 3_600_000;
  const patrolMs = patrolMinutes * 60_000;
  recordShiftStart(config, {
    shiftId,
    startedAt,
    plannedHours: maxHours,
    status: "running",
    processed: [],
  });
  log.event("shift.started", {
    shiftId,
    startedAt,
    plannedHours: maxHours,
    patrolMinutes,
    maxIssues,
    autoMerge: config.shift.autoMerge,
    dryRun: config.shift.dryRun,
    model: config.omegaModel,
    sonarProject: config.sonar.projectKey,
  });
  console.log(`[Night Crew] shift ${shiftId} started: ${maxHours}h, patrol ${patrolMinutes}m, max ${maxIssues} cases`);

  let stopRequested = false;
  const stopHandler = (): void => {
    stopRequested = true;
  };
  process.once("SIGINT", stopHandler);
  process.once("SIGTERM", stopHandler);

  let lastPatrolAt = 0;
  let processedCount = 0;
  let resumeFailures = 0;

  try {
    if (activeIsIncomplete(config)) {
      const active = readActiveCase(config);
      log.event("shift.resuming_active", { caseId: active?.caseId ?? "unknown", shiftId });
      console.log(`[Night Crew] found an incomplete case: ${active?.caseId ?? "unknown"}; resuming from checkpoint`);
      const resumed = await resumeActiveCase(config, log, shiftId);
      if (resumed?.status === "succeeded") {
        processedCount += 1;
        console.log(`[Night Crew] resumed case finished: ${resumed.caseId}`);
      } else {
        resumeFailures += 1;
      }
    }

    while (!stopRequested && Date.now() < endMs) {
      const now = Date.now();
      const active = readActiveCase(config);
      if (active) {
        if (resumeFailures >= 1) {
          markFailedAfterRetries(config, log, active.caseId);
          resumeFailures = 0;
          lastPatrolAt = 0;
          continue;
        }
        log.event("shift.resume_pending_case", { caseId: active.caseId });
        const resumed = await resumeActiveCase(config, log, shiftId);
        if (resumed?.status === "succeeded") {
          console.log(`[Night Crew] recovered in-flight case: ${resumed.caseId}`);
        } else {
          resumeFailures += 1;
          await sleep(2_000);
        }
        continue;
      }

      const shouldPatrol = lastPatrolAt === 0 || now - lastPatrolAt >= patrolMs;
      if (shouldPatrol && processedCount < maxIssues) {
        lastPatrolAt = now;
        const remaining = endMs - now;
        if (remaining < 10 * 60_000) {
          log.event("shift.patrol_skipped", { reason: "less than 10 minutes remain" });
          continue;
        }
        log.event("patrol.started", { shiftId, processedCount, maxIssues });
        try {
          const activeCase = await prepareNextCase(config, log, shiftId);
          if (!activeCase) {
            const gate = await mainGateSnapshot(config);
            log.event("patrol.idle", { ...gate, processedCount });
            console.log(`[Night Crew] patrol: no eligible SonarQube finding; main gate ${gate.status}`);
          } else {
            console.log(`[Night Crew] patrol: selected ${activeCase.caseId} (${activeCase.finding.rule})`);
            const outcome = await executePreparedCase(config, log, activeCase);
            if (outcome?.status === "succeeded") {
              processedCount += 1;
              const result = outcome.result as { status?: string; title?: string } | null;
              console.log(`[Night Crew] ${activeCase.caseId}: ${result?.status ?? "recorded"}`);
            } else {
              resumeFailures = 0;
            }
          }
        } catch (error) {
          log.event("patrol.error", { reason: errText(error) }, "error");
          console.error(`[Night Crew] patrol error: ${errText(error)}`);
          await sleep(5_000);
        }
        continue;
      }

      if (processedCount >= maxIssues) {
        log.event("shift.cap_reached", { processedCount, maxIssues });
      }

      const nextPatrolAt = processedCount >= maxIssues ? endMs : lastPatrolAt === 0 ? now : lastPatrolAt + patrolMs;
      const heartbeatAt = now + 10 * 60_000;
      const wakeAt = Math.min(endMs, heartbeatAt, nextPatrolAt);
      const waitMs = Math.max(1_000, wakeAt - Date.now());
      if (wakeAt === heartbeatAt && wakeAt < endMs) {
        log.event("shift.heartbeat", {
          elapsedMinutes: Math.round((Date.now() - startedMs) / 60_000),
          processedCount,
          nextPatrolAt: new Date(nextPatrolAt).toISOString(),
        });
      } else if (wakeAt === nextPatrolAt && wakeAt < endMs) {
        log.event("shift.waiting", {
          nextPatrolAt: new Date(nextPatrolAt).toISOString(),
          elapsedMinutes: Math.round((Date.now() - startedMs) / 60_000),
        });
      }
      await sleep(waitMs);
    }
  } finally {
    process.removeListener("SIGINT", stopHandler);
    process.removeListener("SIGTERM", stopHandler);
  }

  let finalGate: GateSnapshot = { status: "UNKNOWN", revision: "", conditions: 0 };
  try {
    finalGate = await mainGateSnapshot(config);
  } catch (error) {
    log.event("shift.final_gate_failed", { reason: errText(error) }, "warn");
  }
  const endedAt = new Date().toISOString();
  const status: "completed" | "interrupted" = stopRequested ? "interrupted" : "completed";
  recordShiftEnd(config, shiftId, { endedAt, status, mainGateAtEnd: finalGate.status });
  log.event("shift.ended", {
    shiftId,
    endedAt,
    status,
    processedCount,
    elapsedMinutes: Math.round((Date.now() - startedMs) / 60_000),
    mainGate: finalGate.status,
    mainRevision: finalGate.revision,
  });
  console.log(`[Night Crew] shift ${shiftId} ended: ${status}, ${processedCount} cases processed, main gate ${finalGate.status}`);
  if (!options.skipReport) {
    const report = await generateMorningReport(config, log, shiftId);
    await postWebhook(
      config,
      log,
      `Night Crew morning report: ${report.counts.fixed ?? 0} verified fixes, ${report.counts.false_positive ?? 0} false positives retired, main gate ${report.sonarGate.status}. ${report.handoverNote}`,
    );
    console.log(`[Night Crew] morning report written: ${config.reportsDir}/morning-report.html`);
  }
}
