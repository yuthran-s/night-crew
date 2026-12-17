import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import type { CrewConfig } from "./config.js";
import { CrewLog, atomicWriteJson, readCheckpoint } from "./logger.js";
import { prepareNextCase, readActiveCase } from "./shift.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CHILD = path.join(HERE, "drill-child.ts");
const RESUME = path.join(HERE, "drill-resume.ts");

interface ReadyMarker {
  caseId: string;
  completedNodeIds: string[];
  nextNodeIds: string[];
  superstep: number;
  checkpointPath: string;
  savedAt: string;
}

interface ResumedRunFile {
  status: string;
  supersteps: number;
  steps: Array<{ nodeId: string; superstep: number; status: string; startedAt: string }>;
}

function waitForExit(child: ChildProcess): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  const { promise, resolve } = Promise.withResolvers<{ code: number | null; signal: NodeJS.Signals | null }>();
  child.once("exit", (code, signal) => resolve({ code, signal }));
  return promise;
}

async function waitForReady(filePath: string, child: ChildProcess, timeoutMs: number): Promise<ReadyMarker> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(filePath)) {
      return JSON.parse(readFileSync(filePath, "utf8")) as ReadyMarker;
    }
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`drill child exited before reaching the checkpoint (code=${child.exitCode}, signal=${child.signalCode})`);
    }
    await sleep(400);
  }
  throw new Error("timed out waiting for the drill child to reach the checkpoint");
}

function nodeEnv(extra: Record<string, string>): NodeJS.ProcessEnv {
  return { ...process.env, ...extra };
}

export async function runDrill(config: CrewConfig, log: CrewLog): Promise<void> {
  const readyPath = path.join(config.runsDir, "drill-ready.json");
  const resumedPath = path.join(config.runsDir, "drill-resumed.json");
  for (const file of [readyPath, resumedPath]) {
    if (existsSync(file)) rmSync(file, { force: true });
  }
  console.log("[Night Crew] drill: selecting a live SonarQube case");
  const active = await prepareNextCase(config, log, "drill");
  if (!active) {
    throw new Error("drill found no eligible SonarQube case to work on");
  }
  console.log(`[Night Crew] drill: child process starts ${active.caseId}; will be SIGKILLed immediately after the analyst checkpoint`);
  log.event("drill.started", { caseId: active.caseId, rule: active.finding.rule, killAfter: "analyst" });

  const child = spawn(process.execPath, ["--import", "tsx", CHILD], {
    cwd: config.repoRoot,
    env: nodeEnv({
      NIGHT_CREW_DRILL_PAUSE_ARMED: "1",
      NIGHT_CREW_DRILL_PAUSE_AFTER: "analyst",
    }),
    stdio: ["ignore", "inherit", "inherit"],
  });
  const childExit = waitForExit(child);
  let ready: ReadyMarker;
  try {
    ready = await waitForReady(readyPath, child, 20 * 60_000);
  } catch (error) {
    child.kill("SIGKILL");
    await childExit;
    throw error;
  }
  console.log(`[Night Crew] drill: checkpoint saved after [${ready.completedNodeIds.join(", ")}]; next is [${ready.nextNodeIds.join(", ")}]`);
  log.event("drill.checkpoint_ready", {
    caseId: active.caseId,
    completedNodeIds: ready.completedNodeIds,
    nextNodeIds: ready.nextNodeIds,
    superstep: ready.superstep,
  });

  // Pull the plug: the child is blocked inside the checkpoint callback, before the next step starts.
  child.kill("SIGKILL");
  const killed = await childExit;
  const checkpointAfterKill = readCheckpoint(config, active.caseId);
  if (!checkpointAfterKill) {
    throw new Error("checkpoint file disappeared after SIGKILL");
  }
  if (killed.signal !== "SIGKILL") {
    throw new Error(`drill child did not die from SIGKILL (signal=${killed.signal ?? "none"}, code=${killed.code ?? "none"})`);
  }
  console.log(`[Night Crew] drill: child killed by ${killed.signal}; checkpoint ${checkpointAfterKill.checkpoint.phase} at superstep ${checkpointAfterKill.checkpoint.superstep} is on disk`);
  log.event("drill.killed", {
    caseId: active.caseId,
    code: killed.code,
    signal: killed.signal,
    checkpointPhase: checkpointAfterKill.checkpoint.phase,
    checkpointSuperstep: checkpointAfterKill.checkpoint.superstep,
    completedNodeIds: checkpointAfterKill.checkpoint.completedNodeIds,
    nextNodeIds: checkpointAfterKill.checkpoint.nextNodeIds,
  });

  console.log("[Night Crew] drill: starting a brand-new process to resume from the saved checkpoint");
  const resumedAt = new Date().toISOString();
  const resumeChild = spawn(process.execPath, ["--import", "tsx", RESUME], {
    cwd: config.repoRoot,
    env: nodeEnv({ NIGHT_CREW_DRILL_RESUME: "1" }),
    stdio: ["ignore", "inherit", "inherit"],
  });
  const resumedExit = await waitForExit(resumeChild);
  if (resumedExit.code !== 0) {
    throw new Error(`drill resume process exited with code ${resumedExit.code}`);
  }
  const resumedFile = JSON.parse(readFileSync(resumedPath, "utf8")) as ResumedRunFile;
  const stepsAfterResume = resumedFile.steps.filter((step) => step.superstep > ready.superstep);
  const repeatedSteps = stepsAfterResume
    .map((step) => step.nodeId)
    .filter((nodeId) => ready.completedNodeIds.includes(nodeId));
  const repeatedStep = repeatedSteps.length > 0;
  const summary = {
    ranAt: new Date().toISOString(),
    checkpointCase: active.caseId,
    killedAfter: "analyst",
    killSignal: killed.signal,
    resumedAt,
    repeatedStep,
    checkpoint: {
      superstep: ready.superstep,
      completedNodeIds: ready.completedNodeIds,
      nextNodeIds: ready.nextNodeIds,
    },
    resumedStatus: resumedFile.status,
    stepsAfterResume: stepsAfterResume.map((step) => ({ nodeId: step.nodeId, superstep: step.superstep, status: step.status })),
    repeatedSteps,
  };
  atomicWriteJson(path.join(config.runsDir, "drill-summary.json"), summary);
  log.event("drill.finished", {
    caseId: active.caseId,
    resumedStatus: resumedFile.status,
    repeatedStep,
    stepsAfterResume: stepsAfterResume.map((step) => step.nodeId),
    activeCleared: !existsSync(config.activePath),
  });
  console.log(`[Night Crew] drill: resumed run finished with status ${resumedFile.status}; steps after resume: [${stepsAfterResume.map((step) => step.nodeId).join(", ")}]`);
  console.log(`[Night Crew] drill: finished work repeated after restart: ${repeatedStep ? "YES" : "NO"}; summary written to runs/drill-summary.json`);
  if (existsSync(config.activePath)) {
    const activeAfter = readActiveCase(config);
    if (activeAfter) {
      console.error(`[Night Crew] drill left an active case: ${activeAfter.caseId}`);
    }
  }
}
