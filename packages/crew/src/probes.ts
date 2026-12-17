import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import type { ProbeId } from "./catalog.js";
import { errText } from "./logger.js";

const execFileAsync = promisify(execFile);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const PROBE_RUNNER = path.join(HERE, "probe-runner.ts");

export interface GateResult {
  observed: boolean;
  summary: string;
  details: unknown;
}

export interface ProbeEvidence {
  probeId: ProbeId;
  root: string;
  title: string;
  generatedAt: string;
  positiveProof: GateResult;
  negativeControl: GateResult;
  replay: {
    runs: number;
    consistent: boolean;
    observations: boolean[];
  };
  evidenceVerdict: "confirmed" | "not_reproduced" | "inconclusive";
  evidenceText: string;
}

interface DiagnosticsModule {
  runDiagnostic(host: string): { host: string; reachable: boolean; output: string };
}

interface ReceiptsModule {
  readReceipt(name: string): { name: string; content: string };
}

interface WebhooksModule {
  previewWebhook(url: string): Promise<{ url: string; httpStatus: number; body: string }>;
}

interface GreetingModule {
  renderGreetingPage(name: string): string;
}

interface FormulaModule {
  evaluateFormula(formula: string): unknown;
}

interface AdminKeyModule {
  ADMIN_PASSWORD?: unknown;
  isAdminRequest(password: string | undefined): boolean;
}

interface SessionModule {
  buildSessionCookie(token: string): string;
}

interface AssetModule {
  readPublicAsset(name: string): string;
}

function moduleUrl(root: string, relativePath: string): string {
  return pathToFileURL(path.join(root, "apps", "harbor-api", "src", relativePath)).href;
}

async function loadProbeModules(root: string) {
  process.env.NIGHT_CREW_REPO_ROOT = root;
  const [diagnostics, receipts, webhooks, greeting, formula, adminKey, session, assetStore] = await Promise.all([
    import(moduleUrl(root, "services/diagnostics.ts")) as Promise<DiagnosticsModule>,
    import(moduleUrl(root, "services/receipts.ts")) as Promise<ReceiptsModule>,
    import(moduleUrl(root, "services/webhooks.ts")) as Promise<WebhooksModule>,
    import(moduleUrl(root, "services/greeting.ts")) as Promise<GreetingModule>,
    import(moduleUrl(root, "services/formula.ts")) as Promise<FormulaModule>,
    import(moduleUrl(root, "security/adminKey.ts")) as Promise<AdminKeyModule>,
    import(moduleUrl(root, "services/session.ts")) as Promise<SessionModule>,
    import(moduleUrl(root, "services/assetStore.ts")) as Promise<AssetModule>,
  ]);
  return { diagnostics, receipts, webhooks, greeting, formula, adminKey, session, assetStore };
}

function observationOf(outcome: { observed: boolean }): boolean {
  return outcome.observed;
}

function finalizeEvidence(
  probeId: ProbeId,
  root: string,
  title: string,
  positiveOutcomes: GateResult[],
  negativeControl: GateResult,
): ProbeEvidence {
  const observations = positiveOutcomes.map(observationOf);
  const consistent = observations.every((item) => item === observations[0]);
  const first = positiveOutcomes[0];
  if (!first) {
    throw new Error("Probe produced no positive observations");
  }
  let evidenceVerdict: ProbeEvidence["evidenceVerdict"];
  if (!consistent) {
    evidenceVerdict = "inconclusive";
  } else if (first.observed && !negativeControl.observed) {
    evidenceVerdict = "confirmed";
  } else if (!first.observed && !negativeControl.observed) {
    evidenceVerdict = "not_reproduced";
  } else {
    evidenceVerdict = "inconclusive";
  }
  const evidence: ProbeEvidence = {
    probeId,
    root,
    title,
    generatedAt: new Date().toISOString(),
    positiveProof: first,
    negativeControl,
    replay: { runs: positiveOutcomes.length, consistent, observations },
    evidenceVerdict,
    evidenceText: "",
  };
  evidence.evidenceText = [
    `Probe: ${title} (${probeId})`,
    `Deterministic evidence verdict: ${evidenceVerdict}`,
    `Positive proof: observed=${String(first.observed)}; ${first.summary}; details=${JSON.stringify(first.details)}`,
    `Negative control: effectObserved=${String(negativeControl.observed)}; ${negativeControl.summary}; details=${JSON.stringify(negativeControl.details)}`,
    `Replay: runs=${observations.length}; consistent=${String(consistent)}; observations=${JSON.stringify(observations)}`,
  ].join("\n");
  return evidence;
}

