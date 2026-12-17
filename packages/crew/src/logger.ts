import { appendFileSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { AgentWorkflowCheckpoint, AgentWorkflowStreamEvent } from "@future-agi/omega-core";
import type { CrewConfig } from "./config.js";

export interface LoggedCheckpoint {
  caseId: string;
  workflowId: string;
  workflowRunId: string;
  traceId: string;
  savedAt: string;
  checkpoint: AgentWorkflowCheckpoint;
}

function compact(value: unknown, maxLength = 800): string {
  let text: string;
  try {
    text = typeof value === "string" ? value : JSON.stringify(value);
  } catch {
    text = String(value);
  }
  if (text.length <= maxLength) return text;
  return `${text.slice(0, maxLength)}…`;
}

export function appendJsonLine(filePath: string, value: unknown): void {
  appendFileSync(filePath, `${JSON.stringify(value)}\n`, "utf8");
}

export function atomicWriteJson(filePath: string, value: unknown): void {
  mkdirSync(path.dirname(filePath), { recursive: true });
  const temporary = `${filePath}.tmp-${process.pid}`;
  writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  renameSync(temporary, filePath);
}

export function safeFileToken(value: string): string {
  let output = "";
  let previousWasDash = false;
  for (const char of value.toLowerCase()) {
    const allowed =
      (char >= "a" && char <= "z") ||
      (char >= "0" && char <= "9") ||
      char === "." ||
      char === "_" ||
      char === "-";
    if (allowed) {
      output += char;
      previousWasDash = char === "-";
    } else if (!previousWasDash) {
      output += "-";
      previousWasDash = true;
    }
  }
  while (output.startsWith("-")) output = output.slice(1);
  while (output.endsWith("-")) output = output.slice(0, -1);
  return output.length > 0 ? output : "case";
}

export class CrewLog {
  readonly jsonlPath: string;
  readonly logPath: string;
  readonly omegaEventsPath: string;

  constructor(
    config: CrewConfig,
    public shiftId: string,
  ) {
    this.jsonlPath = path.join(config.runsDir, "night-shift.jsonl");
    this.logPath = path.join(config.runsDir, "night-shift.log");
    this.omegaEventsPath = path.join(config.runsDir, "omega-events.jsonl");
  }

  event(name: string, data: Record<string, unknown> = {}, level: "info" | "warn" | "error" = "info"): void {
    const timestamp = new Date().toISOString();
    appendJsonLine(this.jsonlPath, { ts: timestamp, shiftId: this.shiftId, level, event: name, ...data });
    const details = Object.entries(data)
      .filter(([, value]) => value !== undefined && value !== null && value !== "")
      .map(([key, value]) => `${key}=${compact(value, 240)}`)
      .join(" ");
    appendFileSync(this.logPath, `${timestamp} ${level.toUpperCase().padEnd(5)} ${name}${details ? ` ${details}` : ""}\n`, "utf8");
    if (level === "error") {
      console.error(`${name}: ${details}`);
    }
  }

  info(message: string): void {
    this.event("note", { message });
  }

  omegaEvent(event: AgentWorkflowStreamEvent): void {
    const record: Record<string, unknown> = {
      ts: event.timestamp ?? new Date().toISOString(),
      shiftId: this.shiftId,
      kind: event.kind,
      workflowId: event.workflowId,
      workflowRunId: event.workflowRunId,
      traceId: event.traceId,
      superstep: event.superstep,
      nodeId: event.nodeId,
      nodeKind: event.nodeKind,
      attempt: event.attempt,
      status: event.step?.status,
      error: event.error,
      nextNodeIds: event.nextNodeIds,
      completedNodeIds: event.checkpoint?.completedNodeIds,
      checkpointPhase: event.checkpoint?.phase,
    };
    appendJsonLine(this.omegaEventsPath, record);
  }
}

export function makeCheckpointSaver(
  config: CrewConfig,
  log: CrewLog,
  caseId: string,
): (event: AgentWorkflowStreamEvent) => Promise<void> {
  return async (event) => {
    log.omegaEvent(event);
    if (event.kind !== "workflow.checkpointed" || !event.checkpoint) return;
    const checkpointPath = path.join(config.checkpointDir, `${safeFileToken(caseId)}.json`);
    const saved: LoggedCheckpoint = {
      caseId,
      workflowId: event.workflowId,
      workflowRunId: event.workflowRunId,
      traceId: event.traceId,
      savedAt: new Date().toISOString(),
      checkpoint: event.checkpoint,
    };
    atomicWriteJson(checkpointPath, saved);
    log.event("omega.checkpoint", {
      caseId,
      phase: event.checkpoint.phase,
      superstep: event.checkpoint.superstep,
      completed: event.checkpoint.completedNodeIds.join(","),
      next: event.checkpoint.nextNodeIds.join(","),
    });
    const pauseAfter = process.env.NIGHT_CREW_DRILL_PAUSE_AFTER;
    if (
      process.env.NIGHT_CREW_DRILL_PAUSE_ARMED === "1" &&
      pauseAfter &&
      event.checkpoint.completedNodeIds.includes(pauseAfter)
    ) {
      atomicWriteJson(path.join(config.runsDir, "drill-ready.json"), {
        caseId,
        completedNodeIds: event.checkpoint.completedNodeIds,
        nextNodeIds: event.checkpoint.nextNodeIds,
        superstep: event.checkpoint.superstep,
        checkpointPath,
        savedAt: saved.savedAt,
      });
      log.event("drill.pause_armed", {
        caseId,
        pauseAfter,
        completed: event.checkpoint.completedNodeIds.join(","),
        next: event.checkpoint.nextNodeIds.join(","),
      });
      // Hold the process here until the drill parent sends SIGKILL.
      await new Promise<never>(() => {
        setInterval(() => {}, 60_000);
      });
    }
  };
}

export function readCheckpoint(config: CrewConfig, caseId: string): LoggedCheckpoint | null {
  const checkpointPath = path.join(config.checkpointDir, `${safeFileToken(caseId)}.json`);
  try {
    return JSON.parse(readFileSync(checkpointPath, "utf8")) as LoggedCheckpoint;
  } catch {
    return null;
  }
}

export function errText(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}
