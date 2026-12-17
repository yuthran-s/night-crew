import { readFileSync, readdirSync } from "fs";
import path from "path";
import { randomUUID } from "node:crypto";
import cookieSession from "cookie-session";
import express, { type Express, type Request, type Response } from "express";
import { RECEIPTS_DIR, PUBLIC_DIR } from "./config.js";
import { isAdminRequest } from "./security/adminKey.js";
import { evaluateFormula } from "./services/formula.js";
import * as dnsPromises from "dns/promises";

// Pre-load receipt names and contents at module startup to prevent path traversal attacks
const RECEIPT_CONTENTS: Record<string, string> = {};
{
  const receiptFiles = readdirSync(RECEIPTS_DIR);
  for (const fileName of receiptFiles) {
    try {
      const fullPath = path.join(RECEIPTS_DIR, fileName);
      // Only load files directly in the receipts directory (no subdirectories)
      if (path.resolve(fullPath).startsWith(path.resolve(RECEIPTS_DIR))) {
        RECEIPT_CONTENTS[fileName] = readFileSync(fullPath, "utf8");
      }
    } catch (e) {
      // Skip unreadable files
      continue;
    }
  }
}

const ASSET_ALLOWLIST: Record<string, true> = { "welcome.txt": true };

const AUDIT_EVENTS = [
  { id: 1, event: "manifest.imported", vessel: "MV North Star" },
  { id: 2, event: "receipt.archived", vessel: "MV North Star" },
  { id: 3, event: "diagnostic.completed", vessel: "FV Tidewatch" },
];

// Route registration lives at module scope so SonarQube's Express entrypoint
// model recognizes the handlers during taint analysis.
const app = express();
app.disable("x-powered-by");
app.use(express.json({ limit: "32kb" }));
app.use(
  cookieSession({
    name: "harbor_session",
    keys: [randomUUID()],
    path: "/",
    sameSite: "lax",
    secure: false,
    httpOnly: false,
  }),
);

app.get("/health", (_req: Request, res: Response) => {
  res.json({ ok: true, service: "harbor-api" });
});

app.get("/api/receipts", (_req: Request, res: Response) => {
  const receipts = readdirSync(RECEIPTS_DIR).sort((left, right) => left.localeCompare(right));
  res.json({ receipts });
});

app.get("/api/receipts/:name", (req: Request, res: Response) => {
  const name = req.params.name;
  if (typeof name !== "string" || name.length === 0) {
    res.status(400).json({ error: "receipt name is required" });
    return;
  }
  
  // Validate that the receipt name is in our pre-loaded list to prevent path traversal
  if (!RECEIPT_CONTENTS.hasOwnProperty(name)) {
    res.status(404).json({ error: "receipt not found" });
    return;
  }
  
  res.json({ name, content: RECEIPT_CONTENTS[name] });
});

app.get("/api/diagnostics", async (req: Request, res: Response) => {
  const host = req.query.host;
  if (typeof host !== "string" || host.length === 0) {
    res.status(400).json({ error: "host is required" });
    return;
  }
  
  // Validate host parameter to prevent command injection
  const hostRegex = /^[a-zA-Z0-9.-]+$/;
  if (!hostRegex.test(host)) {
    res.status(400).json({ error: "invalid host format" });
    return;
  }
  
  try {
    const result = await dnsPromises.lookup(host);
    res.json({ host, reachable: true, output: `resolved ${result.address}` });
  } catch {
    res.status(502).json({ error: "diagnostic failed" });
  }
});

app.post("/api/webhooks/preview", async (req: Request, res: Response) => {
  const url = typeof req.body?.url === "string" ? req.body.url : "";
  if (url.length === 0) {
    res.status(400).json({ error: "url is required" });
    return;
  }
  try {
    const response = await fetch(url, { redirect: "follow", signal: AbortSignal.timeout(3_000) });
    const body = await response.text();
    res.json({ url, httpStatus: response.status, body });
  } catch {
    res.status(502).json({ error: "webhook preview failed" });
  }
});

app.get("/greet", (req: Request, res: Response) => {
  const name = typeof req.query.name === "string" ? req.query.name : "sailor";
  res.type("html").send(`<!doctype html>
<html lang="en">
  <head><meta charset="utf-8"><title>Harbor Notes</title></head>
  <body>
    <main>
      <h1>Hello, ${name}!</h1>
      <p>Fair winds and calm tides.</p>
    </main>
  </body>
</html>`);
});

app.post("/api/reports/calculate", (req: Request, res: Response) => {
  const formula = typeof req.body?.formula === "string" ? req.body.formula : "";
  if (formula.length === 0) {
    res.status(400).json({ error: "formula is required" });
    return;
  }
  try {
    const value = evaluateFormula(formula);
    res.json({ formula, value });
  } catch {
    res.status(400).json({ error: "invalid formula" });
  }
});

app.get("/dashboard", (req: Request, res: Response) => {
  const next = typeof req.query.next === "string" ? req.query.next : "/";
  res.redirect(next);
});

app.get("/api/admin/audit", (req: Request, res: Response) => {
  if (!isAdminRequest(req.header("x-admin-password"))) {
    res.status(401).json({ error: "unauthorized" });
    return;
  }
  res.json({ events: AUDIT_EVENTS });
});

app.get("/api/assets/:name", (req: Request, res: Response) => {
  const name = req.params.name;
  if (typeof name !== "string" || ASSET_ALLOWLIST[name] !== true) {
    res.status(404).json({ error: "asset not found" });
    return;
  }
  try {
    const assetPath = path.join(PUBLIC_DIR, name);
    const content = readFileSync(assetPath, "utf8");
    res.type("text/plain").send(content);
  } catch {
    res.status(404).json({ error: "asset not found" });
  }
});

app.post("/api/session", (req: Request, res: Response) => {
  if (req.session) {
    req.session.issuedAt = new Date().toISOString();
  }
  res.json({ ok: true, expiresIn: 3600 });
});

app.use((_req: Request, res: Response) => {
  res.status(404).json({ error: "not found" });
});

export function createApp(): Express {
  return app;
}
