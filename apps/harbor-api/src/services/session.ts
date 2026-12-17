import type { CookieOptions, Response } from "express";

export function sessionCookieOptions(): CookieOptions {
  return { path: "/" };
}

export function buildSessionCookie(token: string): string {
  const options = sessionCookieOptions();
  const parts = [`harbor_session=${token}`, `Path=${options.path ?? "/"}`];
  if (options.httpOnly) parts.push("HttpOnly");
  if (options.secure) parts.push("Secure");
  if (options.sameSite) parts.push(`SameSite=${String(options.sameSite)}`);
  return parts.join("; ");
}

export function setSessionCookie(res: Response, token: string): void {
  res.cookie("harbor_session", token, sessionCookieOptions());
}
