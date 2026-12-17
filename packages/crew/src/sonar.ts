import { setTimeout as sleep } from "node:timers/promises";
import type { CrewConfig } from "./config.js";
import { errText } from "./logger.js";

export type FindingKind = "issue" | "hotspot";

export interface SonarFinding {
  key: string;
  kind: FindingKind;
  rule: string;
  severity: string;
  type: string;
  component: string;
  file: string;
  line?: number;
  message: string;
  status: string;
  resolution?: string;
  creationDate?: string;
  updateDate?: string;
}

export interface SonarCondition {
  status: string;
  metricKey: string;
  comparator?: string;
  errorThreshold?: string;
  actualValue?: string;
}

export interface SonarQualityGate {
  status: string;
  conditions: SonarCondition[];
  ignoredConditions?: boolean;
}

export interface SonarAnalysis {
  key: string;
  date: string;
  revision?: string;
  projectVersion?: string;
  buildVersion?: string;
}

export interface PullRequestGateResult {
  passed: boolean;
  status: string;
  conditions: SonarCondition[];
  revisionMatchesHead: boolean;
  checkRunPassed: boolean;
  polls: number;
  waitedSeconds: number;
  timedOut: boolean;
}

export interface HeadCheckStatus {
  found: boolean;
  completed: boolean;
  passed: boolean;
}

interface SonarClientOptions {
  hostUrl: string;
  organization: string;
  projectKey: string;
  token: string;
  dryRun?: boolean;
}

interface IssueSearchResponse {
  issues?: Array<{
    key: string;
    rule: string;
    severity: string;
    type: string;
    component: string;
    line?: number;
    message: string;
    status: string;
    resolution?: string;
    creationDate?: string;
    updateDate?: string;
  }>;
}

interface HotspotSearchResponse {
  hotspots?: Array<{
    key: string;
    ruleKey: string;
    component: string;
    line?: number;
    message: string;
    status: string;
    vulnerabilityProbability?: string;
    creationDate?: string;
    updateDate?: string;
  }>;
}

interface ProjectStatusResponse {
  projectStatus?: SonarQualityGate;
}

interface AnalysesSearchResponse {
  analyses?: Array<{
    key: string;
    date: string;
    revision?: string;
    projectVersion?: string;
    buildVersion?: string;
  }>;
}

function normalizeComponent(component: string): string {
  const separator = component.indexOf(":");
  return separator >= 0 ? component.slice(separator + 1) : component;
}

function compactBody(text: string): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  return normalized.length > 500 ? `${normalized.slice(0, 500)}…` : normalized;
}

export class SonarClient {
  private readonly hostUrl: string;
  private readonly organization: string;
  readonly projectKey: string;
  private readonly token: string;
  private readonly dryRun: boolean;

  constructor(options: SonarClientOptions) {
    let hostUrl = options.hostUrl;
    while (hostUrl.endsWith("/")) hostUrl = hostUrl.slice(0, -1);
    this.hostUrl = hostUrl;
    this.organization = options.organization;
    this.projectKey = options.projectKey;
    this.token = options.token;
    this.dryRun = options.dryRun === true;
  }

  static fromConfig(config: CrewConfig): SonarClient {
    return new SonarClient({
      hostUrl: config.sonar.hostUrl,
      organization: config.sonar.organization,
      projectKey: config.sonar.projectKey,
      token: config.sonar.token,
      dryRun: config.shift.dryRun,
    });
  }

