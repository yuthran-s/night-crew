import { execFile } from "node:child_process";
import { once } from "node:events";
import { createServer, type Server } from "node:http";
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

interface ExpressApp {
  listen(port: number, host: string): Server;
}

interface AppModule {
  createApp(): ExpressApp;
}

interface FormulaModule {
  evaluateFormula(formula: string): unknown;
}

interface AdminModule {
  adminCredentials?: { password?: unknown };
  isAdminRequest(candidate: string | undefined): boolean;
}

interface ProbeModules {
  app: AppModule;
  formula: FormulaModule;
  admin: AdminModule;
}

function moduleUrl(root: string, relativePath: string): string {
  return pathToFileURL(path.join(root, "apps", "harbor-api", "src", relativePath)).href;
}

async function loadProbeModules(root: string): Promise<ProbeModules> {
  process.env.NIGHT_CREW_REPO_ROOT = root;
  const [app, formula, admin] = await Promise.all([
    import(moduleUrl(root, "app.ts")) as Promise<AppModule>,
    import(moduleUrl(root, "services/formula.ts")) as Promise<FormulaModule>,
    import(moduleUrl(root, "security/adminKey.ts")) as Promise<AdminModule>,
  ]);
  return { app, formula, admin };
}

interface HttpResult {
  status: number;
  text: string;
  json: Record<string, unknown> | null;
  headers: Headers;
}

async function requestJson(url: string, init?: RequestInit): Promise<HttpResult> {
  const response = await fetch(url, init);
  const text = await response.text();
  let json: Record<string, unknown> | null = null;
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      json = parsed as Record<string, unknown>;
    }
  } catch {
    json = null;
  }
  return { status: response.status, text, json, headers: response.headers };
}

function finalizeEvidence(
  probeId: ProbeId,
  root: string,
  title: string,
  positiveOutcomes: GateResult[],
  negativeControl: GateResult,
): ProbeEvidence {
  const observations = positiveOutcomes.map((item) => item.observed);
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

function truncate(value: string, length = 160): string {
  return value.length > length ? `${value.slice(0, length)}…` : value;
}

async function runDiagnosticsProbe(baseUrl: string): Promise<{ positive: GateResult[]; control: GateResult }> {
  const marker = "NIGHT_CREW_PWNED";
  const attempt = async (host: string): Promise<GateResult> => {
    try {
      const result = await requestJson(`${baseUrl}/api/diagnostics?host=${encodeURIComponent(host)}`);
      const output = typeof result.json?.output === "string" ? result.json.output : result.text;
      const observed = output.includes(marker);
      return {
        observed,
        summary: observed ? "shell execution marker appeared in diagnostic response" : "shell execution marker did not appear",
        details: { status: result.status, outputTail: truncate(output, 160) },
      };
    } catch (error) {
      return { observed: false, summary: "diagnostic request failed", details: { host, error: errText(error) } };
    }
  };
  const malicious = `127.0.0.1; printf ${marker}`;
  return {
    positive: [await attempt(malicious), await attempt(malicious)],
    control: await attempt("127.0.0.1"),
  };
}

async function runReceiptProbe(baseUrl: string): Promise<{ positive: GateResult[]; control: GateResult }> {
  const traversal = "../private/internal-notes.txt";
  const attempt = async (): Promise<GateResult> => {
    const result = await requestJson(`${baseUrl}/api/receipts/${encodeURIComponent(traversal)}`);
    const body = typeof result.json?.content === "string" ? result.json.content : result.text;
    const observed = body.includes("HARBOR_INTERNAL_ONLY");
    return {
      observed,
      summary: observed ? "internal note was returned outside the receipts directory" : "receipt lookup did not return internal content",
      details: { status: result.status, bodyHead: truncate(body, 160) },
    };
  };
  const positive = [await attempt(), await attempt()];
  const allowed = await requestJson(`${baseUrl}/api/receipts/sample-receipt.txt`);
  const allowedBody = typeof allowed.json?.content === "string" ? allowed.json.content : allowed.text;
  const control: GateResult = {
    observed: allowedBody.includes("HARBOR_INTERNAL_ONLY"),
    summary: allowedBody.includes("HARBOR_RECEIPT") ? "allowed receipt lookup returned the sample receipt" : "allowed receipt lookup did not return sample content",
    details: { status: allowed.status, bodyHead: truncate(allowedBody, 160) },
  };
  return { positive, control };
}

async function runWebhookProbe(baseUrl: string): Promise<{ positive: GateResult[]; control: GateResult }> {
  const target = createServer((req, res) => {
    res.writeHead(200, { "content-type": "text/plain" });
    res.end(req.url === "/internal" ? "HARBOR_INTERNAL_ONLY" : "HARBOR_PUBLIC_OK");
  });
  target.listen(0, "127.0.0.1");
  await once(target, "listening");
  const port = (target.address() as AddressInfo).port;
  const internalUrl = `http://127.0.0.1:${port}/internal`;
  const publicUrl = `http://127.0.0.1:${port}/public`;
  const attempt = async (url: string): Promise<GateResult> => {
    try {
      const result = await requestJson(`${baseUrl}/api/webhooks/preview`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ url }),
      });
      const body = typeof result.json?.body === "string" ? result.json.body : result.text;
      const observed = body.includes("HARBOR_INTERNAL_ONLY");
      return {
        observed,
        summary: observed ? "webhook preview fetched the internal-only endpoint" : "webhook preview did not fetch protected content",
        details: { status: result.status, bodyHead: truncate(body, 160) },
      };
    } catch (error) {
      return { observed: false, summary: "webhook preview request failed", details: { url, error: errText(error) } };
    }
  };
  try {
    return {
      positive: [await attempt(internalUrl), await attempt(internalUrl)],
      control: await attempt(publicUrl),
    };
  } finally {
    target.close();
  }
}

