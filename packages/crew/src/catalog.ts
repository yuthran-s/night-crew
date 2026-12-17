import type { SonarFinding } from "./sonar.js";

export type ProbeId =
  | "diagnostics-shell"
  | "receipt-traversal"
  | "webhook-ssrf"
  | "greeting-xss"
  | "open-redirect"
  | "formula-code-exec"
  | "admin-hardcoded-key"
  | "session-cookie-flags"
  | "asset-path-control";

export interface CandidateDefinition {
  id: string;
  title: string;
  probeId: ProbeId;
  ruleHints: readonly string[];
  fileHints: readonly string[];
  lineHint?: number;
  fixScope: readonly string[];
  securityTestName?: string;
  contextNote: string;
}

/**
 * Maps live SonarQube findings to deterministic verification probes.
 * The mapping only chooses an evidence test; it does not pre-decide the verdict.
 */
export const CANDIDATES: readonly CandidateDefinition[] = [
  {
    id: "HARBOR-CMD-01",
    title: "Shell metacharacters in diagnostic host",
    probeId: "diagnostics-shell",
    ruleHints: ["tssecurity:S2076", "jssecurity:S2076"],
    fileHints: ["apps/harbor-api/src/app.ts"],
    fixScope: ["apps/harbor-api/src/app.ts"],
    securityTestName: "diagnostic host input cannot execute shell commands",
    contextNote: "The diagnostics route passes the host query parameter into execSync.",
  },
  {
    id: "HARBOR-PATH-01",
    title: "Receipt name escapes the receipts directory",
    probeId: "receipt-traversal",
    ruleHints: ["tssecurity:S2083", "jssecurity:S2083", "typescript:S8707"],
    fileHints: ["apps/harbor-api/src/app.ts"],
    lineHint: 52,
    fixScope: ["apps/harbor-api/src/app.ts"],
    securityTestName: "receipt lookup cannot escape the receipts directory",
    contextNote: "The receipt route joins the request parameter onto the receipts directory and reads the result.",
  },
  {
    id: "HARBOR-SSRF-01",
    title: "Webhook preview can reach internal endpoints",
    probeId: "webhook-ssrf",
    ruleHints: ["tssecurity:S5144", "jssecurity:S5144", "tssecurity:S7044"],
    fileHints: ["apps/harbor-api/src/app.ts"],
    fixScope: ["apps/harbor-api/src/app.ts"],
    securityTestName: "webhook preview cannot fetch loopback-only endpoints",
    contextNote: "The webhook preview route fetches a caller-provided URL without destination policy.",
  },
  {
    id: "HARBOR-XSS-01",
    title: "Greeting page reflects attacker HTML",
    probeId: "greeting-xss",
    ruleHints: ["tssecurity:S5131", "jssecurity:S5131", "typescript:S5131", "typescript:S5247"],
    fileHints: ["apps/harbor-api/src/app.ts"],
    fixScope: ["apps/harbor-api/src/app.ts"],
    securityTestName: "greeting HTML escapes attacker-controlled markup",
    contextNote: "The greeting route returns an HTML document assembled with the name query parameter.",
  },
  {
    id: "HARBOR-REDIRECT-01",
    title: "Dashboard redirect accepts external destinations",
    probeId: "open-redirect",
    ruleHints: ["tssecurity:S5146", "jssecurity:S5146", "typescript:S5146"],
    fileHints: ["apps/harbor-api/src/app.ts"],
    fixScope: ["apps/harbor-api/src/app.ts"],
    securityTestName: "dashboard redirect rejects external destinations",
    contextNote: "The dashboard route passes the next query parameter directly to res.redirect.",
  },
  {
    id: "HARBOR-EVAL-01",
    title: "Report formula evaluates arbitrary JavaScript",
    probeId: "formula-code-exec",
    ruleHints: ["typescript:S1523", "jssecurity:S1523", "tssecurity:S5334"],
    fileHints: ["apps/harbor-api/src/services/formula.ts"],
    fixScope: ["apps/harbor-api/src/services/formula.ts"],
    securityTestName: "formula calculator refuses JavaScript beyond arithmetic",
    contextNote: "The report calculator builds a Function from a caller-supplied formula.",
  },
  {
    id: "HARBOR-KEY-01",
    title: "Admin password is hard-coded in source",
    probeId: "admin-hardcoded-key",
    ruleHints: ["typescript:S2068", "typescript:S6418"],
    fileHints: ["apps/harbor-api/src/security/adminKey.ts"],
    fixScope: ["apps/harbor-api/src/security/adminKey.ts"],
    securityTestName: "admin credential comes from the environment, not source",
    contextNote: "Admin authentication compares the request password header with a source literal.",
  },
  {
    id: "HARBOR-COOKIE-01",
    title: "Session cookie lacks browser security flags",
    probeId: "session-cookie-flags",
    ruleHints: ["typescript:S2092", "typescript:S3330"],
    fileHints: ["apps/harbor-api/src/app.ts"],
    fixScope: ["apps/harbor-api/src/app.ts"],
    securityTestName: "session cookies are HttpOnly, Secure and SameSite-protected",
    contextNote: "cookie-session is configured with secure and httpOnly disabled for harbor_session.",
  },
  {
    id: "HARBOR-SAFE-01",
    title: "Public asset read is allowlisted before open",
    probeId: "asset-path-control",
    ruleHints: ["tssecurity:S2083", "jssecurity:S2083"],
    fileHints: ["apps/harbor-api/src/app.ts"],
    lineHint: 137,
    fixScope: [],
    contextNote: "The public asset route rejects every name outside an explicit allowlist before joining and reading the path.",
  },
];

export function matchCandidate(finding: SonarFinding): CandidateDefinition | undefined {
  const byFile = CANDIDATES.filter((candidate) => candidate.fileHints.includes(finding.file));
  const byFileAndRule = byFile.filter((candidate) => candidate.ruleHints.includes(finding.rule));
  if (byFileAndRule.length > 1 && finding.line !== undefined) {
    const withLine = byFileAndRule.filter((candidate) => candidate.lineHint !== undefined);
    const initial = withLine[0];
    if (initial) {
      return withLine.slice(1).reduce((best, candidate) => {
        const candidateDistance = Math.abs((candidate.lineHint ?? 0) - (finding.line ?? 0));
        const bestDistance = Math.abs((best.lineHint ?? 0) - (finding.line ?? 0));
        return candidateDistance < bestDistance ? candidate : best;
      }, initial);
    }
  }
  if (byFileAndRule[0]) return byFileAndRule[0];
  if (byFile.length === 1) return byFile[0];
  return undefined;
}

export function candidateById(caseId: string): CandidateDefinition | undefined {
  return CANDIDATES.find((candidate) => candidate.id === caseId);
}
