import { once } from "node:events";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { createApp } from "../apps/harbor-api/src/app.js";

process.env.HARBOR_ADMIN_PASSWORD = "coverage-admin-password";

async function send(baseUrl: string, path: string, init?: RequestInit): Promise<void> {
  try {
    const response = await fetch(`${baseUrl}${path}`, init);
    await response.text();
  } catch {
    // Coverage exercise deliberately exercises rejection and error paths.
  }
}

async function main(): Promise<void> {
  const appServer = createApp().listen(0, "127.0.0.1");
  await once(appServer, "listening");
  const baseUrl = `http://127.0.0.1:${(appServer.address() as AddressInfo).port}`;

  const target = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("target ok");
  });
  target.listen(0, "127.0.0.1");
  await once(target, "listening");
  const targetPort = (target.address() as AddressInfo).port;

  try {
    await send(baseUrl, "/health");
    await send(baseUrl, "/api/receipts");
    await send(baseUrl, "/api/receipts/sample-receipt.txt");
    await send(baseUrl, "/api/receipts/missing.txt");
    await send(baseUrl, `/api/receipts/${encodeURIComponent("../private/internal-notes.txt")}`);

    await send(baseUrl, "/api/diagnostics");
    await send(baseUrl, "/api/diagnostics?host=127.0.0.1");
    await send(baseUrl, `/api/diagnostics?host=${encodeURIComponent("127.0.0.1; printf COVERAGE_PWNED")}`);
    await send(baseUrl, `/api/diagnostics?host=${encodeURIComponent(";;;")}`);

    await send(baseUrl, "/api/webhooks/preview", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    await send(baseUrl, "/api/webhooks/preview", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ url: "not-a-url" }),
    });
    await send(baseUrl, "/api/webhooks/preview", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ url: "ftp://hooks.example.com/hook" }),
    });
    await send(baseUrl, "/api/webhooks/preview", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ url: "https://hooks.example.com/hook" }),
    });
    await send(baseUrl, "/api/webhooks/preview", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ url: `http://127.0.0.1:${targetPort}/internal` }),
    });
    await send(baseUrl, "/api/webhooks/preview", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ url: `http://127.0.0.1:${targetPort}/public` }),
    });

    await send(baseUrl, "/greet?name=Captain");
    await send(baseUrl, `/greet?name=${encodeURIComponent('<img src=x onerror="alert(1)">')}`);

    await send(baseUrl, "/api/reports/calculate", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    await send(baseUrl, "/api/reports/calculate", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ formula: "2 + 3 * 4" }),
    });
    await send(baseUrl, "/api/reports/calculate", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ formula: "(2 + 3) * 4" }),
    });
    await send(baseUrl, "/api/reports/calculate", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ formula: "40 + 2" }),
    });
    await send(baseUrl, "/api/reports/calculate", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ formula: "10 - 4 / 2" }),
    });
    await send(baseUrl, "/api/reports/calculate", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ formula: "-(2 + 3)" }),
    });
    await send(baseUrl, "/api/reports/calculate", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ formula: "this is not valid javascript" }),
    });
    await send(baseUrl, "/api/reports/calculate", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ formula: "(globalThis.__night_crew_probe = 7)" }),
    });

    await send(baseUrl, "/api/admin/audit");
    await send(baseUrl, "/api/admin/audit", { headers: { "x-admin-password": "wrong-password" } });
    await send(baseUrl, "/api/admin/audit", { headers: { "x-admin-password": "coverage-admin-password" } });

    await send(baseUrl, "/api/assets/welcome.txt");
    await send(baseUrl, "/api/assets/missing.txt");
    await send(baseUrl, `/api/assets/${encodeURIComponent("../private/internal-notes.txt")}`);

    await send(baseUrl, "/dashboard?next=/health");
    await send(baseUrl, `/dashboard?next=${encodeURIComponent("https://evil.example/phish")}`);

    await send(baseUrl, "/api/session", { method: "POST" });
    await send(baseUrl, "/not-a-route");
  } finally {
    target.close();
    appServer.close();
  }
}

await main();
console.log("coverage exercise complete");
