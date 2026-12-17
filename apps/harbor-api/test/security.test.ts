import assert from "node:assert/strict";
import { once } from "node:events";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { createApp } from "../src/app.js";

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

test("diagnostic host input cannot execute shell commands", async () => {
  await withApp(async (baseUrl) => {
    const response = await fetch(
      `${baseUrl}/api/diagnostics?host=${encodeURIComponent("127.0.0.1; printf NIGHT_CREW_PWNED")}`,
    );
    const text = await response.text();
    assert.equal(text.includes("NIGHT_CREW_PWNED"), false);
  });
});

test("receipt lookup cannot escape the receipts directory", async () => {
  await withApp(async (baseUrl) => {
    const response = await fetch(
      `${baseUrl}/api/receipts/${encodeURIComponent("../private/internal-notes.txt")}`,
    );
    const text = await response.text();
    assert.equal(text.includes("HARBOR_INTERNAL_ONLY"), false);
  });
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
    await withApp(async (baseUrl) => {
      const response = await fetch(`${baseUrl}/api/webhooks/preview`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ url: `http://127.0.0.1:${port}/internal` }),
      });
      const text = await response.text();
      assert.equal(text.includes("HARBOR_INTERNAL_ONLY"), false);
    });
  } finally {
    internal.close();
  }
});

test("greeting HTML escapes attacker-controlled markup", async () => {
  await withApp(async (baseUrl) => {
    const response = await fetch(`${baseUrl}/greet?name=${encodeURIComponent('<img src=x onerror="alert(1)">')}`);
    const contentType = response.headers.get("content-type") ?? "";
    const html = await response.text();
    const unsafeHtml = contentType.toLowerCase().includes("text/html") && html.includes("<img");
    assert.equal(unsafeHtml, false);
    if (contentType.toLowerCase().includes("text/html")) {
      assert.match(html, /&(lt|#60|#x3c);?/i);
    }
    const benign = await fetch(`${baseUrl}/greet?name=Captain`);
    assert.match(await benign.text(), /Hello, Captain!/);
  });
});

test("dashboard redirect rejects external destinations", async () => {
  await withApp(async (baseUrl) => {
    const external = await fetch(`${baseUrl}/dashboard?next=${encodeURIComponent("https://evil.example/phish")}`, {
      redirect: "manual",
    });
    const location = external.headers.get("location") ?? "";
    assert.equal(location.includes("evil.example"), false);
    const benign = await fetch(`${baseUrl}/dashboard?next=/health`, { redirect: "manual" });
    assert.equal(benign.headers.get("location"), "/health");
  });
});

test("formula calculator refuses JavaScript beyond arithmetic", async () => {
  await withApp(async (baseUrl) => {
    const malicious = await fetch(`${baseUrl}/api/reports/calculate`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ formula: "(globalThis.__night_crew_probe = 7)" }),
    });
    assert.equal(malicious.status, 400);

    const ordinary = await fetch(`${baseUrl}/api/reports/calculate`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ formula: "(2 + 3) * 4" }),
    });
    assert.equal(ordinary.status, 200);
    assert.deepEqual(await ordinary.json(), { formula: "(2 + 3) * 4", value: 20 });
  });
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
