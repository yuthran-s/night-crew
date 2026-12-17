import type { CrewConfig } from "./config.js";
import { errText } from "./logger.js";

export interface GitHubPullRequest {
  number: number;
  htmlUrl: string;
  state: string;
  title: string;
  headSha: string;
  merged: boolean;
  mergedAt?: string;
}

interface GitHubClientOptions {
  token: string;
  repository: string;
}

interface GitHubApiPull {
  number: number;
  html_url: string;
  state: string;
  title: string;
  head: { sha: string };
  merged?: boolean;
  merged_at?: string | null;
}

function toPullRequest(pull: GitHubApiPull): GitHubPullRequest {
  return {
    number: pull.number,
    htmlUrl: pull.html_url,
    state: pull.state,
    title: pull.title,
    headSha: pull.head.sha,
    merged: pull.merged === true,
    ...(pull.merged_at ? { mergedAt: pull.merged_at } : {}),
  };
}

export class GitHubClient {
  private readonly token: string;
  private readonly repository: string;

  constructor(options: GitHubClientOptions) {
    this.token = options.token;
    this.repository = options.repository;
  }

  static fromConfig(config: CrewConfig): GitHubClient {
    return new GitHubClient({ token: config.github.token, repository: config.github.repository });
  }

  private async request<T>(method: string, endpoint: string, body?: unknown): Promise<T> {
    const response = await fetch(`https://api.github.com${endpoint}`, {
      method,
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${this.token}`,
        "X-GitHub-Api-Version": "2022-11-28",
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(30_000),
    });
    const text = await response.text();
    if (response.status < 200 || response.status >= 300) {
      throw new Error(`GitHub ${method} ${endpoint} returned HTTP ${response.status}: ${text.slice(0, 500)}`);
    }
    if (text.trim().length === 0) return {} as T;
    return JSON.parse(text) as T;
  }

  async findOpenPullRequest(branch: string): Promise<GitHubPullRequest | null> {
    const [owner] = this.repository.split("/");
    const head = `${owner ?? ""}:${branch}`;
    const response = await this.request<GitHubApiPull[]>(
      "GET",
      `/repos/${this.repository}/pulls?state=open&head=${encodeURIComponent(head)}`,
    );
    const first = response[0];
    return first ? toPullRequest(first) : null;
  }

  async findPullRequestByNumber(prNumber: number): Promise<GitHubPullRequest> {
    const response = await this.request<GitHubApiPull>("GET", `/repos/${this.repository}/pulls/${prNumber}`);
    return toPullRequest(response);
  }

  async createPullRequest(input: {
    branch: string;
    baseBranch: string;
    title: string;
    body: string;
  }): Promise<GitHubPullRequest> {
    const existing = await this.findOpenPullRequest(input.branch);
    if (existing) return existing;
    const response = await this.request<GitHubApiPull>("POST", `/repos/${this.repository}/pulls`, {
      title: input.title,
      body: input.body,
      head: input.branch,
      base: input.baseBranch,
    });
    return toPullRequest(response);
  }

  async addLabels(prNumber: number, labels: string[]): Promise<void> {
    try {
      await this.request("POST", `/repos/${this.repository}/issues/${prNumber}/labels`, { labels });
    } catch {
      // Labels are decorative; never fail the remediation workflow on them.
    }
  }

  async createIssueComment(prNumber: number, body: string): Promise<void> {
    await this.request("POST", `/repos/${this.repository}/issues/${prNumber}/comments`, { body });
  }

  async mergePullRequest(prNumber: number, headSha: string, title: string, message: string): Promise<{ merged: boolean; sha?: string; message: string }> {
    try {
      const response = await this.request<{ merged?: boolean; sha?: string; message?: string }>(
        "PUT",
        `/repos/${this.repository}/pulls/${prNumber}/merge`,
        {
          merge_method: "squash",
          sha: headSha,
          commit_title: title,
          commit_message: message,
        },
      );
      return {
        merged: response.merged === true,
        ...(response.sha ? { sha: response.sha } : {}),
        message: response.message ?? (response.merged ? "merged" : "not merged"),
      };
    } catch (error) {
      return { merged: false, message: errText(error) };
    }
  }
}
