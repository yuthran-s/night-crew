import { existsSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";

export interface CrewConfig {
  repoRoot: string;
  stateDir: string;
  runsDir: string;
  reportsDir: string;
  ledgerPath: string;
  checkpointDir: string;
  evidenceDir: string;
  worktreeDir: string;
  activePath: string;
  omegaModel: string;
  sonar: {
    hostUrl: string;
    organization: string;
    projectKey: string;
    token: string;
  };
  github: {
    token: string;
    repository: string;
    baseBranch: string;
  };
  tirion: {
    bin: string;
    timeoutSeconds: number;
    maxFixAttempts: number;
  };
  shift: {
    maxHours: number;
    patrolMinutes: number;
    maxIssues: number;
    autoMerge: boolean;
    dryRun: boolean;
    allowPush: boolean;
    sonarWaitSeconds: number;
    sonarPollSeconds: number;
    webhookUrl: string;
  };
}

function requireNumber(value: string | undefined, fallback: number): number {
  if (value === undefined || value.trim() === "") return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) return fallback;
  return parsed;
}

function boolValue(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined) return fallback;
  return value === "true" || value === "1";
}

function detectRepoRoot(env: NodeJS.ProcessEnv): string {
  if (env.NIGHT_CREW_REPO_ROOT) return path.resolve(env.NIGHT_CREW_REPO_ROOT);
  let candidate = path.resolve(process.cwd());
  for (let depth = 0; depth < 6; depth += 1) {
    const manifest = path.join(candidate, "package.json");
    if (existsSync(manifest)) {
      try {
        const parsed = JSON.parse(readFileSync(manifest, "utf8")) as { name?: string };
        if (parsed.name === "night-crew") return candidate;
      } catch {
        // Keep walking up if a parent manifest is unreadable.
      }
    }
    const parent = path.dirname(candidate);
    if (parent === candidate) break;
    candidate = parent;
  }
  return path.resolve(process.cwd());
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): CrewConfig {
  const repoRoot = detectRepoRoot(env);
  const stateDir = path.resolve(repoRoot, env.NIGHT_CREW_STATE_DIR ?? ".night-crew");
  const runsDir = path.resolve(repoRoot, env.NIGHT_CREW_RUNS_DIR ?? "runs");
  const reportsDir = path.resolve(repoRoot, env.NIGHT_CREW_REPORTS_DIR ?? "reports");
  let hostUrl = env.SONAR_HOST_URL ?? "https://sonarcloud.io";
  while (hostUrl.endsWith("/")) hostUrl = hostUrl.slice(0, -1);
  return {
    repoRoot,
    stateDir,
    runsDir,
    reportsDir,
    ledgerPath: path.join(stateDir, "ledger.json"),
    checkpointDir: path.join(stateDir, "checkpoints"),
    evidenceDir: path.join(runsDir, "evidence"),
    worktreeDir: path.join(stateDir, "worktrees"),
    activePath: path.join(stateDir, "active.json"),
    omegaModel: env.OMEGA_MODEL ?? "ollama:qwen3-coder:30b",
    sonar: {
      hostUrl,
      organization: env.SONAR_ORGANIZATION ?? "yuthran-s",
      projectKey: env.SONAR_PROJECT_KEY ?? "yuthran-s_night-crew",
      token: env.SONAR_TOKEN ?? "",
    },
    github: {
      token: env.GITHUB_TOKEN ?? "",
      repository: env.GITHUB_REPOSITORY ?? "yuthran-s/night-crew",
      baseBranch: env.GITHUB_BASE_BRANCH ?? "main",
    },
    tirion: {
      bin: env.TIRION_BIN ?? "tirion",
      timeoutSeconds: requireNumber(env.TIRION_TIMEOUT_SECONDS, 420),
      maxFixAttempts: Math.max(1, Math.round(requireNumber(env.NIGHT_CREW_MAX_FIX_ATTEMPTS, 2))),
    },
    shift: {
      maxHours: requireNumber(env.NIGHT_CREW_MAX_HOURS, 7),
      patrolMinutes: requireNumber(env.NIGHT_CREW_PATROL_MINUTES, 35),
      maxIssues: Math.max(1, Math.round(requireNumber(env.NIGHT_CREW_MAX_ISSUES, 12))),
      autoMerge: boolValue(env.NIGHT_CREW_AUTO_MERGE, false),
      dryRun: boolValue(env.NIGHT_CREW_DRY_RUN, false),
      allowPush: boolValue(env.NIGHT_CREW_ALLOW_PUSH, true),
      sonarWaitSeconds: requireNumber(env.NIGHT_CREW_SONAR_WAIT_SECONDS, 300),
      sonarPollSeconds: requireNumber(env.NIGHT_CREW_SONAR_POLL_SECONDS, 10),
      webhookUrl: env.NIGHT_CREW_WEBHOOK_URL ?? "",
    },
  };
}

export function assertShiftConfig(config: CrewConfig): void {
  const missing: string[] = [];
  if (!config.sonar.token) missing.push("SONAR_TOKEN");
  if (!config.sonar.projectKey) missing.push("SONAR_PROJECT_KEY");
  if (!config.github.token) missing.push("GITHUB_TOKEN");
  if (!config.github.repository) missing.push("GITHUB_REPOSITORY");
  if (missing.length > 0) {
    throw new Error(`Missing required environment variables: ${missing.join(", ")}`);
  }
}

export function ensureCrewDirectories(config: CrewConfig): void {
  for (const dir of [
    config.stateDir,
    config.runsDir,
    config.reportsDir,
    config.checkpointDir,
    config.evidenceDir,
    config.worktreeDir,
  ]) {
    // mkdirSync with recursive is idempotent.
    mkdirSync(dir, { recursive: true });
  }
}
