import type { Response } from "express";

export function setSessionCookie(res: Response, token: string): void {
  res.cookie("harbor_session", token, { path: "/" });
}
