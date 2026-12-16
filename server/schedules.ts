import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { execCommand } from "@getpaseo/plugin/server";
import type {
  FindingSeverity,
  NotifyPolicy,
  ScheduleFinding,
  ScheduleKind,
  ScheduleRecord,
  ScheduleReport,
  ScheduleTier,
  ScheduleVerdict,
} from "../shared/contracts";
import { normalizeAuditPath } from "./audit";
import { fingerprint, type Seen } from "./governance";

export interface RawScheduleRun {
  id: string;
  scheduledFor?: string | null;
  startedAt?: string | null;
  endedAt?: string | null;
  status: string;
  agentId?: string | null;
  workspaceId?: string | null;
  output?: string | null;
  error?: string | null;
}

export interface RawScheduleDetail {
  id: string;
  name?: string | null;
  prompt?: string | null;
  cadence?: {
    type?: string;
    expression?: string;
    timezone?: string;
  } | null;
  target?: {
    type?: string;
    config?: {
      provider?: string;
      model?: string;
      cwd?: string;
      modeId?: string;
      thinkingOptionId?: string;
    };
  } | null;
  status?: string;
  nextRunAt?: string | null;
  lastRunAt?: string | null;
  runs?: RawScheduleRun[];
}

function normPath(p: string) {
  return p.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

export function isIssueVerdict(v: ScheduleVerdict) {
  return v === "CRITICAL" || v === "WARNING" || v === "WATCH" || v === "FAILED";
}

/** Verdicts serious enough to interrupt the Chief's session. WARNING/WATCH stay in the user's Hub Inbox. */
export function isUrgentVerdict(v: ScheduleVerdict) {
  return v === "CRITICAL" || v === "FAILED";
}

export function shouldNotifyChief(
  policy: NotifyPolicy,
  verdict: ScheduleVerdict,
  findings?: { severity?: string; status?: string }[],
) {
  if (policy === "off") return false;
  if (policy === "always") return true;
  if (isUrgentVerdict(verdict)) return true;
  return Boolean(
    findings?.some((f) => f.severity === "critical" && f.status !== "dismissed"),
  );
}

export const RUN_FAILED_TITLE = "定时任务运行失败";
const RUN_FAILED_KEY = fingerprint({ category: "ops", title: RUN_FAILED_TITLE });

/** Closes an open run-failure ledger entry once a later run succeeds, so future failures count as reopened. */
export function resolveRunFailure(seen: Seen | undefined, now: string): Seen | undefined {
  const entry = seen?.[RUN_FAILED_KEY];
  if (!entry || entry.status === "closed" || entry.status === "dismissed") return seen;
  return {
    ...seen,
    [RUN_FAILED_KEY]: {
      ...entry,
      title: entry.title ?? RUN_FAILED_TITLE,
      category: entry.category ?? "ops",
      status: "closed",
      evidence: "后续定时运行已恢复成功",
      closedAtUtc: now,
    },
  };
}

export function formatScheduleAlert(opts: {
  name: string;
  tier?: ScheduleTier;
  kind?: ScheduleKind;
  verdict: string;
  summary: string;
  findings: ScheduleFinding[];
  reportPath: string | null;
  error: string | null;
}) {
  // One kind of patrol: the tier split was never used and is ignored.
  const header =
    opts.kind === "job"
      ? `⏰ [定时任务汇报] ${opts.name} · ${opts.verdict}`
      : `⏰ [定时巡检汇报] ${opts.name} · ${opts.verdict}`;
  const maxFindings = 5;
  const footer =
    "以上为巡检原文。请核实后用人话向用户说明；标注为已连续多轮的问题，要么处理，要么请用户明确接受。";
  const lines = [
    header,
    opts.summary ? `摘要：${opts.summary}` : "",
    opts.error ? `错误：${opts.error}` : "",
    ...opts.findings.slice(0, maxFindings).map((f, i) => {
      // "New" is the plugin's ledger speaking, not the reporter's wording.
      const age = f.reopened
        ? "曾关闭后复发"
        : f.repeat
          ? `已连续第 ${f.repeat + 1} 轮`
          : "新";
      const parts = [`[${f.severity}/${f.category}·${age}] ${f.title}`];
      if (f.detail) parts.push(f.detail);
      if (f.suggestion) parts.push(`建议：${f.suggestion}`);
      return `${i + 1}. ${parts.join(" — ")}`;
    }),
    opts.reportPath ? `报告路径：${opts.reportPath}` : "",
    footer,
  ].filter(Boolean);
  return lines.join("\n");
}

function stripMarkdown(s: string) {
  return s
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/[*`]+/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function inferSeverity(text: string): FindingSeverity {
  if (
    /(P0|红灯|阻断|断裂|崩溃|PREMISE_ALERT|ACTION REQUIRED|OOM|DOWN|CRITICAL|严重)/i.test(
      text,
    )
  )
    return "critical";
  if (/(P1|P2|告警|警告|异常|失败|失真|漂移|超|空壳|EMPTY_SHELL|WATCH|REJECT|BLOCK|叫停|止损|证伪|待处理|漏录|超时)/i.test(text))
    return "warning";
  return "info";
}

function inferCategory(text: string): string {
  if (/(策略|假设|证伪|样本|实验|模型|指标|回测|评估)/i.test(text))
    return "strategy";
  if (/(Parquet|数据库|分区|数据湖|同步|回填|ETL|schema|迁移|一致性)/i.test(text))
    return "data";
  if (/(dev|prod|staging|备份|监控|OOM|服务|归档|磁盘|延迟|轮询|429|500|docker|systemd|backup|ci)/i.test(text))
    return "ops";
  return "general";
}

function splitTitleDetail(cleaned: string): { title: string; detail: string } {
  const m = cleaned.match(/^([^：:]{4,64})[：:]\s*(.+)$/);
  if (m) {
    return {
      title: m[1].trim(),
      detail: m[2].length > 260 ? m[2].slice(0, 257) + "…" : m[2].trim(),
    };
  }
  return cleaned.length > 90
    ? {
        title: cleaned.slice(0, 87) + "…",
        detail: cleaned.length > 260 ? cleaned.slice(0, 257) + "…" : cleaned,
      }
    : { title: cleaned, detail: "" };
}

export function parseScheduleOutput(
  output: string,
  root: string,
): {
  verdict: ScheduleVerdict;
  summary: string;
  findings: ScheduleFinding[];
  reportPath: string | null;
} {
  const text = output || "";
  let verdict: ScheduleVerdict = "UNKNOWN";
  if (/PREMISE_ALERT|ACTION REQUIRED|🔴\s*CRITICAL/i.test(text)) {
    verdict = "CRITICAL";
  } else if (/DRIFT_WARNING/i.test(text)) {
    verdict = "WARNING";
  } else if (/\bWATCH\b|🟡\s*WATCH/i.test(text)) {
    verdict = "WATCH";
  } else if (/NO_MATERIAL_CHANGE/i.test(text)) {
    verdict = "NO_MATERIAL_CHANGE";
  } else if (/HEALTHY|ALIGNED|🟢/i.test(text)) {
    verdict = "HEALTHY";
  }

  // Extract first local markdown report path from file:/// links or relative data/docs paths
  let reportPath: string | null = null;
  const fileLink = text.match(/file:\/\/\/([^)\s"'`]+\.md)/i);
  if (fileLink) {
    const raw = decodeURIComponent(fileLink[1]).replace(/^\/([a-z]:\/)/i, "$1");
    reportPath = normalizeAuditPath(root, raw);
  } else {
    const relLink = text.match(
      /(?:data|docs)\/[A-Za-z0-9_./-]+\.md/i,
    );
    if (relLink) reportPath = normalizeAuditPath(root, relLink[0]);
  }

  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  const findings: ScheduleFinding[] = [];
  const seen = new Set<string>();
  const addFinding = (raw: string) => {
    const cleaned = stripMarkdown(raw)
      .replace(/^[-•*]\s*/, "")
      .replace(/^\d+\.\s*/, "")
      .trim();
    if (cleaned.length < 12) return;
    if (/[:：]$/.test(cleaned)) return;
    if (/^(详细报告|最新快照|巡检台账|产物|状态)[:：]/.test(cleaned)) return;
    const { title, detail } = splitTitleDetail(cleaned);
    if (seen.has(title)) return;
    seen.add(title);
    findings.push({
      id: `parsed-${findings.length + 1}`,
      severity: inferSeverity(cleaned),
      category: inferCategory(cleaned),
      title,
      detail,
      suggestion: "",
      status: "open",
    });
  };

  // Pass 1: high-signal lines
  for (const l of lines) {
    if (findings.length >= 6) break;
    if (
      /^([-*•]|\d+\.)\s+/.test(l) &&
      /(P0|P1|红灯|红线|阻断|告警|异常|失败|失真|断裂|漂移|超|空壳|EMPTY_SHELL|REJECT|BLOCK|叫停|止损|证伪|待处理|漏录|超时|崩溃)/i.test(
        l,
      )
    ) {
      addFinding(l);
    }
  }

  // Pass 2: fallback to numbered bullets if pass 1 found few items
  if (findings.length < 3) {
    for (const l of lines) {
      if (findings.length >= 5) break;
      if (/^\d+\.\s+/.test(l)) addFinding(l);
    }
  }

  let summary = "";
  for (const l of lines) {
    if (l.startsWith("#")) continue;
    const c = stripMarkdown(l);
    if (c.length >= 10) {
      summary = c.length > 180 ? c.slice(0, 177) + "…" : c;
      break;
    }
  }
  if (!summary && findings.length) summary = findings[0].title;

  return { verdict, summary, findings, reportPath };
}