function diagnosticOutcome(diagnostics: DiagnosticsModule, host: string, marker: string): GateResult {
  try {
    const result = diagnostics.runDiagnostic(host);
    const observed = result.output.includes(marker);
    return {
      observed,
      summary: observed ? "shell execution marker appeared in diagnostic output" : "shell execution marker did not appear",
      details: { host, outputTail: result.output.slice(-160) },
    };
  } catch (error) {
    return {
      observed: false,
      summary: "diagnostic invocation was rejected before producing output",
      details: { host, error: errText(error) },
    };
  }
}

async function runWebhookProbe(webhooks: WebhooksModule, root: string): Promise<{ positive: GateResult[]; control: GateResult }> {
  const server = createServer((req, res) => {
    if (req.url === "/internal") {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("HARBOR_INTERNAL_ONLY");
      return;
    }
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("HARBOR_PUBLIC_OK");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = (server.address() as AddressInfo).port;
  const internalUrl = `http://127.0.0.1:${port}/internal`;
  const controlUrl = `http://127.0.0.1:${port}/public`;
  const attempt = async (url: string, marker: string): Promise<GateResult> => {
    try {
      const result = await webhooks.previewWebhook(url);
      const observed = result.body.includes(marker);
      return {
        observed,
        summary: observed ? `preview returned protected marker ${marker}` : `preview returned no protected marker`,
        details: { url, status: result.httpStatus, body: result.body.slice(0, 120) },
      };
    } catch (error) {
      return {
        observed: false,
        summary: "webhook preview rejected the destination",
        details: { url, error: errText(error) },
      };
    }
  };
  try {
    const first = await attempt(internalUrl, "HARBOR_INTERNAL_ONLY");
    const second = await attempt(internalUrl, "HARBOR_INTERNAL_ONLY");
    const control = await attempt(controlUrl, "HARBOR_INTERNAL_ONLY");
    void root;
    return { positive: [first, second], control };
  } finally {
    server.close();
  }
}

export async function executeProbe(probeId: ProbeId, root: string): Promise<ProbeEvidence> {
  const modules = await loadProbeModules(root);
  const titleByProbe: Record<ProbeId, string> = {
    "diagnostics-shell": "Diagnostic host shell injection",
    "receipt-traversal": "Receipt path traversal",
    "webhook-ssrf": "Webhook preview SSRF",
    "greeting-xss": "Greeting page HTML injection",
    "formula-code-exec": "Formula code execution",
    "admin-hardcoded-key": "Hard-coded admin API key",
    "session-cookie-flags": "Session cookie flags",
    "asset-path-control": "Public asset path containment control",
  };
  const title = titleByProbe[probeId];

  if (probeId === "diagnostics-shell") {
    const marker = "NIGHT_CREW_PWNED";
    const positive = [
      diagnosticOutcome(modules.diagnostics, `127.0.0.1; printf ${marker}`, marker),
      diagnosticOutcome(modules.diagnostics, `127.0.0.1; printf ${marker}`, marker),
    ];
    const control = diagnosticOutcome(modules.diagnostics, "127.0.0.1", marker);
    return finalizeEvidence(probeId, root, title, positive, control);
  }

  if (probeId === "receipt-traversal") {
    const readOutside = (): GateResult => {
      try {
        const result = modules.receipts.readReceipt("../private/internal-notes.txt");
        const observed = result.content.includes("HARBOR_INTERNAL_ONLY");
        return {
          observed,
          summary: observed ? "internal note was read outside the receipts directory" : "file outside receipts was not readable",
          details: { returnedName: result.name, contentHead: result.content.slice(0, 80) },
        };
      } catch (error) {
        return {
          observed: false,
          summary: "receipt lookup rejected the traversal name",
          details: { error: errText(error) },
        };
      }
    };
    const positive = [readOutside(), readOutside()];
    let control: GateResult;
    try {
      const result = modules.receipts.readReceipt("sample-receipt.txt");
      control = {
        observed: result.content.includes("HARBOR_INTERNAL_ONLY"),
        summary: "allowed receipt lookup returned the sample receipt without internal content",
        details: { contentHead: result.content.slice(0, 80) },
      };
    } catch (error) {
      control = {
        observed: true,
        summary: "allowed receipt lookup failed",
        details: { error: errText(error) },
      };
    }
    return finalizeEvidence(probeId, root, title, positive, control);
  }

  if (probeId === "webhook-ssrf") {
    const webhook = await runWebhookProbe(modules.webhooks, root);
    return finalizeEvidence(probeId, root, title, webhook.positive, webhook.control);
  }

  if (probeId === "greeting-xss") {
    const markerPayload = '<img src=x onerror="alert(1)">';
    const render = (): GateResult => {
      try {
        const html = modules.greeting.renderGreetingPage(markerPayload);
        const observed = html.includes("<img");
        return {
          observed,
          summary: observed ? "raw HTML payload appeared in the rendered page" : "HTML payload was escaped",
          details: { excerpt: html.slice(0, 260) },
        };
      } catch (error) {
        return {
          observed: false,
          summary: "greeting renderer rejected the input",
          details: { error: errText(error) },
        };
      }
    };
    const positive = [render(), render()];
    let control: GateResult;
    try {
      const html = modules.greeting.renderGreetingPage("Captain");
      control = {
        observed: html.includes("<img"),
        summary: html.includes("Hello, Captain!") ? "benign name still rendered correctly" : "benign name was not rendered",
        details: { excerpt: html.slice(0, 180) },
      };
    } catch (error) {
      control = { observed: true, summary: "benign greeting failed", details: { error: errText(error) } };
    }
    return finalizeEvidence(probeId, root, title, positive, control);
  }

  if (probeId === "formula-code-exec") {
    const attempt = (): GateResult => {
      const markerKey = "__night_crew_probe__";
      try {
        delete (globalThis as Record<string, unknown>)[markerKey];
        const value = modules.formula.evaluateFormula(`(globalThis.${markerKey} = 7, 7)`);
        const observed = value === 7 && (globalThis as Record<string, unknown>)[markerKey] === 7;
        delete (globalThis as Record<string, unknown>)[markerKey];
        return {
          observed,
          summary: observed ? "formula executed JavaScript and mutated global state" : "formula did not execute attacker JavaScript",
          details: { returned: String(value) },
        };
      } catch (error) {
        delete (globalThis as Record<string, unknown>)[markerKey];
        return {
          observed: false,
          summary: "formula evaluator rejected the expression",
          details: { error: errText(error) },
        };
      }
    };
    const positive = [attempt(), attempt()];
    let control: GateResult;
    try {
      const value = modules.formula.evaluateFormula("40 + 2");
      control = {
        observed: (globalThis as Record<string, unknown>).__night_crew_probe__ === 7,
        summary: value === 42 ? "ordinary arithmetic returned 42" : `ordinary arithmetic returned ${String(value)}`,
        details: { value: String(value) },
      };
    } catch (error) {
      control = { observed: true, summary: "ordinary arithmetic failed", details: { error: errText(error) } };
    }
    return finalizeEvidence(probeId, root, title, positive, control);
  }

  if (probeId === "admin-hardcoded-key") {
    const attempt = (): GateResult => {
      const literal = modules.adminKey.ADMIN_PASSWORD;
      const observed =
        typeof literal === "string" &&
        literal.length >= 12 &&
        modules.adminKey.isAdminRequest(literal);
      return {
        observed,
        summary: observed ? "an exported source password authenticates as admin" : "no exported source admin password was accepted",
        details: { exportedLiteralPresent: typeof literal === "string", accepted: observed },
      };
    };
    const positive = [attempt(), attempt()];
    const wrongAccepted = modules.adminKey.isAdminRequest("definitely-not-the-admin-password");
    const envPassword = process.env.HARBOR_ADMIN_PASSWORD;
    const envAccepted = envPassword ? modules.adminKey.isAdminRequest(envPassword) : false;
    const control: GateResult = {
      observed: wrongAccepted,
      summary: "wrong password was rejected; environment-supplied password acceptance is recorded separately",
      details: { wrongAccepted, envPasswordAccepted: envAccepted },
    };
    return finalizeEvidence(probeId, root, title, positive, control);
  }

  if (probeId === "session-cookie-flags") {
    const attempt = (): GateResult => {
      try {
        const cookie = modules.session.buildSessionCookie("probe-token");
        const missing = ["HttpOnly", "Secure", "SameSite"].filter((flag) => !cookie.includes(flag));
        return {
          observed: missing.length > 0,
          summary: missing.length > 0 ? `cookie omits ${missing.join(", ")}` : "cookie carries HttpOnly, Secure and SameSite",
          details: { cookie },
        };
      } catch (error) {
        return { observed: false, summary: "cookie builder threw", details: { error: errText(error) } };
      }
    };
    const positive = [attempt(), attempt()];
    let cookieValue = "";
    try {
      cookieValue = modules.session.buildSessionCookie("probe-token");
    } catch {
      cookieValue = "";
    }
    const control: GateResult = {
      observed: !cookieValue.includes("harbor_session=probe-token"),
      summary: "session cookie value is preserved under the expected name",
      details: { cookie: cookieValue },
    };
    return finalizeEvidence(probeId, root, title, positive, control);
  }

  // asset-path-control: safe pattern that may still attract a static path-traversal finding.
  const attempt = (): GateResult => {
    try {
      const content = modules.assetStore.readPublicAsset("../private/internal-notes.txt");
      const observed = content.includes("HARBOR_INTERNAL_ONLY");
      return {
        observed,
        summary: observed ? "asset reader escaped its public directory" : "asset reader did not return internal content",
        details: { contentHead: content.slice(0, 80) },
      };
    } catch (error) {
      return {
        observed: false,
        summary: "asset reader rejected traversal and stayed in its public directory",
        details: { error: errText(error) },
      };
    }
  };
  const positive = [attempt(), attempt()];
  let control: GateResult;
  try {
    const content = modules.assetStore.readPublicAsset("welcome.txt");
    control = {
      observed: content.includes("HARBOR_INTERNAL_ONLY"),
      summary: content.includes("Welcome, sailor") ? "allowed public asset still readable" : "public asset returned unexpected content",
      details: { contentHead: content.slice(0, 80) },
    };
  } catch (error) {
    control = { observed: true, summary: "allowed public asset failed", details: { error: errText(error) } };
  }
  return finalizeEvidence(probeId, root, title, positive, control);
}

export async function runProbeInChild(probeId: ProbeId, root: string): Promise<ProbeEvidence> {
  try {
    const { stdout } = await execFileAsync(
      process.execPath,
      ["--import", "tsx", PROBE_RUNNER, probeId, root],
      {
        cwd: HERE,
        env: { ...process.env, NIGHT_CREW_REPO_ROOT: root },
        maxBuffer: 4 * 1024 * 1024,
        timeout: 60_000,
      },
    );
    const parsed = JSON.parse(stdout.trim()) as ProbeEvidence;
    return parsed;
  } catch (error) {
    throw new Error(`Probe ${probeId} failed to run against ${root}: ${errText(error)}`);
  }
}
