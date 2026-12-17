import assert from "node:assert/strict";
import { once } from "node:events";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import { createApp } from "../src/app.js";

let server: Server;
let baseUrl = "";

before(async () => {
  server = createApp().listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${address.port}`;
});

after(() => {
  server.close();
});

test("health endpoint reports ready", async () => {
  const response = await fetch(`${baseUrl}/health`);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true, service: "harbor-api" });
});

test("receipts list and sample receipt remain available", async () => {
  const listResponse = await fetch(`${baseUrl}/api/receipts`);
  assert.equal(listResponse.status, 200);
  const list = (await listResponse.json()) as { receipts: string[] };
  assert.ok(list.receipts.includes("sample-receipt.txt"));

  const receiptResponse = await fetch(`${baseUrl}/api/receipts/sample-receipt.txt`);
  assert.equal(receiptResponse.status, 200);
  const receipt = (await receiptResponse.json()) as { content: string };
  assert.match(receipt.content, /HARBOR_RECEIPT/);
});

test("diagnostics still report a reachable loopback host", async () => {
  const response = await fetch(`${baseUrl}/api/diagnostics?host=127.0.0.1`);
  assert.equal(response.status, 200);
  const body = (await response.json()) as { reachable: boolean; output: string };
  assert.equal(body.reachable, true);
  assert.ok(body.output.length > 0);
});

test("greeting renders a benign name", async () => {
  const response = await fetch(`${baseUrl}/greet?name=Captain`);
  assert.equal(response.status, 200);
  const html = await response.text();
  assert.match(html, /Hello, Captain!/);
});

test("formula calculator handles ordinary arithmetic", async () => {
  const response = await fetch(`${baseUrl}/api/reports/calculate`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ formula: "2 + 3 * 4" }),
  });
  assert.equal(response.status, 200);
  const body = (await response.json()) as { value: number };
  assert.equal(body.value, 14);
});

test("public asset reader returns an allowed asset", async () => {
  const response = await fetch(`${baseUrl}/api/assets/welcome.txt`);
  assert.equal(response.status, 200);
  assert.match(await response.text(), /Welcome, sailor/);
});

test("unauthenticated audit requests are refused", async () => {
  const response = await fetch(`${baseUrl}/api/admin/audit`);
  assert.equal(response.status, 401);
});

test("dashboard keeps relative redirects local", async () => {
  const response = await fetch(`${baseUrl}/dashboard?next=/health`, { redirect: "manual" });
  assert.equal(response.status, 302);
  assert.equal(response.headers.get("location"), "/health");
});

test("missing resources and invalid inputs return client errors", async () => {
  assert.equal((await fetch(`${baseUrl}/api/receipts/missing.txt`)).status, 404);
  assert.equal((await fetch(`${baseUrl}/api/diagnostics`)).status, 400);
  assert.equal((await fetch(`${baseUrl}/api/assets/missing.txt`)).status, 404);
  assert.equal((await fetch(`${baseUrl}/missing-route`)).status, 404);

  const noWebhook = await fetch(`${baseUrl}/api/webhooks/preview`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({}),
  });
  assert.equal(noWebhook.status, 400);

  const badWebhook = await fetch(`${baseUrl}/api/webhooks/preview`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ url: "not-a-url" }),
  });
  assert.equal(badWebhook.status, 502);

  const noFormula = await fetch(`${baseUrl}/api/reports/calculate`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({}),
  });
  assert.equal(noFormula.status, 400);

  const badFormula = await fetch(`${baseUrl}/api/reports/calculate`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ formula: "this is not valid javascript" }),
  });
  assert.equal(badFormula.status, 400);
});

test("session endpoint issues a cookie", async () => {
  const response = await fetch(`${baseUrl}/api/session`, { method: "POST" });
  assert.equal(response.status, 200);
  const cookie = response.headers.get("set-cookie") ?? "";
  assert.match(cookie, /harbor_session=[^;]+/i);
});