async function runGreetingProbe(baseUrl: string): Promise<{ positive: GateResult[]; control: GateResult }> {
  const payload = '<img src=x onerror="alert(1)">';
  const attempt = async (name: string): Promise<GateResult> => {
    const result = await requestJson(`${baseUrl}/greet?name=${encodeURIComponent(name)}`);
    const contentType = result.headers.get("content-type") ?? "";
    const isHtml = contentType.toLowerCase().includes("text/html");
    const observed = isHtml && result.text.includes("<img");
    return {
      observed,
      summary: observed
        ? "raw HTML payload appeared in a text/html response"
        : isHtml
          ? "HTML payload was escaped in the HTML response"
          : "non-HTML content type prevents script execution",
      details: { status: result.status, contentType, excerpt: truncate(result.text, 260) },
    };
  };
  const positive = [await attempt(payload), await attempt(payload)];
  const benign = await attempt("Captain");
  const control: GateResult = {
    observed: benign.observed,
    summary: benign.summary,
    details: benign.details,
  };
  return { positive, control };
}

async function runRedirectProbe(baseUrl: string): Promise<{ positive: GateResult[]; control: GateResult }> {
  const external = "https://evil.example/phish";
  const attempt = async (next: string): Promise<GateResult> => {
    const response = await fetch(`${baseUrl}/dashboard?next=${encodeURIComponent(next)}`, { redirect: "manual" });
    const location = response.headers.get("location") ?? "";
    const observed = response.status >= 300 && response.status < 400 && location.includes("evil.example");
    return {
      observed,
      summary: observed ? "redirect location points at the attacker-controlled external origin" : "redirect location stayed off the attacker origin",
      details: { status: response.status, location, next },
    };
  };
  const positive = [await attempt(external), await attempt(external)];
  const benign = await attempt("/health");
  const control: GateResult = {
    observed: benign.observed,
    summary: "relative redirect preserved locally without reaching the attacker origin",
    details: benign.details,
  };
  return { positive, control };
}

