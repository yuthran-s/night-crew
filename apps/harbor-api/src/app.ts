import { randomUUID } from "node:crypto";
import express, { type Express, type Request, type Response } from "express";
import { isAdminRequest } from "./security/adminKey.js";
import { readPublicAsset } from "./services/assetStore.js";
import { runDiagnostic } from "./services/diagnostics.js";
import { evaluateFormula } from "./services/formula.js";
import { renderGreetingPage } from "./services/greeting.js";
import { listReceipts, readReceipt } from "./services/receipts.js";
import { buildSessionCookie } from "./services/session.js";
import { previewWebhook } from "./services/webhooks.js";

const AUDIT_EVENTS = [
  { id: 1, event: "manifest.imported", vessel: "MV North Star" },
  { id: 2, event: "receipt.archived", vessel: "MV North Star" },
  { id: 3, event: "diagnostic.completed", vessel: "FV Tidewatch" },
];

export function createApp(): Express {
  const app = express();
  app.disable("x-powered-by");
  app.use(express.json({ limit: "32kb" }));

  app.get("/health", (_req: Request, res: Response) => {
    res.json({ ok: true, service: "harbor-api" });
  });

  app.get("/api/receipts", (_req: Request, res: Response) => {
    res.json({ receipts: listReceipts() });
  });

  app.get("/api/receipts/:name", (req: Request, res: Response) => {
    const name = req.params.name;
    if (typeof name !== "string" || name.length === 0) {
      res.status(400).json({ error: "receipt name is required" });
      return;
    }
    try {
      const receipt = readReceipt(name);
      res.json(receipt);
    } catch {
      res.status(404).json({ error: "receipt not found" });
    }
  });

  app.get("/api/diagnostics", (req: Request, res: Response) => {
    const host = typeof req.query.host === "string" ? req.query.host.trim() : "";
    if (host.length === 0) {
      res.status(400).json({ error: "host is required" });
      return;
    }
    try {
      res.json(runDiagnostic(host));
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
      const preview = await previewWebhook(url);
      res.json(preview);
    } catch {
      res.status(502).json({ error: "webhook preview failed" });
    }
  });

  app.get("/greet", (req: Request, res: Response) => {
    const name = typeof req.query.name === "string" ? req.query.name : "sailor";
    res.type("html").send(renderGreetingPage(name));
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

  app.get("/api/admin/audit", (req: Request, res: Response) => {
    if (!isAdminRequest(req.header("x-api-key"))) {
      res.status(401).json({ error: "unauthorized" });
      return;
    }
    res.json({ events: AUDIT_EVENTS });
  });

  app.get("/api/assets/:name", (req: Request, res: Response) => {
    const name = req.params.name;
    if (typeof name !== "string" || name.length === 0) {
      res.status(400).json({ error: "asset name is required" });
      return;
    }
    try {
      const content = readPublicAsset(name);
      res.type("text/plain").send(content);
    } catch {
      res.status(404).json({ error: "asset not found" });
    }
  });

  app.post("/api/session", (_req: Request, res: Response) => {
    const token = randomUUID();
    res.setHeader("Set-Cookie", buildSessionCookie(token));
    res.json({ ok: true, expiresIn: 3600 });
  });

  app.use((_req: Request, res: Response) => {
    res.status(404).json({ error: "not found" });
  });

  return app;
}
