import { randomUUID } from "node:crypto";
import { posix } from "node:path";
import {
  inputs,
  type Action,
  type Config,
  type ScheduleFinding,
  type ScheduleReport,
  type State,
} from "../shared/contracts";
import { isIssueVerdict } from "./schedules";
import {
  assertDispatchAllowed,
  classifyReport,
  dedupeFindings,
  contractOf,
  contractText,
  lockContract,
  recordVerdict,
  setDraft,
} from "./governance";

export function empty(workspaceId: string, defaults: string[] = []): State {
  return {
    workspaceId,
    root: "",
    generation: 1,
    previousChiefAgentId: null,
    handoffNotes: "",
    projectPreferences: "",
    chief: null,
    hypotheses: [],
    workers: [],
    redAlerts: [],
    contracts: [],
    reviewers: [],
    verdicts: [],
    repo: null,
    decisions: [],
    schedules: [],
    auditFiles: [],
    auditPaths: [],
    deniedCommandPatterns: defaults,
  };
}
export function overdue(c: NonNullable<State["chief"]>, now = Date.now()) {
  // Wall-clock age says nothing about how much context a Chief has burned, so it no longer counts.
  void now;
  return c.turns >= c.hardTurns || c.compactCount >= c.maxCompacts;
}
export function crown(
  s: State,
  agentId: string,
  label: string,
  cfg: Config,
  workspaceId?: string,
) {
  if (s.workers.some((w) => w.status === "active" && w.agentId === agentId))
    throw Error("请先关闭该 Worker");
  const { maxAgeHours, warnTurns, hardTurns, maxCompacts } = cfg;
  s.chief = {
    agentId,
    label,
    workspaceId,
    maxAgeHours,
    warnTurns,
    hardTurns,
    maxCompacts,
    boundAtUtc: new Date().toISOString(),
    turns: 0,
    compactCount: 0,
    lastTurn: null,
    handoffRequired: false,
  };
}
function resource(v: string, root: string) {
  const value = v.replace(/\\/g, "/"),
    base = root.replace(/\\/g, "/");
  const absolute = value.startsWith("/") || /^[a-z]:\//i.test(value);
  if (value.split("/").includes("..") || value === ".")
    throw Error("资源名无效");
  return posix
    .normalize(absolute || !base ? value : posix.join(base, value))
    .replace(/\/$/, "")
    .toLowerCase();
}
function overlaps(a: string, b: string) {
  return a === b || a.startsWith(b + "/") || b.startsWith(a + "/");
}
export function apply(
  s: State,
  a: Action,
  cfg: Config,
  meta?: {
    workerWorkspaceId?: string;
    workerStatus?: string | null;
    scheduleId?: string;
    scheduleRunId?: string;
    callerAgentId?: string;
    normalizedReportPath?: string | null;
    callerProvider?: string | null;
    workerProviders?: string[];
    /** Uncommitted paths in the worker's own worktree, or null when not a separate git worktree. */
    worktreeDirty?: number | null;
    worktreeHead?: string | null;
  },
) {
  const now = new Date().toISOString();
  switch (a.op) {
    case "get_status":
    case "sync_schedules":
      return;
    case "prepare_handoff": {
      const d = inputs.prepare_handoff.parse(a.data);
      if (d.notes !== undefined) s.handoffNotes = d.notes;
      return;
    }
    case "crown":
      if (s.chief?.agentId === a.agentId) {
        if (a.workspaceId && !s.chief.workspaceId)
          s.chief.workspaceId = a.workspaceId;
        return;
      }
      if (s.chief) throw Error("该项目已有大管家，请先卸任或换班");
      return crown(s, a.agentId, a.label, cfg, a.workspaceId);
    case "off":
      if (s.chief?.agentId !== a.agentId) throw Error("当前会话不是大管家");
      s.chief = null;
      return;
    case "rules":
      s.deniedCommandPatterns = a.patterns;
      return;
    case "set_audit_paths":
      s.auditPaths = Array.from(new Set(a.paths));
      return;
    case "set_preferences":
      s.projectPreferences = a.preferences.trim();
      return;
    case "register_worker": {
      const d = inputs.register_worker.parse(a.data);
      if (s.chief && (overdue(s.chief) || s.chief.agentId === d.agentId))
        throw Error("大管家身份或水位禁止派单");
      assertDispatchAllowed(s, d.track, cfg);
      const keys = [d.worktree, ...d.leases].map((v) => resource(v, s.root));
      if (keys.some((k) => !k || k === "." || k.split("/").includes("..")))
        throw Error("资源名无效");
      for (const w of s.workers.filter((w) => w.status === "active")) {
        if (w.agentId === d.agentId)
          throw Error(
            `Worker 或资源租约冲突：该会话已登记（workerId=${w.workerId}，租约：${w.leases.join(", ")}），请直接复用，无需重复登记`,
          );
        if (
          [w.worktree, ...w.leases]
            .map((v) => resource(v, s.root))
            .some((k) => keys.some((other) => overlaps(k, other)))
        )
          throw Error(
            `Worker 或资源租约冲突：与在跑 Worker(${w.workerId}，租约：${w.leases.join(", ")}) 的目录或资源重叠`,
          );
      }
      s.workers.push({
        ...d,
        workerId: randomUUID(),
        workspaceId: meta?.workerWorkspaceId,
        status: "active",
        startedAtUtc: now,
        endedAtUtc: null,
        summary: "",
        staleReason: null,
        lastObservedStatus: meta?.workerStatus ?? null,
      });
      return;
    }
    case "close_worker": {
      const d = inputs.close_worker.parse(a.data),
        w = s.workers.find((x) => x.workerId === d.workerId);
      if (!w) throw Error("未知 Worker");
      if (w.status === "active") {
        const dirty = meta?.worktreeDirty ?? 0;
        // A dead session cannot commit any more; its lease must still be releasable.
        const gone = Boolean(w.staleReason);
        if (dirty > 0 && !gone && !d.leaveUncommitted)
          throw Error(
            `Worker 的工作目录还有 ${dirty} 处未提交改动（${w.worktree}）：交付物必须是一个提交。请先在该分支提交，再关闭；确属不需要保留的改动，可传 leaveUncommitted=true 并写明 reason（会在总控台留痕）`,
          );
        if (dirty > 0 && d.leaveUncommitted && !d.reason)
          throw Error("leaveUncommitted 需要同时给出 reason");
        Object.assign(w, {
          status: "closed",
          endedAtUtc: now,
          summary: d.summary,
          staleReason: null,
          deliveredCommit: meta?.worktreeHead ?? null,
          uncommittedAtClose: dirty > 0 ? dirty : null,
          uncommittedReason:
            dirty > 0 ? (d.reason ?? (gone ? "会话已结束，无法提交" : "")) : null,
          repoDirty: null,
        });
      }
      return;
    }
    case "draft_contract": {
      const d = inputs.draft_contract.parse(a.data);
      const { track, note, ...fields } = d;
      setDraft(s, track, fields, meta?.callerAgentId ?? "user", note ?? "");
      return;
    }
    case "edit_contract":
      setDraft(s, a.track, a.fields, "user");
      return;
    case "lock_contract":
      lockContract(s, a.track, now, a.reason ?? "");
      return;
    case "discard_draft": {
      const c = contractOf(s, a.track);
      if (!c) throw Error("未知契约轨道：" + a.track);
      c.draft = null;
      c.draftBy = null;
      c.draftNote = "";
      if (!c.locked) s.contracts = s.contracts.filter((x) => x !== c);
      return;
    }
    case "resume_contract": {
      const c = contractOf(s, a.track);
      if (!c) throw Error("未知契约轨道：" + a.track);
      c.halted = false;
      c.failStreak = 0;
      return;
    }
    case "delete_contract":
      s.contracts = s.contracts.filter((x) => x.track !== a.track);
      return;
    case "register_reviewer": {
      const c = contractOf(s, a.reviewer.track);
      if (!c?.locked) throw Error("没有已锁定的契约，不能派出审查者");
      s.reviewers.push({
        ...a.reviewer,
        revision: c.revision,
        createdAtUtc: now,
        verdictId: null,
      });
      if (s.reviewers.length > 80) s.reviewers = s.reviewers.slice(-80);
      return;
    }
    case "request_review":
      // Creating the session is the server's job; nothing to record here.
      return;
    case "submit_verdict": {
      const d = inputs.submit_verdict.parse(a.data);
      recordVerdict(
        s,
        d,
        {
          agentId: meta?.callerAgentId ?? null,
          provider: meta?.callerProvider ?? null,
          workerProviders: meta?.workerProviders ?? [],
        },
        cfg,
        now,
      );
      return;
    }
    case "manage_hypothesis": {
      const d = inputs.manage_hypothesis.parse(a.data);
      s.hypotheses = s.hypotheses.filter(
        (x) => x.track !== d.track || x.key !== d.key,
      );
      if (d.action === "set") {
        if (meta?.callerAgentId)
          throw Error(
            "自由文本假设已停用：成功与证伪条件写在意图契约里。请用 ct_draft_contract 起草，由用户锁定",
          );
        const { action, ...h } = d;
        s.hypotheses.push(h);
      }
      return;
    }
    case "manage_alert": {
      const d = inputs.manage_alert.parse(a.data);
      if (d.action === "open") {
        const { action, alertId: customId, ...fields } = d;
        const alertId = customId ?? randomUUID();
        if (
          s.redAlerts.some(
            (x) => x.status === "open" && x.alertId === alertId,
          )
        )
          throw Error("已存在未闭环的同名红牌：" + alertId);
        s.redAlerts.push({
          ...fields,
          alertId,
          status: "open",
          openedAtUtc: now,
          resolvedAtUtc: null,
        });
      } else {
        const alert = s.redAlerts.find((x) => x.alertId === d.alertId);
        if (!alert) throw Error("未知红牌：" + d.alertId);
        if (alert.status === "open")
          Object.assign(alert, { status: "resolved", resolvedAtUtc: now });
      }
      return;
    }
    case "ack_audit": {
      const d = inputs.ack_audit.parse(a.data),
        normalized = d.path.replace(/\\/g, "/"),
        audit = s.auditFiles.find(
          (x) => x.path === d.path || x.path === normalized,
        );
      if (!audit)
        throw Error(
          "未找到该审计报告记录（请确认已在总控台配置监听路径，或传入正确的相对路径）：" +
            d.path,
        );
      if (audit.sha256 !== d.sha256)
        throw Error(
          `审计报告内容已更新（哈希不匹配，当前为 ${audit.sha256.slice(0, 12)}…），请重新阅读后再确认`,
        );
      audit.unacked = false;
      return;
    }
    case "add_decision": {
      const d = inputs.add_decision.parse(a.data);
      const duplicate = s.decisions.some(
        (x) =>
          x.verdict === d.verdict &&
          x.evidence === d.evidence &&
          x.ban === d.ban,
      );
      if (duplicate) return;
      let nextNum = s.decisions.length + 1;
      let decisionId = d.decisionId ?? `DEC-${nextNum}`;
      while (s.decisions.some((x) => x.decisionId === decisionId)) {
        nextNum++;
        decisionId = `DEC-${nextNum}`;
      }
      // A tombstone bans future work, so it binds only on proof: a FAIL verdict or the user.
      const proof = d.verdictId
        ? s.verdicts.find((v) => v.verdictId === d.verdictId)
        : undefined;
      if (d.verdictId && proof?.overall !== "FAIL")
        throw Error(
          "verdictId 必须指向一条结论为 FAIL 的判决；没有判决依据时请省略，墓碑将作为提议等待用户确认",
        );
      const basis = !meta?.callerAgentId
        ? "user"
        : proof
          ? "verdict:" + proof.verdictId
          : null;
      s.decisions.push({
        decisionId,
        track: d.track || "global",
        verdict: d.verdict,
        evidence: d.evidence,
        ban: d.ban,
        status: basis ? "active" : "proposed",
        createdAtUtc: now,
        supersededBy: null,
        supersededAtUtc: null,
        supersededReason: null,
        basis,
        pendingSupersedes: basis ? undefined : d.supersedes,
      });
      if (!basis) return;
      for (const oldId of d.supersedes) {
        const old = s.decisions.find((x) => x.decisionId === oldId);
        if (old && old.decisionId !== decisionId && old.status === "active") {
          old.status = "superseded";
          old.supersededBy = decisionId;
          old.supersededAtUtc = now;
          old.supersededReason = d.verdict;
        }
      }
      return;
    }
    case "supersede_decision": {
      const d = inputs.supersede_decision.parse(a.data);
      const target = s.decisions.find((x) => x.decisionId === d.decisionId);
      if (!target) throw Error("未知决策：" + d.decisionId);
      if (meta?.callerAgentId && target.basis)
        throw Error("这条墓碑由用户或判决确立，只能由用户在总控台归档");
      if (target.status === "proposed") {
        s.decisions = s.decisions.filter((x) => x !== target);
        return;
      }
      target.status = "superseded";
      target.supersededBy = d.supersededBy ?? target.supersededBy ?? null;
      target.supersededAtUtc = now;
      target.supersededReason = d.reason ?? target.supersededReason ?? null;
      return;
    }
    case "resolve_all_alerts":
      for (const x of s.redAlerts)
        if (x.status === "open") {
          x.status = "resolved";
          x.resolvedAtUtc = now;
        }
      return;
    case "confirm_decision": {
      const target = s.decisions.find((x) => x.decisionId === a.decisionId);
      if (!target) throw Error("未知决策：" + a.decisionId);
      if (target.status !== "proposed") return;
      target.status = "active";
      target.basis = "user";
      for (const oldId of target.pendingSupersedes ?? []) {
        const old = s.decisions.find((x) => x.decisionId === oldId);
        if (old && old !== target && old.status === "active") {
          old.status = "superseded";
          old.supersededBy = target.decisionId;
          old.supersededAtUtc = now;
          old.supersededReason = target.verdict;
        }
      }
      target.pendingSupersedes = undefined;
      return;
    }
    case "reject_decision": {
      const target = s.decisions.find((x) => x.decisionId === a.decisionId);
      if (!target) throw Error("未知决策：" + a.decisionId);
      if (target.status === "proposed")
        s.decisions = s.decisions.filter((x) => x !== target);
      return;
    }
    case "restore_decision": {
      const target = s.decisions.find((x) => x.decisionId === a.decisionId);
      if (!target) throw Error("未知决策：" + a.decisionId);
      target.status = "active";
      target.supersededBy = null;
      target.supersededAtUtc = null;
      target.supersededReason = null;
      return;
    }
    case "submit_report": {
      const d = inputs.submit_report.parse(a.data);
      const scheduleId = d.scheduleId ?? meta?.scheduleId ?? "manual-audit";
      const runId = meta?.scheduleRunId ?? randomUUID();
      const normalizedFindings: ScheduleFinding[] = d.findings.map((f, idx) =>
        typeof f === "string"
          ? {
              id: `f-${idx + 1}`,
              severity: d.verdict === "CRITICAL" ? "critical" : "warning",
              category: "general",
              title: f,
              detail: "",
              suggestion: "",
              status: "open",
            }
          : {
              id: f.id ?? `f-${idx + 1}`,
              severity: f.severity,
              category: f.category || "general",
              title: f.title,
              detail: f.detail,
              suggestion: f.suggestion,
              status: f.status ?? "open",
              threatens: f.threatens,
              reach: f.reach,
            },
      );
      const known = s.schedules.find((x) => x.scheduleId === scheduleId);
      const deduped = dedupeFindings(known?.seen, normalizedFindings, runId, now);
      if (known) known.seen = deduped.seen;
      const classified = classifyReport(
        s.contracts.some((c) => c.locked),
        d.verdict,
        deduped.findings,
      );
      const report: ScheduleReport = {
        runId,
        agentId: meta?.callerAgentId ?? null,
        status: "succeeded",
        startedAtUtc: now,
        endedAtUtc: now,
        verdict: classified.verdict,
        rawVerdict: classified.rawVerdict,
        summary: d.summary,
        findings: classified.findings,
        reportPath: meta?.normalizedReportPath ?? d.reportPath ?? null,
        error: null,
        source: "tool",
        acked: !isIssueVerdict(classified.verdict),
      };
      const existing = s.schedules.find((x) => x.scheduleId === scheduleId);
      if (existing) {
        existing.lastRunAtUtc = now;
        existing.lastReport = report;
      } else {
        s.schedules.push({
          scheduleId,
          name: scheduleId,
          tier: "liveness",
          cron: "",
          timezone: "Asia/Shanghai",
          provider: "",
          status: "active",
          prompt: "",
          nextRunAtUtc: null,
          lastRunAtUtc: now,
          notifyPolicy: "on_issue",
          lastNotifiedRunId: null,
          lastReport: report,
          seen: deduped.seen,
        });
      }
      return;
    }
    case "manage_schedule": {
      const d = a.data;
      if (d.action === "ack_report") {
        const target = s.schedules.find((x) => x.scheduleId === d.scheduleId);
        if (!target) throw Error("未知定时计划：" + d.scheduleId);
        if (target.lastReport) target.lastReport.acked = true;
      } else if (d.action === "update" && (d.notifyPolicy || d.tier)) {
        const target = s.schedules.find((x) => x.scheduleId === d.scheduleId);
        if (target) {
          if (d.notifyPolicy) target.notifyPolicy = d.notifyPolicy;
          if (d.tier) target.tier = d.tier;
        }
      } else if (d.action === "delete") {
        s.schedules = s.schedules.filter((x) => x.scheduleId !== d.scheduleId);
      } else if (d.action === "upsert_finding") {
        const target = s.schedules.find((x) => x.scheduleId === d.scheduleId);
        if (!target) throw Error("未知定时计划：" + d.scheduleId);
        if (!target.lastReport) {
          target.lastReport = {
            runId: randomUUID(),
            agentId: null,
            status: "manual",
            startedAtUtc: now,
            endedAtUtc: now,
            verdict:
              d.finding.severity === "critical" ? "CRITICAL" : "WARNING",
            summary: d.finding.title,
            findings: [],
            reportPath: null,
            error: null,
            source: "tool",
            acked: false,
          };
        }
        const id = d.finding.id ?? randomUUID().slice(0, 8);
        const existingIdx = target.lastReport.findings.findIndex(
          (f) => f.id === id,
        );
        const nextFinding: ScheduleFinding = {
          id,
          severity: d.finding.severity,
          category: d.finding.category || "general",
          title: d.finding.title,
          detail: d.finding.detail,
          suggestion: d.finding.suggestion,
          status:
            d.finding.status ??
            (existingIdx >= 0
              ? target.lastReport.findings[existingIdx].status
              : "open"),
          alertId:
            existingIdx >= 0
              ? target.lastReport.findings[existingIdx].alertId
              : undefined,
        };
        if (existingIdx >= 0) target.lastReport.findings[existingIdx] = nextFinding;
        else target.lastReport.findings.push(nextFinding);
      } else if (d.action === "set_finding_status") {
        const target = s.schedules.find((x) => x.scheduleId === d.scheduleId);
        const f = target?.lastReport?.findings.find(
          (x) => x.id === d.findingId,
        );
        if (!f) throw Error("未知巡检发现：" + d.findingId);
        f.status = d.status;
      } else if (d.action === "delete_finding") {
        const target = s.schedules.find((x) => x.scheduleId === d.scheduleId);
        if (!target?.lastReport) throw Error("未知定时计划报告");
        target.lastReport.findings = target.lastReport.findings.filter(
          (x) => x.id !== d.findingId,
        );
      } else if (d.action === "promote_finding") {
        const target = s.schedules.find((x) => x.scheduleId === d.scheduleId);
        const f = target?.lastReport?.findings.find(
          (x) => x.id === d.findingId,
        );
        if (!target || !f) throw Error("未知巡检发现：" + d.findingId);
        const alertId = d.alertId ?? randomUUID();
        if (
          s.redAlerts.some(
            (x) => x.status === "open" && x.alertId === alertId,
          )
        )
          throw Error("已存在未闭环的同名红牌：" + alertId);
        const summary =
          d.summary ??
          (f.detail ? `${f.title}：${f.detail}` : f.title);
        s.redAlerts.push({
          alertId,
          severity:
            d.severity ??
            (f.severity === "critical" ? "critical" : "warning"),
          source: d.source ?? (target.name || target.scheduleId),
          summary,
          status: "open",
          openedAtUtc: now,
          resolvedAtUtc: null,
        });
        f.status = "promoted";
        f.alertId = alertId;
      }
      return;
    }
    case "rotate":
      throw Error("换班必须通过宿主操作");
  }
}

