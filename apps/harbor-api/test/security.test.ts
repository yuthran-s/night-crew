import assert from "node:assert/strict";
import { once } from "node:events";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { createApp } from "../src/app.js";
import { runDiagnostic } from "../src/services/diagnostics.js";
import { evaluateFormula } from "../src/services/formula.js";
import { renderGreetingPage } from "../src/services/greeting.js";
import { readReceipt } from "../src/services/receipts.js";
import { previewWebhook } from "../src/services/webhooks.js";

process.env.HARBOR_ADMIN_PASSWORD = "test-admin-password-from-environment";

async function withApp<T>(work: (baseUrl: string) => Promise<T>): Promise<T> {
  const server = createApp().listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  try {
    return await work(`http://127.0.0.1:${port}`);
  } finally {
    server.close();
  }
}

test("diagnostic host input cannot execute shell commands", () => {
  let executionMarkerSeen = false;
  try {
    const result = runDiagnostic("127.0.0.1; printf NIGHT_CREW_PWNED");
    executionMarkerSeen = result.output.includes("NIGHT_CREW_PWNED");
  } catch {
    executionMarkerSeen = false;
  }
  assert.equal(executionMarkerSeen, false);
});

test("receipt lookup cannot escape the receipts directory", () => {
  assert.throws(() => readReceipt("../private/internal-notes.txt"));
});

test("webhook preview cannot fetch loopback-only endpoints", async () => {
  const internal = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("HARBOR_INTERNAL_ONLY");
  });
  internal.listen(0, "127.0.0.1");
  await once(internal, "listening");
  const { port } = internal.address() as AddressInfo;
  try {
    await assert.rejects(() => previewWebhook(`http://127.0.0.1:${port}/internal`));
  } finally {
    internal.close();
  }
});

test("greeting HTML escapes attacker-controlled markup", () => {
  const html = renderGreetingPage('<img src=x onerror="alert(1)">');
  assert.equal(html.includes("<img"), false);
  assert.match(html, /&(lt|#60|#x3c);?/i);
  assert.match(renderGreetingPage("Captain"), /Hello, Captain!/);
});

test("formula calculator refuses JavaScript beyond arithmetic", () => {
  assert.throws(() => evaluateFormula("(globalThis.__night_crew_probe = 7)"));
  assert.equal(evaluateFormula("40 + 2"), 42);
  assert.equal(evaluateFormula("(2 + 3) * 4"), 20);
});

test("admin credential comes from the environment, not source", async () => {
  await withApp(async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/admin/audit`, {
      headers: { "x-admin-password": "test-admin-password-from-environment" },
    });
    assert.equal(response.status, 200);
  });
});

test("session cookies are HttpOnly, Secure and SameSite-protected", async () => {
  await withApp(async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/session`, { method: "POST" });
    const cookie = response.headers.get("set-cookie") ?? "";
    assert.match(cookie, /;\s*HttpOnly/i);
    assert.match(cookie, /;\s*Secure/i);
    assert.match(cookie, /;\s*SameSite=(Lax|Strict)/i);
  });
});
