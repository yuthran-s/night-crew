import { existsSync, readFileSync } from "node:fs";
import type { CrewConfig } from "./config.js";
import { atomicWriteJson, safeFileToken } from "./logger.js";

export type CaseStatus =
  | "pending"
  | "verified"
  | "false_positive"
  | "needs_human"
  | "fixing"
  | "pr_open"
  | "fixed"
  | "failed";

export interface CaseHistoryEntry {
  at: string;
  status: CaseStatus;
  note: string;
}

export interface LedgerCase {
  caseId: string;
  title: string;
  status: CaseStatus;
  sonarIssueKey?: string;
  sonarRule?: string;
  file?: string;
  attempts: number;
  verdict?: string;
  rootCause?: string;
  evidencePath?: string;
  branch?: string;
  prNumber?: number;
  prUrl?: string;
  commitSha?: string;
  tirionOutcome?: string;
  lastError?: string;
  createdAt: string;
  updatedAt: string;
  history: CaseHistoryEntry[];
}

export interface ShiftRecord {
  shiftId: string;
  startedAt: string;
  endedAt?: string;
  plannedHours: number;
  status: "running" | "completed" | "interrupted" | "failed";
  processed: string[];
  mainGateAtEnd?: string;
}

export interface Ledger {
  version: 1;
  updatedAt: string;
  cases: Record<string, LedgerCase>;
  shifts: ShiftRecord[];
}

const EMPTY_LEDGER: Ledger = { version: 1, updatedAt: new Date(0).toISOString(), cases: {}, shifts: [] };

export function loadLedger(config: CrewConfig): Ledger {
  if (!existsSync(config.ledgerPath)) return structuredClone(EMPTY_LEDGER);
  try {
    const parsed = JSON.parse(readFileSync(config.ledgerPath, "utf8")) as Partial<Ledger>;
    return {
      version: 1,
      updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : new Date(0).toISOString(),
      cases: parsed.cases && typeof parsed.cases === "object" ? parsed.cases : {},
      shifts: Array.isArray(parsed.shifts) ? parsed.shifts : [],
    };
  } catch {
    return structuredClone(EMPTY_LEDGER);
  }
}

export function saveLedger(config: CrewConfig, ledger: Ledger): void {
  ledger.updatedAt = new Date().toISOString();
  atomicWriteJson(config.ledgerPath, ledger);
}

export function ensureCase(
  config: CrewConfig,
  ledger: Ledger,
  input: { caseId: string; title: string; sonarIssueKey?: string; sonarRule?: string; file?: string },
): LedgerCase {
  const now = new Date().toISOString();
  const existing = ledger.cases[input.caseId];
  if (existing) {
    if (input.sonarIssueKey) existing.sonarIssueKey = input.sonarIssueKey;
    if (input.sonarRule) existing.sonarRule = input.sonarRule;
    if (input.file) existing.file = input.file;
    existing.updatedAt = now;
    return existing;
  }
  const created: LedgerCase = {
    caseId: input.caseId,
    title: input.title,
    status: "pending",
    attempts: 0,
    createdAt: now,
    updatedAt: now,
    history: [{ at: now, status: "pending", note: "discovered from SonarQube" }],
    ...(input.sonarIssueKey ? { sonarIssueKey: input.sonarIssueKey } : {}),
    ...(input.sonarRule ? { sonarRule: input.sonarRule } : {}),
    ...(input.file ? { file: input.file } : {}),
  };
  ledger.cases[input.caseId] = created;
  return created;
}

export function updateCase(
  config: CrewConfig,
  caseId: string,
  status: CaseStatus,
  note: string,
  patch: Partial<Omit<LedgerCase, "caseId" | "history" | "createdAt" | "status" | "updatedAt">> = {},
): LedgerCase {
  const ledger = loadLedger(config);
  const now = new Date().toISOString();
  const existing = ledger.cases[caseId];
  if (!existing) {
    throw new Error(`Cannot update unknown ledger case ${caseId}`);
  }
  existing.status = status;
  existing.updatedAt = now;
  existing.history.push({ at: now, status, note });
  Object.assign(existing, patch);
  ledger.cases[caseId] = existing;
  saveLedger(config, ledger);
  return existing;
}

export function getCase(config: CrewConfig, caseId: string): LedgerCase | undefined {
  return loadLedger(config).cases[caseId];
}

export function isTerminalStatus(status: CaseStatus): boolean {
  return status === "fixed" || status === "false_positive" || status === "needs_human";
}

export function recordShiftStart(config: CrewConfig, record: ShiftRecord): void {
  const ledger = loadLedger(config);
  ledger.shifts.push(record);
  saveLedger(config, ledger);
}

export function recordShiftEnd(
  config: CrewConfig,
  shiftId: string,
  patch: Partial<Pick<ShiftRecord, "endedAt" | "status" | "mainGateAtEnd">>,
): void {
  const ledger = loadLedger(config);
  const shift = ledger.shifts.find((item) => item.shiftId === shiftId);
  if (!shift) return;
  Object.assign(shift, patch);
  saveLedger(config, ledger);
}

export function appendShiftProcessed(config: CrewConfig, shiftId: string, caseId: string): void {
  const ledger = loadLedger(config);
  const shift = ledger.shifts.find((item) => item.shiftId === shiftId);
  if (!shift || shift.processed.includes(caseId)) return;
  shift.processed.push(caseId);
  saveLedger(config, ledger);
}

export function caseFileToken(caseId: string): string {
  return safeFileToken(caseId);
}