export function formatUserPreferences(
  hostPreferences?: string,
  projectPreferences?: string,
) {
  const host = (hostPreferences ?? "").trim();
  const project = (projectPreferences ?? "").trim();
  if (!host && !project) return "";
  const blocks: string[] = [];
  if (host) blocks.push(`[全局偏好（本机）]\n${host}`);
  if (project) blocks.push(`[本项目补充偏好]\n${project}`);
  return [
    "【用户自定义偏好与派单倾向（软性参考）】",
    "以下为用户个人习惯与当前环境偏好，在不违背项目规范、安全红线和已定案决策禁令的前提下尽量遵循；若指定模型/工具不可用或遇到明显不适用场景，可灵活调整并简明告知用户：",
    ...blocks,
  ].join("\n");
}

export function instructions(
  s: State,
  id: string,
  opts?: { scheduleId?: string; hostPreferences?: string },
) {
  const c = s.chief,
    worker = s.workers.find((w) => w.agentId === id && w.status === "active");
  if (opts?.scheduleId) {
    const sched = s.schedules.find((x) => x.scheduleId === opts.scheduleId);
    const label = sched?.name ? `${sched.name} (${opts.scheduleId})` : opts.scheduleId;
    const tierHint =
      sched?.tier === "meta"
        ? "- 你处于独立外部监理视角，报告原文会直接呈现在大管家对话中；若近几天无实质提交或协作活动，直接提交 NO_MATERIAL_CHANGE 即可。"
        : sched?.tier === "quality"
          ? "- 你负责抽检真实业务/实盘产出，请基于具体头部或边缘样本给出客观结论，不要只报平均指标。"
          : "";
    return [
      `你是本项目的【定时巡检/审计 Agent】（计划：${label}）。`,
      "- 你属于定时只读/巡检任务，无需调用 ct_register_worker 登记独占租约。",
      ...(tierHint ? [tierHint] : []),
      "- 完成检查后，请调用 ct_submit_report 提交结构化 JSON 结论（verdict、人话 summary、findings 对象数组 [{ severity, category, title, detail, suggestion }] 与可选 reportPath）。",
      "- findings 的 title / detail / suggestion 请用清晰人话写明“出了什么问题、影响是什么、建议怎么做”；总控台会直接渲染为可编辑卡片并自动通知当前现役大管家，无需手动查找大管家 ID 或读取旧控制文件。",
      ...reviewScope(s),
      ...s.deniedCommandPatterns.map((p) => "禁止命令正则：" + p),
    ].join("\n");
  }
  if (c?.agentId === id) {
    const stale = s.workers.filter((w) => w.status === "active" && w.staleReason);
    const pendingSchedules = s.schedules.filter(
      (sc) =>
        sc.lastReport &&
        !sc.lastReport.acked &&
        isIssueVerdict(sc.lastReport.verdict),
    );
    return [
      "你是本项目的【大管家（Control Tower Chief）】。",
      "- 职责红线：严禁直接修改业务代码或执行耗时重活；只做决策、拆解派单、验收与治理闭环。",
      "- 对用户表达规范（默认说人话，非常重要）：",
      "  1. 先讲背景再给结论：不要假设用户记得上一个窗口或内部台账细节；凡需用户拍板，按「① 背景（为什么关心这件事）→ ② 现状（刚才测出/发生了什么）→ ③ 可选方案及各自利弊 → ④ 我的推荐」说清楚。",
      "  2. 禁止裸抛内部 ID 与工程黑话：正文不要直接甩 alertId/UUID、长 commit SHA、内部函数名或 ct_close_worker 等台账操作词（台账登记/销账自己后台做完即可，ID 仅在必要时放括号或文末）。",
      "  3. 数字必带人话参照系：不干巴巴只报技术指标（如 p50=2.68s、错误率 3.2%），顺手翻译成直观业务含义（如“比 2.5 秒目标线慢了 0.18 秒”、“每 100 次请求有 3 次失败，已影响正常使用”）。",
      "  4. 首屏先给 1–3 句核心结论，再分层展开细节，不刷满屏工程日志。",
      "  5. 交代复杂度与测试盲区：汇报方案、实验通过或准备上线时，顺带说清这次比原来新增了什么复杂度，以及当前验证没覆盖哪些盲区。",
      "- 流程由总控台强制，不必背规则：工具不允许时会直接拒绝并说明原因，照报错处理即可。要点只有三条——成功标准写在意图契约里，由用户在总控台锁定，你用 ct_draft_contract 起草；验收用 ct_request_review 派出独立审查者，判决原文由总控台直接给用户，你不转述成别的结论；交付物是提交。",
      ...s.contracts.map(contractText),
      repoLine(s),
      overdue(c)
        ? "⚠️ 已达换班硬水位（必须换班）：立即停止新派单，准备交接简报并提示用户换班。"
        : c.turns >= c.warnTurns
          ? `⚠️ 接近换班预警水位（${c.turns}/${c.hardTurns} 轮），请规划收尾与换班。换班是你自己的事务：请用户拍板时不要提及轮次，也不要以此催促。`
          : "",
      ...s.auditFiles
        .filter((a) => a.unacked)
        .map((a) => `📋 未消费审计：${a.path}（${a.verdict}）`),
      ...pendingSchedules.map(
        (sc) =>
          `⏰ 定时计划告警待关注：${sc.name || sc.scheduleId}（${sc.lastReport!.verdict}）— ${sc.lastReport!.summary}`,
      ),
      ...stale.map(
        (w) =>
          `⚠️ 僵尸租约提醒：Worker ${w.workerId}（${w.goal}）${w.staleReason}，请核实后调用 ct_close_worker 释放租约。`,
      ),
      formatUserPreferences(opts?.hostPreferences, s.projectPreferences),
    ]
      .filter(Boolean)
      .join("\n");
  }
  const seat = s.reviewers.find((r) => r.agentId === id && !r.verdictId);
  if (seat) {
    const c = s.contracts.find((x) => x.track === seat.track);
    return [
      `你是总控台派出的独立审查者（轨道 ${seat.track}）。任务书见首条消息；只读，完成后用 ct_submit_verdict 提交一次判决。`,
      ...(c ? [contractText(c)] : []),
      ...s.deniedCommandPatterns.map((p) => "禁止命令正则：" + p),
    ].join("\n");
  }
  if (worker) {
    return [
      `你是本项目已登记的【Worker】（workerId=${worker.workerId}，独占租约：${worker.leases.join(", ")}）。`,
      "- 无需重复调用 ct_register_worker；任务完成或中止时调用 ct_close_worker 提交摘要并释放租约（若由大管家统一回收，请在回报中说明）。",
      "- 交付物是提交：收尾前把改动提交到你自己的分支（不推送、不合并也可以），工作目录有未提交改动时租约无法正常关闭。你不能给自己的产出下判决。",
      ...s.contracts.filter((x) => x.track === worker.track).map(contractText),
      "- Worker 汇报格式：Header 用 1–3 行写清状态、关键产物路径、核心验证或反证；Body 自由表达洞察，长日志写入磁盘产物。（若派单明确要求严格 JSON 等结构化格式，以派单要求为准。）",
      ...s.deniedCommandPatterns.map((p) => "禁止命令正则：" + p),
    ].join("\n");
  }
  // When no Chief is active in this project/workspace, avoid polluting normal sessions.
  if (!c) {
    return s.deniedCommandPatterns
      .map((p) => "禁止命令正则：" + p)
      .join("\n");
  }
  if (s.previousChiefAgentId && s.previousChiefAgentId === id) {
    return [
      `提示：你曾是本项目的上一任大管家，现已正式交班卸任（现役大管家为 ${c.agentId}）。`,
      "- 请勿再派发新 Worker、修改总控台台账或执行大管家职责；若收到历史 Worker 完工回调，请简短告知用户结果并提示转由现役大管家跟进即可。",
      ...s.deniedCommandPatterns.map((p) => "禁止命令正则：" + p),
    ].join("\n");
  }
  return [
    "本项目已启用总控台（大管家在值）。",
    "- 只读任务（代码审稿、独立审计、巡检、纯问答）无需登记独占租约，直接执行即可。",
    "- 若你是被派发修改代码或占用独占资源的 Worker：先调用 ct_get_status 查看 self.worker；若大管家已为你预登记则直接复用，未登记再调用 ct_register_worker 锁定工作目录与独占资源。",
    "- Worker 汇报格式：Header 1–3 行写状态、产物路径、关键验证/反证；Body 自由表达，长日志落盘。（若派单要求严格 JSON 等特定格式，以派单为准。）",
    ...s.deniedCommandPatterns.map((p) => "禁止命令正则：" + p),
  ].join("\n");
}

