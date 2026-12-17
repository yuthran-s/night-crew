import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

/** Load a local .env file without ever overriding variables already set by the caller. */
export function loadDotEnv(repoRoot: string): void {
  const envPath = path.join(repoRoot, ".env");
  if (!existsSync(envPath)) return;
  const lines = readFileSync(envPath, "utf8").split("\n");
  for (const rawLine of lines) {
    let line = rawLine.trim();
    if (line.length === 0 || line.startsWith("#")) continue;
    if (line.startsWith("export ")) line = line.slice("export ".length).trimStart();
    const equals = line.indexOf("=");
    if (equals <= 0) continue;
    const key = line.slice(0, equals).trim();
    if (key.length === 0) continue;
    let validKey = true;
    for (let index = 0; index < key.length; index += 1) {
      const char = key.charAt(index);
      const valid =
        (char >= "A" && char <= "Z") ||
        (char >= "a" && char <= "z") ||
        char === "_" ||
        (index > 0 && char >= "0" && char <= "9");
      if (!valid) {
        validKey = false;
        break;
      }
    }
    if (!validKey || process.env[key] !== undefined) continue;
    let value = line.slice(equals + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    process.env[key] = value;
  }
}