  private async rawRequest(method: string, endpoint: string, options: { query?: Record<string, string | number | undefined>; form?: Record<string, string> } = {}): Promise<{ status: number; text: string }> {
    const url = new URL(`${this.hostUrl}${endpoint}`);
    for (const [key, value] of Object.entries(options.query ?? {})) {
      if (value !== undefined) url.searchParams.set(key, String(value));
    }
    const headers: Record<string, string> = {
      Accept: "application/json",
      Authorization: `Bearer ${this.token}`,
    };
    let body: string | undefined;
    if (options.form) {
      headers["Content-Type"] = "application/x-www-form-urlencoded";
      body = new URLSearchParams(options.form).toString();
    }
    let lastError: unknown;
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      try {
        const init: RequestInit = {
          method,
          headers,
          signal: AbortSignal.timeout(30_000),
          ...(body !== undefined ? { body } : {}),
        };
        const response = await fetch(url, init);
        const text = await response.text();
        if ((response.status === 429 || response.status >= 500) && attempt < 3) {
          await sleep(1_000 * attempt);
          continue;
        }
        return { status: response.status, text };
      } catch (error) {
        lastError = error;
        if (attempt < 3) {
          await sleep(1_000 * attempt);
          continue;
        }
      }
    }
    throw new Error(`SonarQube Cloud ${method} ${endpoint} failed: ${errText(lastError)}`);
  }

  private async jsonRequest<T>(method: string, endpoint: string, options: { query?: Record<string, string | number | undefined>; form?: Record<string, string> } = {}): Promise<T> {
    const { status, text } = await this.rawRequest(method, endpoint, options);
    if (status < 200 || status >= 300) {
      throw new Error(`SonarQube Cloud ${method} ${endpoint} returned HTTP ${status}: ${compactBody(text)}`);
    }
    if (text.trim().length === 0) return {} as T;
    return JSON.parse(text) as T;
  }

  async listOpenIssues(): Promise<SonarFinding[]> {
    const response = await this.jsonRequest<IssueSearchResponse>("GET", "/api/issues/search", {
      query: {
        componentKeys: this.projectKey,
        resolved: "false",
        ps: 100,
        types: "CODE_SMELL,BUG,VULNERABILITY",
        organization: this.organization,
      },
    });
    return (response.issues ?? []).map((issue) => ({
      key: issue.key,
      kind: "issue",
      rule: issue.rule,
      severity: issue.severity,
      type: issue.type,
      component: issue.component,
      file: normalizeComponent(issue.component),
      ...(issue.line !== undefined ? { line: issue.line } : {}),
      message: issue.message,
      status: issue.status,
      ...(issue.resolution !== undefined ? { resolution: issue.resolution } : {}),
      ...(issue.creationDate !== undefined ? { creationDate: issue.creationDate } : {}),
      ...(issue.updateDate !== undefined ? { updateDate: issue.updateDate } : {}),
    }));
  }

  async listOpenHotspots(): Promise<SonarFinding[]> {
    const response = await this.jsonRequest<HotspotSearchResponse>("GET", "/api/hotspots/search", {
      query: {
        projectKey: this.projectKey,
        status: "TO_REVIEW",
        ps: 100,
      },
    });
    return (response.hotspots ?? []).map((hotspot) => ({
      key: hotspot.key,
      kind: "hotspot",
      rule: hotspot.ruleKey,
      severity: hotspot.vulnerabilityProbability ?? "MEDIUM",
      type: "SECURITY_HOTSPOT",
      component: hotspot.component,
      file: normalizeComponent(hotspot.component),
      ...(hotspot.line !== undefined ? { line: hotspot.line } : {}),
      message: hotspot.message,
      status: hotspot.status,
      ...(hotspot.creationDate !== undefined ? { creationDate: hotspot.creationDate } : {}),
      ...(hotspot.updateDate !== undefined ? { updateDate: hotspot.updateDate } : {}),
    }));
  }

  async listAllOpenFindings(): Promise<SonarFinding[]> {
    const [issues, hotspots] = await Promise.all([this.listOpenIssues(), this.listOpenHotspots()]);
    return [...issues, ...hotspots];
  }

  async listPullRequestIssues(pullRequest: number): Promise<SonarFinding[]> {
    const response = await this.jsonRequest<IssueSearchResponse>("GET", "/api/issues/search", {
      query: {
        componentKeys: this.projectKey,
        pullRequest,
        resolved: "false",
        ps: 100,
        organization: this.organization,
      },
    });
    return (response.issues ?? []).map((issue) => ({
      key: issue.key,
      kind: "issue",
      rule: issue.rule,
      severity: issue.severity,
      type: issue.type,
      component: issue.component,
      file: normalizeComponent(issue.component),
      ...(issue.line !== undefined ? { line: issue.line } : {}),
      message: issue.message,
      status: issue.status,
      ...(issue.resolution !== undefined ? { resolution: issue.resolution } : {}),
    }));
  }

  async projectStatus(options: { branch?: string; pullRequest?: number }): Promise<SonarQualityGate | null> {
    const response = await this.jsonRequest<ProjectStatusResponse>("GET", "/api/qualitygates/project_status", {
      query: {
        projectKey: this.projectKey,
        ...(options.pullRequest !== undefined ? { pullRequest: options.pullRequest } : {}),
        ...(options.branch !== undefined ? { branch: options.branch } : {}),
      },
    });
    return response.projectStatus ?? null;
  }

  async latestAnalysis(options: { branch?: string; pullRequest?: number } = {}): Promise<SonarAnalysis | null> {
    try {
      const response = await this.jsonRequest<AnalysesSearchResponse>("GET", "/api/project_analyses/search", {
        query: {
          project: this.projectKey,
          ps: 1,
          ...(options.pullRequest !== undefined ? { pullRequest: options.pullRequest } : {}),
          ...(options.branch !== undefined ? { branch: options.branch } : {}),
        },
      });
      const first = response.analyses?.[0];
      if (!first) return null;
      return {
        key: first.key,
        date: first.date,
        ...(first.revision !== undefined ? { revision: first.revision } : {}),
        ...(first.projectVersion !== undefined ? { projectVersion: first.projectVersion } : {}),
        ...(first.buildVersion !== undefined ? { buildVersion: first.buildVersion } : {}),
      };
    } catch {
      return null;
    }
  }

  async waitForPullRequestGate(
    pullRequest: number,
    timeoutSeconds: number,
    pollSeconds: number,
    headCheck: () => Promise<HeadCheckStatus>,
  ): Promise<PullRequestGateResult> {
    const startedAt = Date.now();
    const deadline = startedAt + Math.max(1, timeoutSeconds) * 1000;
    const intervalMs = Math.max(1, pollSeconds) * 1000;
    let polls = 0;
    let lastGate: SonarQualityGate | null = null;
    let lastCheck: HeadCheckStatus = { found: false, completed: false, passed: false };
    for (;;) {
      polls += 1;
      try {
        lastCheck = await headCheck();
      } catch {
        lastCheck = { found: false, completed: false, passed: false };
      }
      let gate: SonarQualityGate | null = null;
      try {
        gate = await this.projectStatus({ pullRequest });
      } catch {
        gate = null;
      }
      if (gate) lastGate = gate;
      const checkKnown = lastCheck.found && lastCheck.completed;
      if (gate !== null && gate.status !== "NONE" && gate.status !== "UNKNOWN" && checkKnown) {
        return {
          passed: lastCheck.passed && gate.status === "OK",
          status: gate.status,
          conditions: gate.conditions ?? [],
          revisionMatchesHead: lastCheck.found,
          checkRunPassed: lastCheck.passed,
          polls,
          waitedSeconds: Math.round((Date.now() - startedAt) / 1000),
          timedOut: false,
        };
      }
      if (lastCheck.found && lastCheck.completed && !lastCheck.passed && gate === null) {
        return {
          passed: false,
          status: "CHECK_FAILED",
          conditions: [],
          revisionMatchesHead: true,
          checkRunPassed: false,
          polls,
          waitedSeconds: Math.round((Date.now() - startedAt) / 1000),
          timedOut: false,
        };
      }
      if (Date.now() + intervalMs > deadline) {
        return {
          passed: false,
          status: lastGate?.status ?? "NONE",
          conditions: lastGate?.conditions ?? [],
          revisionMatchesHead: lastCheck.found,
          checkRunPassed: lastCheck.passed,
          polls,
          waitedSeconds: Math.round((Date.now() - startedAt) / 1000),
          timedOut: true,
        };
      }
      await sleep(intervalMs);
    }
  }

  async addComment(issueKey: string, text: string): Promise<void> {
    if (this.dryRun) return;
    await this.jsonRequest("POST", "/api/issues/add_comment", {
      form: { issue: issueKey, text },
    });
  }

  async transitionIssue(issueKey: string, transition: "falsepositive" | "accept" | "reopen"): Promise<void> {
    if (this.dryRun) return;
    await this.jsonRequest("POST", "/api/issues/do_transition", {
      form: { issue: issueKey, transition },
    });
  }

  async reviewHotspot(hotspotKey: string, resolution: "SAFE" | "FIXED" | "ACKNOWLEDGED", comment: string): Promise<void> {
    if (this.dryRun) return;
    await this.jsonRequest("POST", "/api/hotspots/review", {
      form: { hotspot: hotspotKey, status: "REVIEWED", resolution, comment },
    });
  }
}