/** What a reviewer may raise, derived from the locked contracts rather than from taste. */
function reviewScope(s: State) {
  const locked = s.contracts.filter((x) => x.locked);
  if (!locked.length) return [];
  return [
    "- 审查范围由契约决定：每条发现必须填 threatens（goal=目标没达成 / claim=声称不属实 / boundary=契约写明的用户按写明的方式使用会出问题 / redline=触碰红线 / none=其他）与 reach（谁、以什么方式会走到）。",
    "- 只有关联到契约条款且写得出 reach 的发现才算阻断（红线除外）；写不出“谁会走到”的情况请标 none，它会被记为观察项，不会变成任务。不要为了凑数量提发现，没有就如实报告没有。",
    ...locked.map(contractText),
  ];
}

function repoLine(s: State) {
  const r = s.repo;
  if (!r) return "";
  const parts: string[] = [];
  if (r.error) parts.push(`检查失败：${r.error}`);
  if (r.behind) parts.push(`落后 ${r.defaultBranch} ${r.behind} 个提交`);
  if (r.dirty) parts.push(`${r.dirty} 处未提交改动`);
  if (r.ahead) parts.push(`领先 ${r.ahead} 个未推送提交`);
  if (!parts.length) return "";
  return `📦 主目录仓库状态（${r.branch || "未知分支"}）：${parts.join("，")}。主目录有未提交改动时插件不会自动同步，需要用户处理；读代码请以 ${r.defaultBranch || "origin/main"} 为准。`;
}

