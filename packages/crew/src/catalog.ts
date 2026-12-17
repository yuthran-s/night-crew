import type { SonarFinding } from "./sonar.js";

export type ProbeId =
  | "diagnostics-shell"
  | "receipt-traversal"
  | "webhook-ssrf"
  | "greeting-xss"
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
    ruleHints: ["jssecurity:S2076", "tssecurity:S2076"],
    fileHints: ["apps/harbor-api/src/services/diagnostics.ts"],
    fixScope: ["apps/harbor-api/src/services/diagnostics.ts"],
    securityTestName: "diagnostic host input cannot execute shell commands",
    contextNote: "The diagnostics route passes the host query parameter into a shell command.",
  },
  {
    id: "HARBOR-PATH-01",
    title: "Receipt name escapes the receipts directory",
    probeId: "receipt-traversal",
    ruleHints: ["tssecurity:S2083", "typescript:S2083", "typescript:S8707"],
    fileHints: ["apps/harbor-api/src/services/receipts.ts"],
    fixScope: ["apps/harbor-api/src/services/receipts.ts"],
    securityTestName: "receipt lookup cannot escape the receipts directory",
    contextNote: "Receipt names from the route are joined onto the receipts directory without containment checks.",
  },
  {
    id: "HARBOR-SSRF-01",
    title: "Webhook preview can reach internal endpoints",
    probeId: "webhook-ssrf",
    ruleHints: ["jssecurity:S5144", "tssecurity:S5144"],
    fileHints: ["apps/harbor-api/src/services/webhooks.ts"],
    fixScope: ["apps/harbor-api/src/services/webhooks.ts"],
    securityTestName: "webhook preview cannot fetch loopback-only endpoints",
    contextNote: "The webhook preview route fetches a caller-provided URL without destination policy.",
  },
  {
    id: "HARBOR-XSS-01",
    title: "Greeting page reflects attacker HTML",
    probeId: "greeting-xss",
    ruleHints: ["tssecurity:S5131", "typescript:S5131", "typescript:S5247"],
    fileHints: ["apps/harbor-api/src/services/greeting.ts", "apps/harbor-api/src/app.ts"],
    fixScope: ["apps/harbor-api/src/services/greeting.ts", "apps/harbor-api/src/app.ts"],
    securityTestName: "greeting HTML escapes attacker-controlled markup",
    contextNote: "The greeting route returns an HTML document assembled with the name query parameter.",
  },
  {
    id: "HARBOR-EVAL-01",
    title: "Report formula evaluates arbitrary JavaScript",
    probeId: "formula-code-exec",
    ruleHints: ["typescript:S1523", "typescript:S4517", "jssecurity:S1523"],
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
    fixScope: ["apps/harbor-api/src/security/adminKey.ts", "apps/harbor-api/src/app.ts"],
    securityTestName: "admin credential comes from the environment, not source",
    contextNote: "Admin authentication compares the request password header with a source literal.",
  },
  {
    id: "HARBOR-COOKIE-01",
    title: "Session cookie lacks browser security flags",
    probeId: "session-cookie-flags",
    ruleHints: ["typescript:S2092", "typescript:S3330"],
    fileHints: ["apps/harbor-api/src/services/session.ts", "apps/harbor-api/src/app.ts"],
    fixScope: ["apps/harbor-api/src/services/session.ts", "apps/harbor-api/src/app.ts"],
    securityTestName: "session cookies are HttpOnly, Secure and SameSite-protected",
    contextNote: "The session endpoint writes a Set-Cookie header for harbor_session.",
  },
  {
    id: "HARBOR-SAFE-01",
    title: "Public asset read looks suspicious after basename normalization",
    probeId: "asset-path-control",
    ruleHints: ["tssecurity:S2083", "typescript:S2083"],
    fileHints: ["apps/harbor-api/src/services/assetStore.ts"],
    fixScope: [],
    contextNote: "Public asset names are normalized with path.basename before the file is opened.",
  },
];

export function matchCandidate(finding: SonarFinding): CandidateDefinition | undefined {
  const byFileAndRule = CANDIDATES.find(
    (candidate) =>
      candidate.fileHints.includes(finding.file) &&
      (candidate.ruleHints.includes(finding.rule) || candidate.ruleHints.length === 0),
  );
  if (byFileAndRule) return byFileAndRule;
  return CANDIDATES.find((candidate) => candidate.fileHints.includes(finding.file));
}

export function candidateById(caseId: string): CandidateDefinition | undefined {
  return CANDIDATES.find((candidate) => candidate.id === caseId);
}
