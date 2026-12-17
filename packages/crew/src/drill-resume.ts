import { loadConfig, ensureCrewDirectories } from "./config.js";
import { loadDotEnv } from "./env.js";
import { CrewLog, atomicWriteJson, errText } from "./logger.js";
import { resumeActiveCase, readActiveCase } from "./shift.js";

loadDotEnv(process.cwd());
const config = loadConfig();
ensureCrewDirectories(config);
const log = new CrewLog(config, "drill");
const active = readActiveCase(config);
if (!active) {
  console.error("drill-resume: no active case to resume");
  process.exit(2);
}
try {
  const outcome = await resumeActiveCase(config, log, "drill");
  if (!outcome) {
    console.error("drill-resume: resume returned no outcome");
    process.exit(1);
  }
  const output = outcome.output;
  const steps = output.steps.map((step) => ({
    nodeId: step.nodeId,
    superstep: step.superstep,
    status: step.status,
    startedAt: step.startedAt,
  }));
  atomicWriteJson(`${config.runsDir}/drill-resumed.json`, {
    caseId: active.caseId,
    status: outcome.status,
    supersteps: output.supersteps,
    steps,
    finishedAt: new Date().toISOString(),
  });
  console.log(`[Night Crew] drill resume process: ${outcome.status} (${steps.length} recorded steps, ${output.supersteps} supersteps)`);
  process.exit(outcome.status === "succeeded" ? 0 : 1);
} catch (error) {
  log.event("drill.resume_error", { caseId: active.caseId, reason: errText(error) }, "error");
  console.error(`drill-resume: ${errText(error)}`);
  process.exit(1);
}