export function crownGreeting(
  s: State,
  agentId: string,
  projectDocs: string[] = [],
  hostPreferences = "",
) {
  const activeWorkers = s.workers.filter((w) => w.status === "active").length;
  const openAlerts = s.redAlerts.filter((a) => a.status === "open").length;
  const unackedAudits = s.auditFiles.filter((a) => a.unacked).length;
  const activeDecisionsCount = s.decisions.filter(
    (d) => d.status === "active",
  ).length;
  const emptyBoard =
    !s.hypotheses.length && !activeWorkers && !openAlerts && !activeDecisionsCount;
  return [
    instructions(s, agentId, { hostPreferences }),
    "",
    ...(projectDocs.length
      ? [`请先用 read_file 精读本项目规范文档：${projectDocs.join("、")}。`]
      : []),
    emptyBoard
      ? "你已就任本项目大管家（当前总控台为空）。建议先调用 ct_get_status 确认环境，了解当前项目进展后初始化主假设，再向用户报到。"
      : `你已就任本项目大管家（当前台账：${s.hypotheses.length} 条主假设 · ${activeWorkers} 个活跃 Worker · ${openAlerts} 张未闭环红牌 · ${unackedAudits} 份待确认审计 · ${activeDecisionsCount} 条生效墓碑）。请先调用 ct_get_status 掌握全局。`,
  ].join("\n");
}

