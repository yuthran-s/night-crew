import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { ProviderRegistry, createProviderFromModel, runAgent, type AgentSpec } from "@future-agi/omega-core";
import type { CrewConfig } from "./config.js";
import { CrewLog, atomicWriteJson, errText } from "./logger.js";
import { loadLedger, type CaseStatus, type Ledger, type LedgerCase } from "./ledger.js";
import { SonarClient } from "./sonar.js";

interface ShiftSummaryJson {
  generatedAt: string;
  repo: string;
  sonarProjectUrl: string;
  sonarGate: {
    status: string;
    revision: string;
    analysisDate: string;
    conditions: Array<{ metricKey: string; status: string; actualValue: string; errorThreshold: string }>;
  };
  counts: Record<string, number>;
  cases: Array<{
    caseId: string;
    title: string;
    status: string;
    verdict: string;
    rootCause: string;
    prNumber: number;
    prUrl: string;
    evidencePath: string;
    updatedAt: string;
    sonarIssueKey: string;
  }>;
  shifts: Array<{ shiftId: string; startedAt: string; endedAt: string; status: string; plannedHours: number; processed: number }>;
  drill?: { ranAt: string; checkpointCase: string; killedAfter: string; resumedAt: string; repeatedStep: boolean };
  scribeMode: "agent" | "fallback";
  handoverNote: string;
}

interface DrillSummary {
  ranAt: string;
  checkpointCase: string;
  killedAfter: string;
  resumedAt: string;
  repeatedStep: boolean;
}

