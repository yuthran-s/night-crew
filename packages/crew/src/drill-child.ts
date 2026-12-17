import { loadConfig } from "./config.js";
import { ensureCrewDirectories } from "./config.js";
import { loadDotEnv } from "./env.js";
import { CrewLog, errText } from "./logger.js";
import { readActiveCase, executePreparedCase } from "./shift.js";

loadDotEnv(process.cwd());
const config = loadConfig();
ensureCrewDirectories(config);
const log = new CrewLog(config, "drill");
const active = readActiveCase(config);
if (!active) {
  console.error("drill-child: no active case in .night-crew/active.json");
  process.exit(2);
}
try {
  const outcome = await executePreparedCase(config, log, active);
  process.exit(outcome?.status === "succeeded" ? 0 : 1);
} catch (error) {
  log.event("drill.child_error", { reason: errText(error) }, "error");
  process.exit(1);
}