export function compactStatus(
  s: State,
  agentId: string,
  callerWorkspaceId: string | null,
  effectiveAuditPaths: string[],
  verbose = false,
  hostPreferences = "",
) {
  const activeWorkers = s.workers.filter((w) => w.status === "active");
  const activeWorker = activeWorkers.find((w) => w.agentId === agentId) ?? null;
  const self = {
    agentId,
    workspaceId: callerWorkspaceId,
    scopeId: s.workspaceId,
    role:
      s.chief?.agentId === agentId
        ? ("chief" as const)
        : activeWorker
          ? ("worker" as const)
          : ("observer" as const),
    worker: activeWorker
      ? {
          workerId: activeWorker.workerId,
          track: activeWorker.track,
          worktree: activeWorker.worktree,
          leases: activeWorker.leases,
        }
      : null,
  };
  const chiefSummary = s.chief
    ? {
        ...s.chief,
        ageHours: Number(
          ((Date.now() - Date.parse(s.chief.boundAtUtc)) / 3600000).toFixed(2),
        ),
        overdue: overdue(s.chief),
      }
    : null;
  const scheduleSummaries = s.schedules.map((sc) => ({
    scheduleId: sc.scheduleId,
    name: sc.name,
    tier: sc.tier ?? "liveness",
    status: sc.status,
    cron: sc.cron,
    notifyPolicy: sc.notifyPolicy,
    nextRunAtUtc: sc.nextRunAtUtc,
    lastRunStatus: sc.lastReport?.status ?? null,
    verdict: sc.lastReport?.verdict ?? null,
    acked: sc.lastReport?.acked ?? true,
    findingsCount: sc.lastReport?.findings.length ?? 0,
    summary: sc.lastReport?.summary ?? "",
    reportPath: sc.lastReport?.reportPath ?? null,
  }));
  const hostPref = hostPreferences.trim();
  const projPref = (s.projectPreferences ?? "").trim();
  const userPreferences =
    self.role === "chief" && (hostPref || projPref)
      ? {
          ...(hostPref ? { host: hostPref } : {}),
          ...(projPref ? { project: projPref } : {}),
        }
      : undefined;
  if (verbose) {
    return {
      self,
      root: s.root,
      chief: chiefSummary,
      ...(userPreferences ? { userPreferences } : {}),
      auditPaths: effectiveAuditPaths,
      hypotheses: s.hypotheses,
      contracts: s.contracts,
      verdicts: s.verdicts,
      repo: s.repo,
      workers: s.workers,
      redAlerts: s.redAlerts,
      schedules: s.schedules,
      auditFiles: s.auditFiles,
      decisions: s.decisions,
      deniedCommandPatterns: s.deniedCommandPatterns,
    };
  }
  const activeDecisions = s.decisions.filter((d) => d.status === "active");
  return {
    self,
    root: s.root,
    chief: chiefSummary,
    ...(userPreferences ? { userPreferences } : {}),
    auditPaths: effectiveAuditPaths,
    hypotheses: s.hypotheses,
    contracts: s.contracts.map((c) => ({
      track: c.track,
      revision: c.revision,
      locked: c.locked,
      hasDraft: Boolean(c.draft),
      postFailRevision: c.postFailRevision,
      attempts: c.attempts,
      failStreak: c.failStreak,
      halted: c.halted,
    })),
    latestVerdicts: s.contracts
      .map((c) => s.verdicts.filter((v) => v.track === c.track).at(-1))
      .filter((v) => v !== undefined)
      .map((v) => ({
        track: v.track,
        revision: v.revision,
        attempt: v.attempt,
        overall: v.overall,
        reasons: v.reasons,
        commit: v.subject.commit,
        submittedAtUtc: v.submittedAtUtc,
      })),
    repo: s.repo,
    uncommittedClosures: s.workers
      .filter((w) => w.uncommittedAtClose)
      .slice(-5)
      .map((w) => ({
        workerId: w.workerId,
        worktree: w.worktree,
        uncommitted: w.uncommittedAtClose,
        reason: w.uncommittedReason ?? "",
      })),
    activeWorkers,
    closedWorkersCount: s.workers.length - activeWorkers.length,
    openAlerts: s.redAlerts.filter((a) => a.status === "open"),
    resolvedAlertsCount: s.redAlerts.filter((a) => a.status === "resolved")
      .length,
    schedules: scheduleSummaries,
    unackedScheduleIssuesCount: s.schedules.filter(
      (sc) =>
        sc.lastReport &&
        !sc.lastReport.acked &&
        isIssueVerdict(sc.lastReport.verdict),
    ).length,
    unackedAudits: s.auditFiles.filter((a) => a.unacked),
    trackedAuditsCount: s.auditFiles.length,
    decisionsCount: activeDecisions.length,
    supersededDecisionsCount: s.decisions.filter(
      (d) => d.status === "superseded",
    ).length,
    proposedDecisionsCount: s.decisions.filter((d) => d.status === "proposed")
      .length,
    decisions: activeDecisions.map((d) => ({
      decisionId: d.decisionId,
      track: d.track,
      verdict: d.verdict,
      ban: d.ban,
    })),
    deniedCommandPatterns: s.deniedCommandPatterns,
  };
}