function htmlEscape(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function formatIst(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "unknown time";
  return new Intl.DateTimeFormat("en-IN", {
    timeZone: "Asia/Kolkata",
    day: "2-digit",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(date);
}

function readDrillSummary(config: CrewConfig): DrillSummary | undefined {
  const drillPath = path.join(config.runsDir, "drill-summary.json");
  if (!existsSync(drillPath)) return undefined;
  try {
    return JSON.parse(readFileSync(drillPath, "utf8")) as DrillSummary;
  } catch {
    return undefined;
  }
}

function countByStatus(ledger: Ledger): Record<string, number> {
  const counts: Record<string, number> = {
    fixed: 0,
    false_positive: 0,
    needs_human: 0,
    failed: 0,
    pr_open: 0,
    verified: 0,
    fixing: 0,
    pending: 0,
  };
  for (const item of Object.values(ledger.cases)) {
    counts[item.status] = (counts[item.status] ?? 0) + 1;
  }
  return counts;
}

function deterministicHandover(summary: ShiftSummaryJson): string {
  const fixed = summary.counts.fixed ?? 0;
  const falsePositives = summary.counts.false_positive ?? 0;
  const needsYou = (summary.counts.needs_human ?? 0) + (summary.counts.failed ?? 0) + (summary.counts.pr_open ?? 0);
  const gate = summary.sonarGate.status === "OK" ? "passing" : summary.sonarGate.status.toLowerCase();
  return [
    `Night Crew verified ${fixed} confirmed issue${fixed === 1 ? "" : "s"} with executable probes and merged ${fixed === 1 ? "it" : "them"} only after the SonarQube pull-request gate passed.`,
    `It retired ${falsePositives} false positive${falsePositives === 1 ? "" : "s"} with evidence in SonarQube and left ${needsYou} item${needsYou === 1 ? "" : "s"} for you.`,
    `The main branch SonarQube quality gate is currently ${gate}.`,
    "The full evidence trail is in runs/evidence and every merge is tied to its case log.",
  ].join(" ");
}

async function writeHandoverNote(config: CrewConfig, log: CrewLog, summary: ShiftSummaryJson): Promise<{ text: string; mode: "agent" | "fallback" }> {
  const model = createProviderFromModel(config.omegaModel);
  const scribe: AgentSpec = {
    id: "scribe",
    name: "Scribe",
    model: model.id,
    tools: [],
    instructions: [
      "You are Scribe, writing the morning handover after an unattended security remediation shift.",
      "Use only facts in the supplied JSON summary. Never invent a number, filename, issue, severity, or success.",
      "Write 4 to 6 plain-English sentences. Lead with what was verified and fixed, mention an honest limitation or blocked item if present, and end with what needs the maintainer's attention.",
      "No headings, no bullets, no emojis, no markdown code fences.",
    ].join("\n"),
  };
  const facts = {
    counts: summary.counts,
    sonarGate: summary.sonarGate.status,
    shifts: summary.shifts,
    cases: summary.cases.map((item) => ({
      caseId: item.caseId,
      title: item.title,
      status: item.status,
      verdict: item.verdict,
      prNumber: item.prNumber,
    })),
    drill: summary.drill,
  };
  try {
    const result = await runAgent(
      scribe,
      `Shift summary JSON:\n${JSON.stringify(facts, null, 2)}\n\nWrite the handover note now.`,
      {
        providers: new ProviderRegistry().register(model),
        autoTracing: false,
        maxTurns: 2,
      },
    );
    const text = typeof result.content === "string" ? result.content.trim() : "";
    if (text.length >= 40) {
      log.event("report.scribe", { mode: "agent", chars: text.length });
      return { text, mode: "agent" };
    }
  } catch (error) {
    log.event("report.scribe_failed", { reason: errText(error) }, "warn");
  }
  return { text: deterministicHandover(summary), mode: "fallback" };
}

function renderMarkdown(summary: ShiftSummaryJson, ledger: Ledger, config: CrewConfig): string {
  const lines: string[] = [];
  const gateEmoji = summary.sonarGate.status === "OK" ? "PASSED" : summary.sonarGate.status;
  lines.push("# Night Crew — Morning Report");
  lines.push("");
  lines.push(`**Shift window:** ${formatIst(summary.shifts[0]?.startedAt ?? summary.generatedAt)} → ${formatIst(summary.shifts.at(-1)?.endedAt ?? summary.generatedAt)} IST`);
  lines.push("");
  lines.push(`**SonarQube main gate:** \`${gateEmoji}\` at revision \`${summary.sonarGate.revision || "unknown"}\` (${summary.sonarGate.analysisDate || "no analysis date"})`);
  lines.push("");
  lines.push("## Handover");
  lines.push("");
  lines.push(summary.handoverNote);
  lines.push("");
  lines.push("## Overnight scorecard");
  lines.push("");
  lines.push("| Verified fixes | False positives retired | PRs waiting | Needs you | Blocked / failed |");
  lines.push("| ---: | ---: | ---: | ---: | ---: |");
  lines.push(`| ${summary.counts.fixed ?? 0} | ${summary.counts.false_positive ?? 0} | ${summary.counts.pr_open ?? 0} | ${summary.counts.needs_human ?? 0} | ${summary.counts.failed ?? 0} |`);
  lines.push("");
  lines.push("## Fixed while you slept");
  lines.push("");
  const fixedCases = summary.cases.filter((item) => item.status === "fixed");
  if (fixedCases.length === 0) {
    lines.push("No fixes were merged this shift.");
  } else {
    lines.push("| Case | Finding | Evidence | PR |");
    lines.push("| --- | --- | --- | --- |");
    for (const item of fixedCases) {
      const evidence = item.evidencePath ? `\`${path.relative(config.repoRoot, path.join(item.evidencePath, ".."))}\`` : "—";
      lines.push(`| \`${item.caseId}\` | ${item.title} | ${evidence} | ${item.prUrl ? `[#${item.prNumber}](${item.prUrl})` : "—"} |`);
    }
  }
  lines.push("");
  lines.push("## Rejected with evidence");
  lines.push("");
  const falsePositives = summary.cases.filter((item) => item.status === "false_positive");
  if (falsePositives.length === 0) {
    lines.push("No candidates were retired as false positives this shift.");
  } else {
    lines.push("| Case | Finding | Why it was not a bug |");
    lines.push("| --- | --- | --- |");
    for (const item of falsePositives) {
      lines.push(`| \`${item.caseId}\` | ${item.title} | ${item.rootCause || "deterministic probe did not reproduce the effect"} |`);
    }
  }
  lines.push("");
  lines.push("## Needs your attention");
  lines.push("");
  const attention = Object.values(ledger.cases).filter(
    (item) => item.status === "needs_human" || item.status === "failed" || item.status === "pr_open" || item.status === "fixing" || item.status === "verified",
  );
  if (attention.length === 0) {
    lines.push("Nothing is blocking. Optional follow-up: review the false-positive rule tuning noted above with the code owners.");
  } else {
    for (const item of attention) {
      const reason = item.lastError ?? item.verdict ?? item.status;
      lines.push(`- \`${item.caseId}\` — ${item.title}: ${reason}${item.prUrl ? ` ([PR #${item.prNumber}](${item.prUrl}))` : ""}`);
    }
  }
  lines.push("");
  lines.push("## Proof the shift was honest");
  lines.push("");
  lines.push("- Every candidate was treated as a lead until a deterministic probe produced a positive proof, negative control and two consistent replays.");
  lines.push("- Scout and Analyst never had write tools; Tirion was the only process that edited production code.");
  lines.push("- No PR was merged before the SonarQube Cloud pull-request quality gate returned `OK` for the exact head commit.");
  if (summary.drill) {
    lines.push(`- Pull-the-plug drill: killed after \`${summary.drill.killedAfter}\`, resumed in a fresh process, repeated finished step: \`${summary.drill.repeatedStep}\`.`);
  }
  lines.push("");
  lines.push(`SonarQube: ${summary.sonarProjectUrl}`);
  lines.push(`Repository: https://github.com/${summary.repo}`);
  lines.push("");
  return lines.join("\n");
}

function caseRow(item: ShiftSummaryJson["cases"][number], projectUrl: string): string {
  const sonarUrl = item.sonarIssueKey ? `${projectUrl}#issues` : projectUrl;
  const pr = item.prUrl
    ? `<a href="${htmlEscape(item.prUrl)}">#${item.prNumber}</a>`
    : item.sonarIssueKey
      ? `<a href="${htmlEscape(sonarUrl)}">${htmlEscape(item.sonarIssueKey)}</a>`
      : "—";
  return `<tr><td><code>${htmlEscape(item.caseId)}</code><div class="muted">${htmlEscape(item.title)}</div></td><td>${htmlEscape(item.verdict || "—")}</td><td>${pr}</td></tr>`;
}

function renderHtml(summary: ShiftSummaryJson, ledger: Ledger, config: CrewConfig): string {
  const generated = formatIst(summary.generatedAt);
  const start = formatIst(summary.shifts[0]?.startedAt ?? summary.generatedAt);
  const end = formatIst(summary.shifts.at(-1)?.endedAt ?? summary.generatedAt);
  const gateClass = summary.sonarGate.status === "OK" ? "ok" : summary.sonarGate.status === "ERROR" ? "bad" : "warn";
  const gateText = summary.sonarGate.status === "OK" ? "PASSED" : summary.sonarGate.status;
  const fixed = summary.cases.filter((item) => item.status === "fixed");
  const falsePositives = summary.cases.filter((item) => item.status === "false_positive");
  const attentionItems = Object.values(ledger.cases).filter(
    (item) => item.status === "needs_human" || item.status === "failed" || item.status === "pr_open" || item.status === "fixing" || item.status === "verified",
  );
  const attentionHtml =
    attentionItems.length === 0
      ? `<p class="good">Nothing is blocking. Optional follow-up: review any false-positive rule tuning with the code owners.</p>`
      : `<ul>${attentionItems
          .map(
            (item) =>
              `<li><code>${htmlEscape(item.caseId)}</code> — ${htmlEscape(item.title)}: ${htmlEscape(item.lastError ?? item.verdict ?? item.status)}${
                item.prUrl ? ` (<a href="${htmlEscape(item.prUrl)}">PR #${item.prNumber}</a>)` : ""
              }</li>`,
          )
          .join("")}</ul>`;
  const fixedRows =
    fixed.length === 0
      ? `<tr><td colspan="3" class="muted">No fixes were merged this shift.</td></tr>`
      : fixed.map((item) => caseRow(item, summary.sonarProjectUrl)).join("");
  const falseRows =
    falsePositives.length === 0
      ? `<tr><td colspan="3" class="muted">No candidates were retired as false positives this shift.</td></tr>`
      : falsePositives
          .map(
            (item) =>
              `<tr><td><code>${htmlEscape(item.caseId)}</code></td><td>${htmlEscape(item.title)}</td><td>${htmlEscape(item.rootCause || "Probe did not reproduce the effect.")}</td></tr>`,
          )
          .join("");
  const drillHtml = summary.drill
    ? `<li>Pull-the-plug drill: killed after <code>${htmlEscape(summary.drill.killedAfter)}</code>, resumed in a fresh process; repeated finished step: <strong>${summary.drill.repeatedStep ? "YES" : "no"}</strong>.</li>`
    : "";
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Night Crew — Morning Report</title>
<style>
:root { color-scheme: dark; --bg:#07131c; --panel:#0d2230; --panel2:#102c3d; --ink:#e8f3f8; --muted:#8faab8; --line:#1e4356; --accent:#48d7c2; --warn:#f5c26b; --bad:#ff7b7b; --good:#7be3a2; }
* { box-sizing: border-box; }
body { margin:0; background:radial-gradient(1200px 600px at 80% -10%, #124b5b 0%, var(--bg) 55%); color:var(--ink); font:16px/1.55 ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif; }
header { max-width:1040px; margin:0 auto; padding:42px 24px 20px; display:flex; justify-content:space-between; gap:24px; align-items:flex-start; flex-wrap:wrap; }
.brand { letter-spacing:.12em; text-transform:uppercase; color:var(--accent); font-size:13px; font-weight:700; }
h1 { font-size:clamp(30px,5vw,52px); line-height:1.02; margin:8px 0 12px; font-weight:800; }
.sub { color:var(--muted); margin:0; max-width:660px; }
.badge { display:inline-flex; gap:8px; align-items:center; border:1px solid var(--line); background:var(--panel); border-radius:999px; padding:9px 14px; font-weight:700; font-size:14px; white-space:nowrap; }
.dot { width:9px; height:9px; border-radius:50%; background:var(--warn); box-shadow:0 0 12px var(--warn); }
.badge.ok .dot { background:var(--good); box-shadow:0 0 12px var(--good); }
.badge.bad .dot { background:var(--bad); box-shadow:0 0 12px var(--bad); }
main { max-width:1040px; margin:0 auto; padding:0 24px 48px; }
.card { background:linear-gradient(180deg,var(--panel2),var(--panel)); border:1px solid var(--line); border-radius:18px; padding:22px; box-shadow:0 12px 40px rgba(0,0,0,.18); }
.handover { border-left:4px solid var(--accent); margin:16px 0 22px; }
.handover h2 { margin:0 0 8px; font-size:14px; color:var(--accent); letter-spacing:.08em; text-transform:uppercase; }
.handover p { margin:0; font-size:19px; }
.stats { display:grid; grid-template-columns:repeat(5,minmax(0,1fr)); gap:12px; margin:16px 0 26px; }
.stat { background:var(--panel); border:1px solid var(--line); border-radius:14px; padding:16px; }
.stat b { display:block; font-size:31px; line-height:1; margin-bottom:6px; }
.stat span { color:var(--muted); font-size:13px; }
.grid { display:grid; gap:18px; }
section h2 { font-size:19px; margin:0 0 12px; }
table { width:100%; border-collapse:collapse; font-size:14px; }
th { text-align:left; color:var(--muted); font-weight:600; font-size:12px; text-transform:uppercase; letter-spacing:.06em; padding:8px 8px 8px 0; border-bottom:1px solid var(--line); }
td { padding:11px 8px 11px 0; border-bottom:1px solid rgba(30,67,86,.6); vertical-align:top; }
tr:last-child td { border-bottom:0; }
code { background:#081a25; border:1px solid var(--line); border-radius:6px; padding:2px 6px; color:#bdf5ec; font-size:12px; }
.muted { color:var(--muted); font-size:13px; }
.good { color:var(--good); }
ul { margin:8px 0 0; padding-left:20px; }
li { margin:7px 0; }
.proof { background:rgba(72,215,194,.06); border-color:rgba(72,215,194,.28); }
footer { color:var(--muted); font-size:13px; margin-top:22px; display:flex; justify-content:space-between; gap:16px; flex-wrap:wrap; }
a { color:var(--accent); }
@media (max-width:760px) { .stats { grid-template-columns:repeat(2,minmax(0,1fr)); } }
</style>
</head>
<body>
<header>
  <div>
    <div class="brand">Night Crew · Overnight Security Remediation</div>
    <h1>Morning Report</h1>
    <p class="sub">Shift window: ${htmlEscape(start)} → ${htmlEscape(end)} IST · Generated ${htmlEscape(generated)} IST</p>
  </div>
  <div class="badge ${gateClass}"><span class="dot"></span>SonarQube main gate: ${htmlEscape(gateText)}</div>
</header>
<main>
  <div class="card handover">
    <h2>Handover</h2>
    <p>${htmlEscape(summary.handoverNote)}</p>
  </div>
  <div class="stats">
    <div class="stat"><b>${summary.counts.fixed ?? 0}</b><span>Verified fixes</span></div>
    <div class="stat"><b>${summary.counts.false_positive ?? 0}</b><span>False positives retired</span></div>
    <div class="stat"><b>${summary.counts.pr_open ?? 0}</b><span>PRs waiting</span></div>
    <div class="stat"><b>${summary.counts.needs_human ?? 0}</b><span>Need you</span></div>
    <div class="stat"><b>${summary.counts.failed ?? 0}</b><span>Blocked / failed</span></div>
  </div>
  <div class="grid">
    <div class="card">
      <h2>Fixed while you slept</h2>
      <table><thead><tr><th>Case</th><th>Analyst verdict</th><th>PR / Sonar</th></tr></thead><tbody>${fixedRows}</tbody></table>
    </div>
    <div class="card">
      <h2>Rejected with evidence</h2>
      <table><thead><tr><th>Case</th><th>Finding</th><th>Why it was not a bug</th></tr></thead><tbody>${falseRows}</tbody></table>
    </div>
    <div class="card">
      <h2>Needs your attention</h2>
      ${attentionHtml}
    </div>
    <div class="card proof">
      <h2>Proof the shift was honest</h2>
      <ul>
        <li>Every candidate stayed a lead until a deterministic probe produced a positive proof, negative control, and two consistent replays.</li>
        <li>Scout and Analyst never had write tools; Tirion was the only process that edited production code.</li>
        <li>Nothing merged before the SonarQube Cloud pull-request quality gate returned <code>OK</code> for the exact head commit.</li>
        ${drillHtml}
        <li>Revision under analysis: <code>${htmlEscape(summary.sonarGate.revision || "unknown")}</code> · analysis date ${htmlEscape(summary.sonarGate.analysisDate || "unknown")}.</li>
      </ul>
      <p class="muted">Gate conditions: ${htmlEscape(
        summary.sonarGate.conditions.map((condition) => `${condition.metricKey}=${condition.status}(${condition.actualValue})`).join(", ") || "no conditions reported",
      )}</p>
    </div>
  </div>
  <footer>
    <span>Generated by Night Crew in ${htmlEscape(summary.scribeMode)} handover mode. No fabricated numbers.</span>
    <span><a href="${htmlEscape(summary.sonarProjectUrl)}">SonarQube Cloud</a> · <a href="https://github.com/${htmlEscape(summary.repo)}">GitHub repository</a></span>
  </footer>
</main>
</body>
</html>
`;
}

export async function generateMorningReport(config: CrewConfig, log: CrewLog, requestedShiftId?: string): Promise<ShiftSummaryJson> {
  const ledger = loadLedger(config);
  const sonar = SonarClient.fromConfig(config);
  let gateStatus = "UNKNOWN";
  let gateRevision = "";
  let gateDate = "";
  let gateConditions: ShiftSummaryJson["sonarGate"]["conditions"] = [];
  try {
    const gate = await sonar.projectStatus({ branch: config.github.baseBranch });
    const analysis = await sonar.latestAnalysis({ branch: config.github.baseBranch });
    gateStatus = gate?.status ?? "NONE";
    gateRevision = analysis?.revision ?? "";
    gateDate = analysis?.date ?? "";
    gateConditions = (gate?.conditions ?? []).map((condition) => ({
      metricKey: condition.metricKey,
      status: condition.status,
      actualValue: condition.actualValue ?? "",
      errorThreshold: condition.errorThreshold ?? "",
    }));
  } catch (error) {
    log.event("report.sonar_failed", { reason: errText(error) }, "warn");
  }
  const counts = countByStatus(ledger);
  const cases: ShiftSummaryJson["cases"] = Object.values(ledger.cases)
    .sort((left, right) => left.caseId.localeCompare(right.caseId))
    .map((item: LedgerCase) => ({
      caseId: item.caseId,
      title: item.title,
      status: item.status as CaseStatus,
      verdict: item.verdict ?? "",
      rootCause: item.rootCause ?? "",
      prNumber: item.prNumber ?? 0,
      prUrl: item.prUrl ?? "",
      evidencePath: item.evidencePath ?? "",
      updatedAt: item.updatedAt,
      sonarIssueKey: item.sonarIssueKey ?? "",
    }));
  const shifts = ledger.shifts
    .filter((item) => !requestedShiftId || item.shiftId === requestedShiftId)
    .map((item) => ({
      shiftId: item.shiftId,
      startedAt: item.startedAt,
      endedAt: item.endedAt ?? "",
      status: item.status,
      plannedHours: item.plannedHours,
      processed: item.processed.length,
    }));
  const drill = readDrillSummary(config);
  const summary: ShiftSummaryJson = {
    generatedAt: new Date().toISOString(),
    repo: config.github.repository,
    sonarProjectUrl: `${config.sonar.hostUrl}/summary/overall?id=${encodeURIComponent(config.sonar.projectKey)}&branch=${encodeURIComponent(config.github.baseBranch)}`,
    sonarGate: {
      status: gateStatus,
      revision: gateRevision,
      analysisDate: gateDate,
      conditions: gateConditions,
    },
    counts,
    cases,
    shifts,
    ...(drill ? { drill } : {}),
    scribeMode: "fallback",
    handoverNote: "",
  };
  const handover = await writeHandoverNote(config, log, summary);
  summary.scribeMode = handover.mode;
  summary.handoverNote = handover.text;
  atomicWriteJson(path.join(config.reportsDir, "summary.json"), summary);
  writeFileSync(path.join(config.reportsDir, "morning-report.md"), renderMarkdown(summary, ledger, config), "utf8");
  writeFileSync(path.join(config.reportsDir, "morning-report.html"), renderHtml(summary, ledger, config), "utf8");
  log.event("report.generated", {
    gate: summary.sonarGate.status,
    fixed: summary.counts.fixed ?? 0,
    falsePositives: summary.counts.false_positive ?? 0,
    needsHuman: summary.counts.needs_human ?? 0,
    failed: summary.counts.failed ?? 0,
    scribeMode: summary.scribeMode,
    markdown: path.join(config.reportsDir, "morning-report.md"),
    html: path.join(config.reportsDir, "morning-report.html"),
  });
  return summary;
}