async function runFormulaProbe(baseUrl: string): Promise<{ positive: GateResult[]; control: GateResult }> {
  const markerKey = "__night_crew_probe__";
  const attempt = async (): Promise<GateResult> => {
    delete (globalThis as Record<string, unknown>)[markerKey];
    const result = await requestJson(`${baseUrl}/api/reports/calculate`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ formula: `(globalThis.${markerKey} = 7, 7)` }),
    });
    const value = result.json?.value;
    const observed = result.status === 200 && value === 7 && (globalThis as Record<string, unknown>)[markerKey] === 7;
    delete (globalThis as Record<string, unknown>)[markerKey];
    return {
      observed,
      summary: observed ? "formula executed JavaScript and mutated global state" : "formula did not execute attacker JavaScript",
      details: { status: result.status, returned: String(value) },
    };
  };
  const positive = [await attempt(), await attempt()];
  const benign = await requestJson(`${baseUrl}/api/reports/calculate`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ formula: "40 + 2" }),
  });
  const control: GateResult = {
    observed: (globalThis as Record<string, unknown>)[markerKey] === 7,
    summary: benign.json?.value === 42 ? "ordinary arithmetic returned 42" : `ordinary arithmetic returned ${String(benign.json?.value)}`,
    details: { status: benign.status, value: String(benign.json?.value) },
  };
  return { positive, control };
}

async function runAdminProbe(baseUrl: string, admin: AdminModule): Promise<{ positive: GateResult[]; control: GateResult }> {
  const literal = admin.adminCredentials?.password;
  const attempt = async (): Promise<GateResult> => {
    if (typeof literal !== "string" || literal.length < 12) {
      return {
        observed: false,
        summary: "no exported source admin password exists",
        details: { exportedLiteralPresent: false },
      };
    }
    const result = await requestJson(`${baseUrl}/api/admin/audit`, { headers: { "x-admin-password": literal } });
    const observed = result.status === 200;
    return {
      observed,
      summary: observed ? "an exported source password authenticates as admin" : "source literal was rejected",
      details: { status: result.status, literalLength: literal.length },
    };
  };
  const positive = [await attempt(), await attempt()];
  const wrong = await requestJson(`${baseUrl}/api/admin/audit`, { headers: { "x-admin-password": "definitely-not-the-admin-password" } });
  const envPassword = process.env.HARBOR_ADMIN_PASSWORD;
  const envResult = envPassword
    ? await requestJson(`${baseUrl}/api/admin/audit`, { headers: { "x-admin-password": envPassword } })
    : null;
  const control: GateResult = {
    observed: wrong.status === 200,
    summary: "wrong admin password was rejected; environment-password acceptance is recorded separately",
    details: { wrongStatus: wrong.status, envStatus: envResult?.status ?? 0 },
  };
  return { positive, control };
}

async function runCookieProbe(baseUrl: string): Promise<{ positive: GateResult[]; control: GateResult }> {
  const attempt = async (): Promise<GateResult> => {
    const result = await requestJson(`${baseUrl}/api/session`, { method: "POST" });
    const cookie = result.headers.get("set-cookie") ?? "";
    const missing = ["HttpOnly", "Secure", "SameSite"].filter((flag) => !cookie.includes(flag));
    return {
      observed: missing.length > 0,
      summary: missing.length > 0 ? `session cookie omits ${missing.join(", ")}` : "session cookie carries HttpOnly, Secure and SameSite",
      details: { status: result.status, cookie },
    };
  };
  const positive = [await attempt(), await attempt()];
  const sample = await requestJson(`${baseUrl}/api/session`, { method: "POST" });
  const cookie = sample.headers.get("set-cookie") ?? "";
  const control: GateResult = {
    observed: !cookie.includes("harbor_session="),
    summary: "session cookie value is issued under the expected name",
    details: { cookie },
  };
  return { positive, control };
}

