import path from "node:path";
import { readFileSync } from "node:fs";
import { PUBLIC_DIR } from "../config.js";

/**
 * Reads a public theme asset. The basename step deliberately strips any directory
 * component before the file is opened.
 */
export function readPublicAsset(name: string): string {
  const safeName = path.basename(name);
  return readFileSync(path.join(PUBLIC_DIR, safeName), "utf8");
}
