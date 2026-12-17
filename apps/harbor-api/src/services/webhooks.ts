export interface DemoWebhookPreview {
  url: string;
  httpStatus: number;
  body: string;
}

export async function previewWebhook(url: string): Promise<DemoWebhookPreview> {
  const response = await fetch(url, { redirect: "follow", signal: AbortSignal.timeout(3_000) });
  const body = await response.text();
  return { url, httpStatus: response.status, body };
}