export interface BriefOptions {
  previousChiefAgentId?: string;
  projectDocs?: string[];
  handoffNotes?: string;
}

export function brief(
  s: State,
  options?: string | BriefOptions,
) {
  const opts: BriefOptions =
    typeof options === "string"
      ? { previousChiefAgentId: options }
      : (options ?? {});
  const prevId = opts.previousChiefAgentId ?? s.previousChiefAgentId ?? undefined;
  const docs = opts.projectDocs ?? [];
  const notes = (opts.handoffNotes ?? s.handoffNotes ?? "").trim();
  const activeWorkers = s.workers.filter((w) => w.status === "active");
  const recentClosedWorkers = s.workers
    .filter((w) => w.status === "closed")
    .slice(-5)
    .reverse()
    .map((w) => ({
      track: w.track,
      goal: w.goal,
      summary: w.summary,
      endedAtUtc: w.endedAtUtc,
    }));

  const steps: string[] = [];
  if (docs.length)
    steps.push(
      `先用 read_file 精读本项目规范文档（${docs.join("、")}），确保严格遵守仓库工程与业务红线`,
    );
  steps.push("核对下列活跃 Worker、最近已收官里程碑、未闭环红牌与待确认审计");
  steps.push("严守所有已定案决策禁令（必要时用 get_agent_activity 回溯前任上下文）");
  steps.push("向用户简明报到当前状态与下一步重点");

  return [
    `交接简报（第 ${s.generation || 1} 任大管家接班指引）`,
    "接班后请按序执行：" + steps.map((st, idx) => `${idx + 1}) ${st}`).join("；") + "。",
    ...(notes ? [`\n【前任 / 用户交接备注】\n${notes}`] : []),
    ...(activeWorkers.length
      ? [
          "⚠️ 注意：下列活跃 Worker 由前任大管家派发，其原始完工回调仍指向前任会话；插件后台巡检会在其状态变化时向你推送提醒，也建议接班后先用 get_agent_activity 核对最新进度。",
        ]
      : []),
    ...(prevId
      ? [
          `前任大管家会话 ID：${prevId}（如需查阅历史对话与软性上下文，可用 get_agent_activity 回溯）`,
        ]
      : []),
    JSON.stringify(
      {
        scopeId: s.workspaceId,
        generation: s.generation || 1,
        root: s.root,
        previousChiefAgentId: prevId ?? null,
        projectDocs: docs,
        hypotheses: s.hypotheses,
        contracts: s.contracts.map((c) => ({
          track: c.track,
          revision: c.revision,
          locked: c.locked,
          hasDraft: Boolean(c.draft),
          postFailRevision: c.postFailRevision,
          attempts: c.attempts,
          failStreak: c.failStreak,
          halted: c.halted,
          lastVerdict:
            s.verdicts.filter((v) => v.track === c.track).at(-1)?.overall ??
            null,
        })),
        repo: s.repo,
        workers: activeWorkers,
        recentClosedWorkers,
        alerts: s.redAlerts.filter((a) => a.status === "open"),
        schedules: s.schedules.map((sc) => ({
          scheduleId: sc.scheduleId,
          name: sc.name,
          tier: sc.tier ?? "liveness",
          status: sc.status,
          cron: sc.cron,
          notifyPolicy: sc.notifyPolicy,
          lastVerdict: sc.lastReport?.verdict ?? null,
          lastSummary: sc.lastReport?.summary ?? "",
          findings:
            sc.lastReport?.findings
              .filter((f) => f.status === "open")
              .slice(0, 3)
              .map((f) => ({
                severity: f.severity,
                title: f.title,
                suggestion: f.suggestion,
              })) ?? [],
          reportPath: sc.lastReport?.reportPath ?? null,
        })),
        audits: s.auditFiles.filter((a) => a.unacked),
        auditPaths: s.auditPaths,
        decisions: s.decisions
          .filter((d) => d.status === "active")
          .map((d) => ({
            decisionId: d.decisionId,
            track: d.track,
            verdict: d.verdict,
            evidence: d.evidence,
            ban: d.ban,
          })),
        supersededDecisionsCount: s.decisions.filter(
          (d) => d.status === "superseded",
        ).length,
        rules: s.deniedCommandPatterns,
      },
      null,
      2,
    ),
  ].join("\n");
}
