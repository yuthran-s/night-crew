import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { RECEIPTS_DIR } from "../config.js";

export interface Receipt {
  name: string;
  content: string;
}

export function listReceipts(): string[] {
  return readdirSync(RECEIPTS_DIR).sort();
}

export function readReceipt(name: string): Receipt {
  const receiptPath = path.join(RECEIPTS_DIR, name);
  const content = readFileSync(receiptPath, "utf8");
  return { name, content };
}
