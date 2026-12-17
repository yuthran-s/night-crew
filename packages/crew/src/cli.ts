import { existsSync } from "node:fs";
import path from "node:path";
import { ProviderRegistry, createProviderFromModel, runAgent } from "@future-agi/omega-core";
import { candidateById, matchCandidate, CANDIDATES } from "./catalog.js";
import { assertShiftConfig, ensureCrewDirectories, loadConfig } from "./config.js";
import { runDrill } from "./drill.js";
import { loadDotEnv } from "./env.js";
import { CrewLog, errText } from "./logger.js";
import { loadLedger } from "./ledger.js";
import { runProbeInChild } from "./probes.js";
import { generateMorningReport } from "./report.js";
import { executePreparedCase, prepareNextCase, runShift } from "./shift.js";
import { SonarClient } from "./sonar.js";

function findEnvRoot(start: string): string {
  let directory = path.resolve(start);
  for (let depth = 0; depth < 6; depth += 1) {
    if (existsSync(path.join(directory, ".env")) || existsSync(path.join(directory, "package.json"))) return directory;
    const parent = path.dirname(directory);
    if (parent === directory) break;
    directory = parent;
  }
  return path.resolve(start);
}

function usage(): void {
  console.log(
    [
      "Night Crew CLI",
      "",
      "Commands:",
      "  shift                 Run the patrolled unattended shift",
      "  patrol                Run a single patrol now",
      "  drill                 Kill one live case after the analyst checkpoint and resume it",
      "  report                Regenerate the morning report",
      "  sonar-status          Show SonarQube gate, findings and mapping",
      "  verify <caseId>       Run a deterministic verification probe",
      "  smoke-omega           One tiny Omega agent call to verify the model route",
      "  list-cases            List candidate cases",
    ].join("\n"),
  );
}

async function main(): Promise<void> {
  const root = findEnvRoot(process.cwd());
  loadDotEnv(root);
  const config = loadConfig({ ...process.env, NIGHT_CREW_REPO_ROOT: root });
  ensureCrewDirectories(config);
  const command = process.argv[2] ?? "help";
  const log = new CrewLog(config, command);

  if (command === "help" || command === "--help" || command === "-h") {
    usage();
    return;
  }

  if (command === "list-cases") {
    for (const candidate of CANDIDATES) {
      console.log(`${candidate.id}\t${candidate.probeId}\t${candidate.title}`);
    }
    return;
  }

  if (command === "smoke-omega") {
    const provider = createProviderFromModel(config.omegaModel);
    const result = await runAgent(
      {
        id: "smoke",
        name: "Smoke",
        instructions: "Reply with exactly READY and nothing else.",
        model: provider.id,
        tools: [],
      },
      "Say READY",
      {
        providers: new ProviderRegistry().register(provider),
        autoTracing: false,
        maxTurns: 2,
      },
    );
    console.log(String(result.content).trim());
    return;
  }

  if (command === "sonar-status") {
    const sonar = SonarClient.fromConfig(config);
    const gate = await sonar.projectStatus({ branch: config.github.baseBranch });
    const analysis = await sonar.latestAnalysis({ branch: config.github.baseBranch });
    console.log(`Project: ${config.sonar.projectKey}`);
    console.log(`Main gate: ${gate?.status ?? "UNKNOWN"}  revision=${analysis?.revision?.slice(0, 12) ?? "unknown"}  date=${analysis?.date ?? "unknown"}`);
    if (gate?.conditions.length) {
      for (const condition of gate.conditions) {
        console.log(`  condition ${condition.metricKey}: ${condition.status} actual=${condition.actualValue ?? "n/a"} threshold=${condition.errorThreshold ?? "n/a"}`);
      }
    }
    const findings = await sonar.listAllOpenFindings();
    console.log(`Open findings: ${findings.length}`);
    const ledger = loadLedger(config);
    for (const finding of findings) {
      const candidate = matchCandidate(finding);
      const status = candidate ? ledger.cases[candidate.id]?.status ?? "new" : "UNMAPPED";
      console.log(
        `${finding.severity.padEnd(9)} ${finding.rule} ${finding.file}${finding.line ? `:${finding.line}` : ""} -> ${candidate?.id ?? "UNMAPPED"} [${status}]  ${finding.message.slice(0, 100)}`,
      );
    }
    return;
  }

  if (command === "verify") {
    const caseId = process.argv[3];
    if (!caseId) {
      console.log("Usage: npm run verify -- <caseId>");
      for (const candidate of CANDIDATES) console.log(`${candidate.id} (${candidate.probeId})`);
      return;
    }
    const candidate = candidateById(caseId);
    if (!candidate) throw new Error(`Unknown case: ${caseId}`);
    const evidence = await runProbeInChild(candidate.probeId, config.repoRoot);
    console.log(JSON.stringify(evidence, null, 2));
    return;
  }

  if (command === "report") {
    const summary = await generateMorningReport(config, log);
    console.log(`Report written: ${path.join(config.reportsDir, "morning-report.html")}`);
    console.log(`Summary: fixed=${summary.counts.fixed ?? 0} false_positive=${summary.counts.false_positive ?? 0} needs_human=${summary.counts.needs_human ?? 0} failed=${summary.counts.failed ?? 0} gate=${summary.sonarGate.status}`);
    return;
  }

  if (command === "patrol") {
    assertShiftConfig(config);
    const active = await prepareNextCase(config, log, "patrol");
    if (!active) {
      console.log("No eligible case.");
      return;
    }
    console.log(`Selected ${active.caseId}`);
    const outcome = await executePreparedCase(config, log, active);
    console.log(`Workflow status: ${outcome?.status ?? "error"}`);
    if (outcome?.status === "succeeded") {
      console.log(JSON.stringify(outcome.result, null, 2));
    }
    return;
  }

  if (command === "drill") {
    assertShiftConfig(config);
    await runDrill(config, log);
    return;
  }

  if (command === "shift") {
    assertShiftConfig(config);
    await runShift(config, log);
    return;
  }

  throw new Error(`Unknown command: ${command}`);
}

main()
  .then(() => {
    process.exit(0);
  })
  .catch((error: unknown) => {
    console.error(`Night Crew CLI error: ${errText(error)}`);
    process.exit(1);
  });