function resolveWindowsDirectPaseo(): {
  command: string;
  prefixArgs: string[];
  env: Record<string, string>;
} | null {
  if (process.platform !== "win32") return null;
  const candidates = [
    process.env.PASEO_CLI,
    "C:\\Program Files\\Paseo\\resources\\bin\\paseo.cmd",
  ].filter(Boolean) as string[];
  for (const cmdPath of candidates) {
    if (!existsSync(cmdPath)) continue;
    let binDir = dirname(cmdPath);
    if (!existsSync(join(binDir, "..", "..", "Paseo.exe"))) {
      // Wrapper shim pointing to BUNDLED_CLI
      try {
        const text = readFileSync(cmdPath, "utf8");
        const m = text.match(/BUNDLED_CLI=([^"\r\n]+)/i);
        if (m && existsSync(m[1])) binDir = dirname(m[1]);
      } catch {
        continue;
      }
    }
    const resourcesDir = resolve(binDir, "..");
    const appExe = resolve(resourcesDir, "..", "Paseo.exe");
    const runner = join(
      resourcesDir,
      "app.asar.unpacked",
      "dist",
      "daemon",
      "node-entrypoint-runner.js",
    );
    const cliEntry = join(
      resourcesDir,
      "app.asar",
      "node_modules",
      "@getpaseo",
      "cli",
      "dist",
      "index.js",
    );
    if (existsSync(appExe) && existsSync(runner)) {
      return {
        command: appExe,
        prefixArgs: [
          "--disable-warning=DEP0040",
          runner,
          "node-script",
          cliEntry,
        ],
        env: {
          ELECTRON_RUN_AS_NODE: "1",
          PASEO_NODE_ENV: "production",
        },
      };
    }
  }
  return null;
}

async function runPaseoCli(
  args: string[],
  home: string,
  timeout = 15000,
): Promise<string> {
  const fullArgs = [...args, "--home", home];
  const direct = resolveWindowsDirectPaseo();
  const res = direct
    ? await execCommand(direct.command, [...direct.prefixArgs, ...fullArgs], {
        timeout,
        env: { ...process.env, ...direct.env },
      })
    : await execCommand("paseo", fullArgs, { timeout });
  return res.stdout;
}

export async function fetchAllSchedules(
  home: string,
): Promise<RawScheduleDetail[]> {
  const lsRaw = await runPaseoCli(["schedule", "ls", "--json"], home);
  const items = JSON.parse(lsRaw) as Array<{ id: string }>;
  if (!Array.isArray(items) || !items.length) return [];
  const results: RawScheduleDetail[] = [];
  for (const item of items) {
    if (!item?.id) continue;
    try {
      const raw = await runPaseoCli(
        ["schedule", "inspect", item.id, "--json"],
        home,
      );
      results.push(JSON.parse(raw) as RawScheduleDetail);
    } catch (e) {
      console.warn("Control Tower schedule inspect", item.id, e);
    }
  }
  return results;
}

export function filterSchedulesForRoot(
  details: RawScheduleDetail[],
  root: string,
): RawScheduleDetail[] {
  if (!root) return [];
  const targetRoot = normPath(root);
  return details.filter((detail) => {
    const cwd = detail.target?.config?.cwd;
    if (!cwd) return false;
    const normCwd = normPath(cwd);
    return normCwd === targetRoot || normCwd.startsWith(targetRoot + "/");
  });
}

export async function fetchProjectSchedules(
  root: string,
  home: string,
): Promise<RawScheduleDetail[]> {
  if (!root) return [];
  return filterSchedulesForRoot(await fetchAllSchedules(home), root);
}

export function mergeScheduleRecord(
  detail: RawScheduleDetail,
  existing: ScheduleRecord | undefined,
  root: string,
): ScheduleRecord {
  const cfg = detail.target?.config;
  const provider = cfg?.provider
    ? cfg.model
      ? `${cfg.provider}/${cfg.model}`
      : cfg.provider
    : "";
  const latestRun = detail.runs?.length
    ? detail.runs[detail.runs.length - 1]
    : null;

  let lastReport: ScheduleReport | null = existing?.lastReport ?? null;
  if (latestRun) {
    const isSameRun = existing?.lastReport?.runId === latestRun.id;
    // Preserve structured tool-submitted report or user-edited findings for the same run
    if (isSameRun && existing?.lastReport) {
      lastReport = {
        ...existing.lastReport,
        status: latestRun.status,
        startedAtUtc: latestRun.startedAt ?? existing.lastReport.startedAtUtc,
        endedAtUtc: latestRun.endedAt ?? existing.lastReport.endedAtUtc,
        error: latestRun.error ?? existing.lastReport.error,
      };
    } else if (latestRun.status === "failed") {
      const errMsg = latestRun.error || "定时任务执行失败（无详细错误）";
      lastReport = {
        runId: latestRun.id,
        agentId: latestRun.agentId ?? null,
        status: "failed",
        startedAtUtc: latestRun.startedAt ?? null,
        endedAtUtc: latestRun.endedAt ?? null,
        verdict: "FAILED",
        summary: errMsg,
        findings: [
          {
            id: "run-failed",
            severity: "critical",
            category: "ops",
            title: RUN_FAILED_TITLE,
            detail: errMsg,
            suggestion: "点击「查看巡检会话」确认失败原因，或点击「立即运行」重试。",
            status: "open",
          },
        ],
        reportPath: null,
        error: errMsg,
        source: "parsed",
        acked: false,
      };
    } else if (latestRun.output) {
      const parsed = parseScheduleOutput(latestRun.output, root);
      lastReport = {
        runId: latestRun.id,
        agentId: latestRun.agentId ?? null,
        status: latestRun.status,
        startedAtUtc: latestRun.startedAt ?? null,
        endedAtUtc: latestRun.endedAt ?? null,
        verdict: parsed.verdict,
        summary: parsed.summary,
        findings: parsed.findings,
        reportPath: parsed.reportPath,
        error: null,
        source: "parsed",
        acked: false,
      };
    } else {
      lastReport = {
        runId: latestRun.id,
        agentId: latestRun.agentId ?? null,
        status: latestRun.status,
        startedAtUtc: latestRun.startedAt ?? null,
        endedAtUtc: latestRun.endedAt ?? null,
        verdict: "UNKNOWN",
        summary: "",
        findings: [],
        reportPath: null,
        error: latestRun.error ?? null,
        source: "parsed",
        acked: false,
      };
    }
  }

  return {
    scheduleId: detail.id,
    name: detail.name || detail.id,
    tier: existing?.tier ?? "liveness",
    kind: existing?.kind ?? "patrol",
    cron: detail.cadence?.expression || "",
    timezone: detail.cadence?.timezone || "Asia/Shanghai",
    provider,
    status: detail.status === "paused" ? "paused" : "active",
    prompt: detail.prompt || "",
    nextRunAtUtc: detail.nextRunAt ?? null,
    lastRunAtUtc: detail.lastRunAt ?? null,
    notifyPolicy: existing?.notifyPolicy ?? "on_issue",
    lastNotifiedRunId: existing?.lastNotifiedRunId ?? null,
    lastReport,
  };
}

export async function cliCreateSchedule(
  home: string,
  opts: {
    name: string;
    cron: string;
    timezone: string;
    cwd: string;
    provider?: string;
    prompt: string;
  },
): Promise<string> {
  const args = [
    "schedule",
    "create",
    "--name",
    opts.name,
    "--cron",
    opts.cron,
    "--timezone",
    opts.timezone,
    "--cwd",
    opts.cwd,
    ...(opts.provider ? ["--provider", opts.provider] : []),
    "--json",
    opts.prompt,
  ];
  const out = await runPaseoCli(args, home);
  const parsed = JSON.parse(out) as { id?: string; schedule?: { id?: string } };
  const id = parsed.id ?? parsed.schedule?.id;
  if (!id) throw Error("创建定时计划失败：未返回计划 ID");
  return id;
}

export async function cliUpdateSchedule(
  home: string,
  opts: {
    scheduleId: string;
    name?: string;
    cron?: string;
    timezone?: string;
    provider?: string;
    prompt?: string;
  },
) {
  const args = ["schedule", "update", opts.scheduleId];
  if (opts.name !== undefined) args.push("--name", opts.name);
  if (opts.cron !== undefined) {
    args.push("--cron", opts.cron);
    if (opts.timezone) args.push("--timezone", opts.timezone);
  }
  if (opts.provider) args.push("--provider", opts.provider);
  if (opts.prompt !== undefined) args.push("--prompt", opts.prompt);
  args.push("--json");
  if (args.length <= 4) return;
  await runPaseoCli(args, home);
}

export async function cliControlSchedule(
  home: string,
  action: "pause" | "resume" | "run_once" | "delete",
  scheduleId: string,
) {
  const cmd = action === "run_once" ? "run-once" : action;
  await runPaseoCli(["schedule", cmd, scheduleId, "--json"], home);
}
