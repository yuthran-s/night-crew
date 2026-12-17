import path from "node:path";

const repoRoot = process.env.NIGHT_CREW_REPO_ROOT
  ? path.resolve(process.env.NIGHT_CREW_REPO_ROOT)
  : process.cwd();

export const APP_ROOT = path.join(repoRoot, "apps", "harbor-api");
export const DATA_DIR = path.join(APP_ROOT, "data");
export const RECEIPTS_DIR = path.join(DATA_DIR, "receipts");
export const PUBLIC_DIR = path.join(DATA_DIR, "public");
export const PRIVATE_DIR = path.join(DATA_DIR, "private");
export const DEFAULT_PORT = Number(process.env.PORT ?? "4173");
