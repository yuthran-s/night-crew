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
  fixInstructions: string;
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
    lineHint: 66,
    fixScope: ["apps/harbor-api/src/app.ts"],
    securityTestName: "diagnostic host input cannot execute shell commands",
    contextNote: "The diagnostics route passes the host query parameter into execSync.",
    fixInstructions:
      "Remove the OS command entirely. Use Node's dns/promises lookup(host) from 'dns/promises' to resolve the supplied host, reject invalid hostnames, and return { host, reachable: true, output: `resolved ${result.address}` }; return 502 when lookup fails. Keep the response shape, make the handler async, and remove child_process imports. Do not launch ping or pass user input to any process API.",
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
    fixInstructions:
      "Load receipt files into a constant name-to-content lookup map at module startup (from readdirSync) and serve only keys in that map. Do not pass req.params.name into fs path APIs.",
  },
  {
    id: "HARBOR-SSRF-01",
    title: "Webhook preview can reach internal endpoints",
    probeId: "webhook-ssrf",
    ruleHints: ["tssecurity:S5144", "jssecurity:S5144", "tssecurity:S7044"],
    fileHints: ["apps/harbor-api/src/app.ts"],
    lineHint: 80,
    fixScope: ["apps/harbor-api/src/app.ts"],
    securityTestName: "webhook preview cannot fetch loopback-only endpoints",
    contextNote: "The webhook preview route fetches a caller-provided URL without destination policy.",
    fixInstructions:
      "Parse the URL with new URL, require http: or https: protocol and a hostname in a small constant allowlist such as ['hooks.example.com','webhooks.example.org'], then fetch the parsed URL with redirect disabled or followed only after validation. Reject everything else with HTTP 400.",
  },
  {
    id: "HARBOR-XSS-01",
    title: "Greeting page reflects attacker HTML",
    probeId: "greeting-xss",
    ruleHints: ["tssecurity:S5131", "jssecurity:S5131", "typescript:S5131", "typescript:S5247"],
    fileHints: ["apps/harbor-api/src/app.ts"],
    lineHint: 90,
    fixScope: ["apps/harbor-api/src/app.ts"],
    securityTestName: "greeting HTML escapes attacker-controlled markup",
    contextNote: "The greeting route returns an HTML document assembled with the name query parameter.",
    fixInstructions:
      "Do not reflect the name into text/html. Set Content-Type text/plain with res.set('Content-Type', 'text/plain') before sending the greeting, preserving the exact 'Hello, <name>!' wording. A proper auto-escaping template is also acceptable.",
  },
  {
    id: "HARBOR-REDIRECT-01",
    title: "Dashboard redirect accepts external destinations",
    probeId: "open-redirect",
    ruleHints: ["tssecurity:S5146", "jssecurity:S5146", "typescript:S5146"],
    fileHints: ["apps/harbor-api/src/app.ts"],
    lineHint: 118,
    fixScope: ["apps/harbor-api/src/app.ts"],
    securityTestName: "dashboard redirect rejects external destinations",
    contextNote: "The dashboard route passes the next query parameter directly to res.redirect.",
    fixInstructions:
      "Map the next query parameter through a static allowlist of safe relative destinations such as { '/health': '/health', '/': '/' } and redirect only the mapped constant, defaulting to '/'. Do not pass raw next to res.redirect.",
  },
  {
    id: "HARBOR-EVAL-01",
    title: "Report formula evaluates arbitrary JavaScript",
    probeId: "formula-code-exec",
    ruleHints: ["typescript:S1523", "jssecurity:S1523", "tssecurity:S5334"],
    fileHints: ["apps/harbor-api/src/services/formula.ts"],
    lineHint: 2,
    fixScope: ["apps/harbor-api/src/services/formula.ts"],
    securityTestName: "formula calculator refuses JavaScript beyond arithmetic",
    contextNote: "The report calculator builds a Function from a caller-supplied formula.",
    fixInstructions:
      "Remove new Function entirely. Implement a small recursive-descent arithmetic parser for numbers, + - * /, parentheses and unary minus, throwing on identifiers, assignment or invalid syntax. Keep 2 + 3 * 4 = 14, 40 + 2 = 42 and (2 + 3) * 4 = 20.",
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
    fixInstructions: "Read process.env.HARBOR_ADMIN_PASSWORD at request time and remove all source literals.",
  },
  {
    id: "HARBOR-COOKIE-01",
    title: "Session cookie lacks browser security flags",
    probeId: "session-cookie-flags",
    ruleHints: ["typescript:S2092", "typescript:S3330"],
    fileHints: ["apps/harbor-api/src/app.ts"],
    lineHint: 25,
    fixScope: ["apps/harbor-api/src/app.ts"],
    securityTestName: "session cookies are HttpOnly, Secure and SameSite-protected",
    contextNote: "cookie-session is configured with secure and httpOnly disabled for harbor_session.",
    fixInstructions:
      "Set secure: true and httpOnly: true in the cookie-session options while keeping sameSite 'lax' and path '/'. Do not change the cookie name.",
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
    fixInstructions: "No code change: the allowlist rejects traversal. The Analyst should retire this finding with probe evidence.",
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
