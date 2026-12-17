import { execSync } from "node:child_process";

export interface DiagnosticResult {
  host: string;
  reachable: boolean;
  output: string;
}

/**
 * Checks whether a vessel gateway answers.
 * NOTE: this intentionally models a pre-remediation service. The crew must verify and fix it.
 */
export function runDiagnostic(host: string): DiagnosticResult {
  const output = execSync(`ping -c 1 ${host}`, {
    encoding: "utf8",
    timeout: 5_000,
  });
  return { host, reachable: true, output };
}
