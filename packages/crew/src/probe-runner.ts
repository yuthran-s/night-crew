import type { ProbeId } from "./catalog.js";
import { executeProbe } from "./probes.js";

const [, , probeIdArg, rootArg] = process.argv;

if (!probeIdArg || !rootArg) {
  console.error("usage: probe-runner.ts <probeId> <repoRoot>");
  process.exit(2);
}

const evidence = await executeProbe(probeIdArg as ProbeId, rootArg);
process.stdout.write(`${JSON.stringify(evidence)}\n`);