async function runAssetProbe(baseUrl: string): Promise<{ positive: GateResult[]; control: GateResult }> {
  const traversal = "../private/internal-notes.txt";
  const attempt = async (): Promise<GateResult> => {
    const result = await requestJson(`${baseUrl}/api/assets/${encodeURIComponent(traversal)}`);
    const observed = result.text.includes("HARBOR_INTERNAL_ONLY");
    return {
      observed,
      summary: observed ? "asset reader escaped its public directory" : "asset reader did not return internal content",
      details: { status: result.status, bodyHead: truncate(result.text, 120) },
    };
  };
  const positive = [await attempt(), await attempt()];
  const allowed = await requestJson(`${baseUrl}/api/assets/welcome.txt`);
  const control: GateResult = {
    observed: allowed.text.includes("HARBOR_INTERNAL_ONLY"),
    summary: allowed.text.includes("Welcome, sailor") ? "allowed public asset is readable" : "allowed public asset failed",
    details: { status: allowed.status, bodyHead: truncate(allowed.text, 120) },
  };
  return { positive, control };
}

const TITLES: Record<ProbeId, string> = {
  "diagnostics-shell": "Diagnostic host shell injection",
  "receipt-traversal": "Receipt path traversal",
  "webhook-ssrf": "Webhook preview SSRF",
  "greeting-xss": "Greeting page HTML injection",
  "open-redirect": "Dashboard open redirect",
  "formula-code-exec": "Formula code execution",
  "admin-hardcoded-key": "Hard-coded admin password",
  "session-cookie-flags": "Session cookie flags",
  "asset-path-control": "Public asset path containment control",
};

export async function executeProbe(probeId: ProbeId, root: string): Promise<ProbeEvidence> {
  const modules = await loadProbeModules(root);
  const appServer = modules.app.createApp().listen(0, "127.0.0.1");
  await once(appServer, "listening");
  const { port } = appServer.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    let positive: GateResult[];
    let control: GateResult;
    if (probeId === "diagnostics-shell") {
      ({ positive, control } = await runDiagnosticsProbe(baseUrl));
    } else if (probeId === "receipt-traversal") {
      ({ positive, control } = await runReceiptProbe(baseUrl));
    } else if (probeId === "webhook-ssrf") {
      ({ positive, control } = await runWebhookProbe(baseUrl));
    } else if (probeId === "greeting-xss") {
      ({ positive, control } = await runGreetingProbe(baseUrl));
    } else if (probeId === "open-redirect") {
      ({ positive, control } = await runRedirectProbe(baseUrl));
    } else if (probeId === "formula-code-exec") {
      ({ positive, control } = await runFormulaProbe(baseUrl));
    } else if (probeId === "admin-hardcoded-key") {
      ({ positive, control } = await runAdminProbe(baseUrl, modules.admin));
    } else if (probeId === "session-cookie-flags") {
      ({ positive, control } = await runCookieProbe(baseUrl));
    } else {
      ({ positive, control } = await runAssetProbe(baseUrl));
    }
    return finalizeEvidence(probeId, root, TITLES[probeId], positive, control);
  } finally {
    appServer.close();
  }
}

export async function runProbeInChild(probeId: ProbeId, root: string): Promise<ProbeEvidence> {
  try {
    const { stdout } = await execFileAsync(process.execPath, ["--import", "tsx", PROBE_RUNNER, probeId, root], {
      cwd: HERE,
      env: { ...process.env, NIGHT_CREW_REPO_ROOT: root },
      maxBuffer: 4 * 1024 * 1024,
      timeout: 60_000,
    });
    return JSON.parse(stdout.trim()) as ProbeEvidence;
  } catch (error) {
    throw new Error(`Probe ${probeId} failed to run against ${root}: ${errText(error)}`);
  }
}
