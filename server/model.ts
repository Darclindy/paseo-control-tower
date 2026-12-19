import { randomUUID } from "node:crypto";
import { posix } from "node:path";
import {
  handoffInputSchema,
  inputs,
  type Action,
  type Config,
  type Insight,
  type ScheduleFinding,
  type ScheduleReport,
  type State,
} from "../shared/contracts";
import { isIssueVerdict, isUrgentVerdict, resolveRunFailure } from "./schedules";
import {
  activeBases,
  assertDispatchAllowed,
  basesText,
  classifyReport,
  dedupeFindings,
  contractOf,
  contractText,
  deliverablesOf,
  hasDisputedClaims,
  liveContracts,
  workerContractText,
  lockContract,
  recordVerdict,
  setDraft,
  titleKey,
} from "./governance";

export function empty(workspaceId: string, defaults: string[] = []): State {
  return {
    workspaceId,
    root: "",
    generation: 1,
    previousChiefAgentId: null,
    handoffNotes: "",
    autoLock: false,
    chief: null,
    workers: [],
    redAlerts: [],
    contracts: [],
    contractRequest: null,
    reviewers: [],
    verdicts: [],
    repo: null,
    bases: [],
    decisions: [],
    schedules: [],
    insights: [],
    sentinels: [],
    advisorAgentIds: [],
    auditFiles: [],
    deniedCommandPatterns: defaults,
  };
}

const SYSTEM_MESSAGE_PREFIXES = [
  "📝 ",
  "🔔 ",
  "✅ ",
  "❌ ",
  "⚠️ ",
  "🔴 ",
  "🟡 ",
  "🟢 ",
  "🧭 ",
  "⏰ ",
  "📨 ",
  "交接简报（",
  "你是本项目的【大管家",
  "用户采纳了一条巡检洞见",
  "新审计待确认：",
  "草稿已保存",
  "契约已生效",
];

/**
 * Recognises `/contract` placed on any standalone line outside fenced code blocks
 * (e.g. a file path on line 1 and `/contract ...` on line 2, or a handoff message).
 */
export function extractInlineContractRequest(text: string): string | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  if (SYSTEM_MESSAGE_PREFIXES.some((p) => trimmed.startsWith(p))) return null;
  const lines = text.split(/\r?\n/);
  let inFence = false;
  let matched = false;
  const kept: string[] = [];
  for (const line of lines) {
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      kept.push(line);
      continue;
    }
    if (!inFence) {
      const m = /^\s*\/contract(?:\s+(.*))?$/.exec(line);
      if (m) {
        matched = true;
        const rest = (m[1] ?? "").trim();
        if (rest) kept.push(rest);
        continue;
      }
    }
    kept.push(line);
  }
  if (!matched) return null;
  const joined = kept.join("\n").trim();
  return (joined || "用户发起契约流程").slice(0, 4000);
}
export function overdue(c: NonNullable<State["chief"]>, now = Date.now()) {
  // Neither wall-clock age nor turn count measures burned context (plugin notifications
  // are turns too), so only compactions count.
  void now;
  return c.compactCount >= c.maxCompacts;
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
function stripGlob(v: string) {
  return v.replace(/(?:\/\*+)+$/, "") || v;
}
function baseResourceKey(location: string, root: string): string | null {
  const trimmed = location.trim();
  if (!trimmed) return null;
  // commit:path or scheme:// references are immutable pointers, not mutable local paths.
  if (trimmed.includes(":") && !/^[a-z]:[\\/]/i.test(trimmed)) return null;
  try {
    const key = resource(stripGlob(trimmed), root);
    const rootKey = root ? resource(root, "") : "";
    if (!key || key === "." || (rootKey && key === rootKey)) return null;
    return key;
  } catch {
    return null;
  }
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
    changedFiles?: number | null;
    changedLines?: number | null;
    resolvedBaseDigest?: string;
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
    case "set_auto_lock":
      s.autoLock = a.on;
      return;
    case "register_worker": {
      const d = inputs.register_worker.parse(a.data);
      if (s.chief && (overdue(s.chief) || s.chief.agentId === d.agentId))
        throw Error("大管家身份或水位禁止派单");
      assertDispatchAllowed(s, d.track, cfg);
      const keys = [d.worktree, ...d.leases].map((v) => resource(v, s.root));
      if (keys.some((k) => !k || k === "." || k.split("/").includes("..")))
        throw Error("资源名无效");
      const leaseKeys = d.leases.map((v) => resource(stripGlob(v), s.root));
      for (const b of activeBases(s)) {
        const bKey = baseResourceKey(b.location, s.root);
        if (bKey && leaseKeys.some((lk) => overlaps(lk, bKey)))
          throw Error(
            `共享只读基座保护：租约与生效中的共享基座「${b.baseId}」（${b.location}）重叠；基座仅供各轨道只读复用，确需更新请先归档该基座`,
          );
      }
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
      if (
        s.autoLock &&
        s.contractRequest &&
        !s.contracts.some((c) => c.draft) &&
        contractOf(s, d.track)?.autoLocked
      )
        s.contractRequest = null;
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
        // Stopping short is a legitimate way to finish: blocked, partly done, or the premise
        // turned out false. It has to be said out loud, with the reason.
        const stopped = d.outcome && d.outcome !== "completed" ? d.outcome : null;
        if (stopped && (d.reason ?? "").length < 10)
          throw Error(
            "以「未完成」收工需要在 reason 里写明原因（卡在哪里、做到哪一步，或是什么证据推翻了前提），至少 10 个字",
          );
        if (dirty > 0 && !gone && !d.leaveUncommitted && !stopped)
          throw Error(
            `Worker 的工作目录还有 ${dirty} 处未提交改动（${w.worktree}）：交付物必须是一个提交。请先在该分支提交，再关闭；确属不需要保留的改动，可传 leaveUncommitted=true 并写明 reason（会在总控台留痕）。做不下去或前提被推翻时，用 outcome=blocked / partial / invalidated 加 reason 如实收工`,
          );
        // A briefed Worker answers for the contract's deliverables, one by one: this is what
        // catches an output that was planned and then quietly never landed.
        const contract = liveContracts(s).find((c) => c.track === w.track);
        const must = w.briefed && contract ? deliverablesOf(contract) : [];
        const missing = must.filter(
          (e) => !d.delivered?.some((x) => x.evidenceId === e.id),
        );
        if (missing.length && !gone && !d.leaveUncommitted && !stopped)
          throw Error(
            `还不能收工：契约要求的产出里有 ${missing.length} 项没有说明落在哪里——${missing.map((e) => `${e.id}（${e.text.slice(0, 60)}）`).join("；")}。请在 delivered 里逐条写明文件或位置。做不出来不是只能硬做：卡住了用 outcome=blocked，只完成一部分用 partial，前提被证据推翻用 invalidated，并在 reason 里写明`,
          );
        if (d.delivered?.length) w.delivered = d.delivered;
        if (stopped) w.outcome = stopped;
        // Persist the notification with the first successful self-close only.
        if (s.chief && s.chief.agentId !== w.agentId && meta?.callerAgentId === w.agentId)
          w.closeNoticePending = true;
        if (dirty > 0 && d.leaveUncommitted && !d.reason)
          throw Error("leaveUncommitted 需要同时给出 reason");
        Object.assign(w, {
          status: "closed",
          endedAtUtc: now,
          summary: stopped
            ? `【${OUTCOME_LABEL[stopped]}】${d.reason}｜${d.summary}`
            : d.summary,
          staleReason: null,
          deliveredCommit: meta?.worktreeHead ?? null,
          changedFiles: meta?.changedFiles ?? null,
          changedLines: meta?.changedLines ?? null,
          unreviewed: !liveContracts(s).some((c) => c.track === w.track && c.locked),
          uncommittedAtClose: dirty > 0 ? dirty : null,
          uncommittedReason:
            dirty > 0 ? (d.reason ?? (gone ? "会话已结束，无法提交" : "")) : null,
          repoDirty: null,
        });
        prune(s);
      }
      return;
    }
    case "start_contract":
      s.contractRequest = { requirement: a.requirement, requestedAtUtc: now };
      return;
    case "draft_contract": {
      const d = inputs.draft_contract.parse(a.data);
      const { track, note, ...fields } = d;
      // Everyday work needs no contract. A new track enters the contract process only when
      // the user asked for it; revising an existing contract is always the Chief's to draft.
      if (meta?.callerAgentId && !contractOf(s, track) && !s.contractRequest)
        throw Error(
          "契约流程只由用户发起：日常需求直接派单去做即可，不需要契约。如果你判断这件事值得走契约（风险高、范围大、难以回退），请向用户说明理由，并建议他输入 /contract 加需求说明",
        );
      setDraft(s, track, fields, meta?.callerAgentId ?? "user", note ?? "");
      // With auto-lock on, the Chief's draft takes effect as if the user had typed /lock.
      // Not after a failed verdict: changing what counts as success then stays the user's call.
      const drafted = contractOf(s, track);
      if (s.autoLock && meta?.callerAgentId && drafted && drafted.failStreak === 0) {
        lockContract(s, track, now, "自动锁定");
        drafted.autoLocked = true;
      }
      return;
    }
    case "edit_contract":
      setDraft(s, a.track, a.fields, "user");
      return;
    case "lock_contract":
      lockContract(s, a.track, now, a.reason ?? "");
      if (!s.contracts.some((c) => c.draft)) s.contractRequest = null;
      return;
    case "discard_draft": {
      const c = contractOf(s, a.track);
      if (!c) throw Error("未知契约轨道：" + a.track);
      c.draft = null;
      c.draftBy = null;
      c.draftNote = "";
      if (!c.locked) s.contracts = s.contracts.filter((x) => x !== c);
      if (!s.contracts.some((x) => x.draft)) s.contractRequest = null;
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
    case "archive_contract":
    case "unarchive_contract": {
      const c = contractOf(s, a.track);
      if (!c) throw Error("未知契约轨道：" + a.track);
      c.archivedAtUtc = a.op === "archive_contract" ? now : null;
      return;
    }
    case "register_reviewer": {
      const c = contractOf(s, a.reviewer.track);
      if (!c?.locked) throw Error("没有已锁定的契约，不能派出审查者");
      s.reviewers.push({
        ...a.reviewer,
        worktree: a.reviewer.worktree ?? null,
        workspaceId: a.reviewer.workspaceId ?? null,
        tidied: false,
        previousVerdictId: a.reviewer.previousVerdictId ?? null,
        round: a.reviewer.round ?? 1,
        revision: c.revision,
        createdAtUtc: now,
        verdictId: null,
      });
      if (s.reviewers.length > 80) s.reviewers = s.reviewers.slice(-80);
      return;
    }
    case "request_review":
    case "dispatch_worker":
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
        prune(s);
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
      // A tombstone bans future work, so it binds only on independent proof:
      // a FAIL verdict, a PASS verdict on a study/falsification contract, or the user.
      const proof = d.verdictId
        ? s.verdicts.find((v) => v.verdictId === d.verdictId)
        : undefined;
      const proofContract = proof ? contractOf(s, proof.track) : null;
      const proofKind =
        (proofContract?.revision === proof?.revision
          ? proofContract?.locked?.kind
          : undefined) ??
        proofContract?.history.find((h) => h.revision === proof?.revision)?.fields.kind ??
        proofContract?.locked?.kind ??
        "delivery";
      const validProof =
        Boolean(proof) &&
        (proof!.overall === "FAIL" ||
          (proof!.overall === "PASS" && proofKind === "study"));
      if (d.verdictId && !validProof)
        throw Error(
          "verdictId 必须指向一条结论为 FAIL 的判决，或探索证伪契约（kind=study）结论为 PASS 的判决；没有判决依据时请省略，墓碑将作为提议等待用户确认",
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
    case "manage_base": {
      const d = inputs.manage_base.parse(a.data);
      if (d.action === "archive") {
        const target = s.bases.find((b) => b.baseId === d.baseId);
        if (!target) throw Error("未知共享基座：" + d.baseId);
        if (meta?.callerAgentId && target.basis === "user")
          throw Error("该共享基座由用户锁定，只能由用户在总控台归档");
        target.status = "archived";
        target.archivedAtUtc = now;
        prune(s);
        return;
      }
      const existing = s.bases.find((b) => b.baseId === d.baseId);
      if (
        meta?.callerAgentId &&
        existing?.status === "active" &&
        existing.basis === "user"
      )
        throw Error("该共享基座由用户锁定，只能由用户在总控台修改或归档");
      const proof = d.verdictId
        ? s.verdicts.find((v) => v.verdictId === d.verdictId)
        : undefined;
      if (d.verdictId && proof?.overall !== "PASS")
        throw Error(
          "verdictId 必须指向一条已通过（PASS）的判决；尚未经独立验收的基座请省略 verdictId",
        );
      const basis = !meta?.callerAgentId
        ? "user"
        : proof
          ? "verdict:" + proof.verdictId
          : "chief";
      const next = {
        baseId: d.baseId,
        title: d.title,
        location: d.location,
        usage: d.usage,
        digest: meta?.resolvedBaseDigest ?? (d.digest ?? ""),
        status: "active" as const,
        basis,
        createdAtUtc: now,
        archivedAtUtc: null,
      };
      s.bases = [...s.bases.filter((b) => b.baseId !== d.baseId), next];
      prune(s);
      return;
    }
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
      const deduped = dedupeFindings(
        resolveRunFailure(known?.seen, now),
        normalizedFindings,
        runId,
        now,
      );
      if (known) known.seen = deduped.seen;
      // A patrol may close what it verified as resolved, by the title the ledger gave it.
      const reportedNow = new Set(normalizedFindings.map((f) => titleKey(f.title)));
      for (const r of d.resolved) {
        const key = titleKey(r.title);
        if (reportedNow.has(key)) continue; // reported and resolved at once: the report wins
        let matched = false;
        for (const [ledger, sc] of [
          [deduped.seen, null] as const,
          ...s.schedules
            .filter((x) => x.scheduleId !== scheduleId)
            .map((x) => [x.seen ?? {}, x] as const),
        ]) {
          for (const entry of Object.values(ledger)) {
            if (!entry.title || titleKey(entry.title) !== key) continue;
            matched = true;
            if (entry.status === "closed" || entry.status === "dismissed") continue;
            entry.status = "closed";
            entry.evidence = r.evidence;
            entry.closedAtUtc = now;
          }
          for (const f of sc?.lastReport?.findings ?? [])
            if (titleKey(f.title) === key && f.status === "open") f.status = "resolved";
          if (
            sc?.lastReport &&
            sc.lastReport.findings.length > 0 &&
            sc.lastReport.findings.every(
              (f) => f.status === "resolved" || f.status === "dismissed",
            )
          )
            sc.lastReport.acked = true;
        }
        if (!matched)
          throw Error(
            `resolved 里的「${r.title}」不在已知问题清单中：请原样使用清单里的标题；清单之外的事情不需要关闭`,
          );
      }
      for (const i of d.insights) {
        const key = titleKey(i.headline);
        if (s.insights.some((x) => titleKey(x.headline) === key)) continue;
        s.insights.push({
          ...i,
          insightId: randomUUID(),
          status: "new",
          agentId: meta?.callerAgentId ?? null,
          scheduleId: d.scheduleId ?? meta?.scheduleId ?? null,
          createdAtUtc: now,
          decidedAtUtc: null,
        });
      }
      pruneInsights(s);
      const applyContractFilter =
        (known?.kind ?? "patrol") !== "job" &&
        liveContracts(s).some((c) => c.locked);
      const classified = classifyReport(
        applyContractFilter,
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
          kind: "patrol",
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
      } else if (d.action === "update" && (d.notifyPolicy || d.tier || d.kind)) {
        const target = s.schedules.find((x) => x.scheduleId === d.scheduleId);
        if (target) {
          if (d.notifyPolicy) target.notifyPolicy = d.notifyPolicy;
          if (d.tier) target.tier = d.tier;
          if (d.kind) target.kind = d.kind;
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
        // The user's call is what later patrols are told, not just what this card shows.
        const entry = Object.values(target?.seen ?? {}).find(
          (e) => e.title && titleKey(e.title) === titleKey(f.title),
        );
        if (entry) {
          entry.status =
            d.status === "dismissed"
              ? "dismissed"
              : d.status === "resolved"
                ? "closed"
                : "open";
          if (d.status === "resolved") {
            entry.evidence = "用户在总控台标记为已解决";
            entry.closedAtUtc = now;
          }
        }
        if (target?.lastReport && target.lastReport.findings.length > 0) {
          if (
            target.lastReport.findings.every(
              (x) => x.status === "resolved" || x.status === "dismissed",
            )
          ) {
            target.lastReport.acked = true;
          } else if (
            d.status === "open" &&
            isIssueVerdict(target.lastReport.verdict)
          ) {
            target.lastReport.acked = false;
          }
        }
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
    case "decide_insight": {
      const i = s.insights.find((x) => x.insightId === a.insightId);
      if (!i) throw Error("未知洞见：" + a.insightId);
      i.status = (
        { adopt: "adopted", keep: "kept", dismiss: "dismissed", reopen: "new" } as const
      )[a.decision];
      i.decidedAtUtc = a.decision === "reopen" ? null : now;
      pruneInsights(s);
      return;
    }
    case "propose_sentinel": {
      const d = inputs.propose_sentinel.parse(a.data);
      const t = s.sentinels.find((x) => x.sentinelId === d.sentinelId);
      if (!t) throw Error("未知哨兵：" + d.sentinelId);
      const nextCmd = d.command.trim();
      if (nextCmd === t.command.trim())
        throw Error("提议的新命令与当前哨兵命令相同");
      t.proposedCommand = nextCmd;
      t.proposedReason = d.reason.trim();
      return;
    }
    case "manage_sentinel": {
      const d = a.data;
      if (d.action === "upsert") {
        const id = d.sentinel.sentinelId ?? randomUUID().slice(0, 8);
        const old = s.sentinels.find((x) => x.sentinelId === id);
        const next = {
          sentinelId: id,
          lastRunAtUtc: null,
          lastOk: null,
          lastOutput: "",
          failCount: 0,
          failingSinceUtc: null,
          proposedCommand: null,
          proposedReason: null,
          ...old,
          name: d.sentinel.name,
          command: d.sentinel.command,
          when: d.sentinel.when,
          severity: d.sentinel.severity,
          everyMinutes: d.sentinel.everyMinutes,
          timeoutSeconds: d.sentinel.timeoutSeconds,
          failThreshold: d.sentinel.failThreshold,
          enabled: d.sentinel.enabled,
        };
        // A different command is a different check: the old result says nothing about it.
        if (old && old.command !== next.command) {
          Object.assign(next, {
            lastOk: null,
            lastOutput: "",
            failCount: 0,
            failingSinceUtc: null,
            proposedCommand: null,
            proposedReason: null,
          });
          closeSentinelAlert(s, id, now);
        }
        s.sentinels = [...s.sentinels.filter((x) => x.sentinelId !== id), next];
        // Regrading a failing sentinel regrades the alert it already raised.
        for (const x of s.redAlerts)
          if (x.alertId === sentinelAlertId(id) && x.status === "open")
            x.severity = next.severity;
      } else if (d.action === "delete") {
        s.sentinels = s.sentinels.filter((x) => x.sentinelId !== d.sentinelId);
        closeSentinelAlert(s, d.sentinelId, now);
      } else if (d.action === "approve_proposal") {
        const t = s.sentinels.find((x) => x.sentinelId === d.sentinelId);
        if (!t) throw Error("未知哨兵：" + d.sentinelId);
        if (!t.proposedCommand) throw Error("该哨兵当前没有待批准的命令修改提议");
        t.command = t.proposedCommand;
        t.proposedCommand = null;
        t.proposedReason = null;
        t.lastOk = null;
        t.lastOutput = "";
        t.failCount = 0;
        t.failingSinceUtc = null;
        closeSentinelAlert(s, t.sentinelId, now);
      } else if (d.action === "reject_proposal") {
        const t = s.sentinels.find((x) => x.sentinelId === d.sentinelId);
        if (!t) throw Error("未知哨兵：" + d.sentinelId);
        t.proposedCommand = null;
        t.proposedReason = null;
      }
      // "run" is carried out by the server; there is nothing to record until it reports.
      return;
    }
    case "record_sentinel": {
      const t = s.sentinels.find((x) => x.sentinelId === a.sentinelId);
      if (!t) return;
      t.lastRunAtUtc = now;
      if (a.suppressed) {
        t.lastOutput = (
          "[活跃 Worker 正在写入工作区，暂缓未提交改动告警]\n" + a.output
        ).slice(-1500);
        return;
      }
      t.lastOutput = a.output.slice(-1500);
      const alertId = sentinelAlertId(t.sentinelId);
      if (a.ok) {
        t.lastOk = true;
        t.failCount = 0;
        t.failingSinceUtc = null;
        closeSentinelAlert(s, t.sentinelId, now);
      } else {
        t.failCount = (t.failCount ?? 0) + 1;
        const threshold =
          t.when === "worker_close" ? 1 : (t.failThreshold ?? 1);
        if (t.failCount >= threshold) {
          t.lastOk = false;
          t.failingSinceUtc ??= now;
          // Timer checks raise a red alert; a close-gate failure is the worker's to fix first.
          if (
            t.when === "interval" &&
            !s.redAlerts.some((x) => x.alertId === alertId && x.status === "open")
          )
            s.redAlerts.push({
              alertId,
              severity: t.severity,
              source: "哨兵 · " + t.name,
              summary: `硬指标检查未通过：${t.name}`,
              status: "open",
              openedAtUtc: now,
              resolvedAtUtc: null,
            });
        }
      }
      prune(s);
      return;
    }
    case "handoff_to_chief": {
      const d = handoffInputSchema.parse(a.data);
      if (d.kind === "decision") {
        const verdict = (d.verdict ?? "").trim();
        const evidence = (d.evidence ?? "").trim();
        const ban = (d.ban ?? "").trim();
        if (!verdict || !evidence || !ban)
          throw Error(
            "提交决策红线提议（kind=decision）时，必须填写 verdict、evidence 与 ban",
          );
        const duplicate = s.decisions.some(
          (x) =>
            x.verdict === verdict && x.evidence === evidence && x.ban === ban,
        );
        if (duplicate) return;
        let nextNum = s.decisions.length + 1;
        let decisionId = `DEC-${nextNum}`;
        while (s.decisions.some((x) => x.decisionId === decisionId)) {
          nextNum++;
          decisionId = `DEC-${nextNum}`;
        }
        s.decisions.push({
          decisionId,
          track: (d.track ?? "").trim() || "global",
          verdict,
          evidence,
          ban,
          status: "proposed",
          createdAtUtc: now,
          supersededBy: null,
          supersededAtUtc: null,
          supersededReason: null,
          basis: null,
        });
        return;
      }
      const summary = (d.summary ?? "").trim();
      if (!summary)
        throw Error(
          "转交大管家（kind=contract 或 task）时，必须填写 summary 方案摘要",
        );
      if (!s.chief)
        throw Error(
          "当前项目尚未设置大管家：请先将主会话设为大管家后再转交",
        );
      if (d.kind === "contract") {
        const artifactLines = d.artifacts.length
          ? `\n关联产物路径：\n${d.artifacts.map((p) => `- ${p}`).join("\n")}`
          : "";
        const trackPrefix = d.track?.trim()
          ? `[建议轨道：${d.track.trim()}]\n`
          : "";
        s.contractRequest = {
          requirement: `${trackPrefix}${summary}${artifactLines}`.slice(0, 4000),
          requestedAtUtc: now,
        };
      }
      return;
    }
    case "open_advisor":
    case "prompt_handoff":
      throw Error("参谋窗操作必须通过宿主派发");
    case "rotate":
      throw Error("换班必须通过宿主操作");
  }
}

export function sentinelAlertId(sentinelId: string) {
  return "sentinel:" + sentinelId;
}
function closeSentinelAlert(s: State, sentinelId: string, now: string) {
  for (const x of s.redAlerts)
    if (x.alertId === sentinelAlertId(sentinelId) && x.status === "open") {
      x.status = "resolved";
      x.resolvedAtUtc = now;
    }
}
function pruneInsights(s: State) {
  const decided = s.insights.filter(
    (i) => i.status === "adopted" || i.status === "dismissed",
  );
  const extra = decided.length - MAX_CLOSED;
  if (extra > 0) {
    const gone = new Set(decided.slice(0, extra).map((i) => i.insightId));
    s.insights = s.insights.filter((i) => !gone.has(i.insightId));
  }
}

/**
 * What a patrol, which starts with no memory, is told about earlier runs: enough to
 * recognise an old problem, close a solved one, and not repeat what the user waved off.
 * Background, not a checklist.
 */
export function patrolMemory(s: State) {
  const entries = s.schedules
    .flatMap((sc) => Object.values(sc.seen ?? {}))
    .filter((e) => e.title);
  const recent = (xs: typeof entries, n: number) =>
    xs
      .sort((a, b) =>
        (b.lastSeenUtc ?? b.firstSeenUtc).localeCompare(a.lastSeenUtc ?? a.firstSeenUtc),
      )
      .slice(0, n);
  const open = recent(entries.filter((e) => (e.status ?? "open") === "open"), 30);
  const dismissed = recent(entries.filter((e) => e.status === "dismissed"), 15);
  const closed = recent(entries.filter((e) => e.status === "closed"), 10);
  const said = s.insights.filter((i) => i.status !== "dismissed").slice(-15);
  const useless = s.insights.filter((i) => i.status === "dismissed").slice(-15);
  if (![open, dismissed, closed, said, useless].some((x) => x.length)) return [];
  return [
    "【以前的巡检留下的记录】这是背景，不是检查范围：你仍然自己决定看什么。",
    ...(open.length
      ? [
          "仍未解决的问题（同一个问题请原样沿用标题；你验证过已经解决的，写进 resolved 并说明是怎么验证的）：",
          ...open.map((e) => `  - ${e.title}（已出现 ${e.runs} 次${e.reopened ? "，曾关闭后复发" : ""}）`),
        ]
      : []),
    ...(dismissed.length
      ? [
          "用户已明确表示不处理的问题（不要再报）：",
          ...dismissed.map((e) => `  - ${e.title}`),
        ]
      : []),
    ...(closed.length
      ? [
          "近期已关闭的问题（如果又出现了，用原标题上报，这是重要信号）：",
          ...closed.map((e) => `  - ${e.title}`),
        ]
      : []),
    ...(said.length
      ? ["已经提过的洞见（不要重复）：", ...said.map((i) => `  - ${i.headline}`)]
      : []),
    ...(useless.length
      ? [
          "用户认为没用的洞见（避免同类）：",
          ...useless.map((i) => `  - ${i.headline}`),
        ]
      : []),
  ];
}

/** Finished records are history, not working state: keep the recent ones only. */
export const MAX_CLOSED = 100;
function prune(s: State) {
  const drop = <T>(all: T[], done: (x: T) => boolean) => {
    const extra = all.filter(done).length - MAX_CLOSED;
    if (extra <= 0) return all;
    let left = extra;
    return all.filter((x) => !(done(x) && left-- > 0));
  };
  s.workers = drop(s.workers, (w) => w.status === "closed" && !w.closeNoticePending);
  s.redAlerts = drop(s.redAlerts, (a) => a.status === "resolved");
  s.bases = drop(s.bases, (b) => b.status === "archived");
}

export function formatUserPreferences(hostPreferences?: string) {
  const host = (hostPreferences ?? "").trim();
  if (!host) return "";
  return [
    "【用户自定义偏好与派单倾向（软性参考）】",
    "以下为用户个人习惯与当前环境偏好，在不违背项目规范、安全红线和已定案决策禁令的前提下尽量遵循；若指定模型/工具不可用或遇到明显不适用场景，可灵活调整并简明告知用户：",
    host,
  ].join("\n");
}

/** Metadata key the plugin stamps on sessions it manages, so they stay managed across reopen. */
export const ROLE_KEY = "controlTower.role";
export const PARENT_LABEL = "paseo.parent-agent-id";
export type TowerRole =
  | "chief"
  | "former-chief"
  | "reviewer"
  | "worker"
  | "schedule"
  | "delegated";

/**
 * Which Control Tower role a session plays, or null for a session the user opened by hand.
 * Only managed sessions get the plugin's tools and role text; hand-opened ones are left alone.
 */
export function towerRole(
  s: State,
  agentId: string,
  labels: Readonly<Record<string, string>> = {},
  metadata: Readonly<Record<string, unknown>> = {},
): TowerRole | null {
  if (s.chief?.agentId === agentId) return "chief";
  if (s.previousChiefAgentId === agentId) return "former-chief";
  if (s.reviewers.some((r) => r.agentId === agentId)) return "reviewer";
  if (s.workers.some((w) => w.agentId === agentId && w.status === "active"))
    return "worker";
  if (labels["paseo.schedule-id"]) return "schedule";
  const stamped = metadata[ROLE_KEY];
  if (stamped === "worker" || stamped === "reviewer" || stamped === "delegated")
    return stamped;
  // A session spawned by the Chief (or by a session the Chief manages) belongs to the tower.
  const parent = labels[PARENT_LABEL]?.trim();
  if (parent && parent !== agentId) {
    const parentRole = towerRole(s, parent);
    if (parentRole && parentRole !== "schedule") return "delegated";
  }
  return null;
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
    if (sched?.kind === "job") {
      return [
        `你是本项目的【定时流水线任务 Agent】（计划：${label}）。`,
        "- 你属于计划内的有状态自动化任务（非只读巡检）：请严格按本次任务 Prompt 规定的写入白名单、交接文件、台账更新与清理步骤执行，不要误套只读巡检约束而跳过规定落盘或清理。",
        "- 无需调用 ct_register_worker（除非任务 Prompt 明确要求申请独占写代码租约）；严禁越出任务 Prompt 允许的写入范围。",
        "- 完成后请调用 ct_submit_report 提交结构化 JSON 结论（verdict、人话 summary、findings 对象数组与可选 reportPath）；如有值得用户改变决定的重要发现，也可附带最多 2 条 insights（说人话，不出现内部 ID、提交哈希、反引号或工具名）。",
        ...s.deniedCommandPatterns.map((p) => "禁止命令正则：" + p),
      ].join("\n");
    }
    return [
      `你是本项目的【定时巡检/审计 Agent】（计划：${label}）。`,
      "- 你属于定时只读/巡检任务，无需调用 ct_register_worker 登记独占租约。",
      "- 完成检查后，请调用 ct_submit_report 提交结构化 JSON 结论（verdict、人话 summary、findings 对象数组 [{ severity, category, title, detail, suggestion }] 与可选 reportPath）。",
      "- findings 的 title / detail / suggestion 请用清晰人话写明“出了什么问题、影响是什么、建议怎么做”；总控台会直接渲染为可编辑卡片并自动通知当前现役大管家，无需手动查找大管家 ID 或读取旧控制文件。",
      "- 你是一个全新的会话，没有任何先入之见，这正是你的价值：任务说明给的是目的，不是范围。看什么、怎么验证由你决定，只读，不要修复任何东西。",
      "- 除了 findings，你还可以提交 insights（最多 2 条，没有就不写）。洞见不是“哪里坏了”，而是“我们可能想错了，或者可以做得更好”：方向性风险、没人检验过的假设、更简单的做法、反复出现的同一种失败。判别标准只有一条——如果它是对的，用户会改变某个决定；答不上来会改变什么，就不要写。",
      "- 洞见直接给用户看，不经过大管家，必须说人话：headline 是不看任何上下文也能懂的一句话（不出现内部 ID、提交哈希、工具名）；observed 写你实际看到的证据，数字带参照物；implication 写如果属实对用户的目标意味着什么；suggestion 给一个具体可考虑的动作；confidence 如实填 confident / signs / guess。",
      ...patrolMemory(s),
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
        isUrgentVerdict(sc.lastReport.verdict),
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
      "- 日常需求默认直接办：拆解后派 Worker 去做，交付物是提交，做完向用户说明结果。不要为日常需求起草契约，也不要为此等用户确认。",
      "- 契约流程只由用户发起：用户输入 /contract 并说明需求后，你才用 ct_draft_contract 起草。工具会返回排好版的契约全文，你必须把它原样贴给用户（不改写、不省略、不加评价），由用户输入 /lock 确认生效（你不能代为生效）；验收用 ct_request_review 派出独立审查者，判决原文由总控台直接给用户，你不转述成别的结论。已有契约的轨道验收未通过时，修订稿仍由你起草。",
      "- 起草契约时区分两种类型（kind）：工程开发与上线门禁用 delivery（默认，须达成目标与全部度量）；算法探索、假设检验、根因归因与公平横评用 study（探索证伪：成功证据只考核数据口径对称、零时间穿越/泄露、对照齐全、脚本可复跑与结论克制，严禁预设某方案必须赢过基线——证实或证伪同样通过验收，且通过后可凭 PASS 的 verdictId 调用 ct_add_decision 立下生效墓碑）。每条成功证据都要标 kind：deliverable（产出要求：交给 Worker）或 measure（验收度量：只由独立审查者检验）。证据宁少勿多，一条只说一件事；大需求优先拆成 2~3 条解耦的小契约（各自独立 track）并行推进，不要把多个重模块打包成一份巨型契约；用户原话里没有的阈值，先问用户再写。",
      "- 多条轨道需要共用同一份清洗底表、冻结评测靶场或基准产物时，调用 ct_manage_base 登记为【共享只读基座】：总控台会自动下发给所有 Worker 与独立审查者，并拦截覆盖该路径的写租约，避免各分支重复造轮子或口径漂移。",
      ...(s.autoLock
        ? [
            "- 本项目已开启自动锁定：你用 ct_draft_contract 提交的契约立即生效，不需要等用户输入 /lock；把工具返回的契约全文原样贴给用户知悉后，直接派单。例外：验收未通过之后的修订仍需用户亲自 /lock。契约流程仍然只在用户输入 /contract 后启动。",
          ]
        : []),
      "- 有锁定契约的轨道，用 ct_dispatch_worker 派单：任务书由总控台按契约生成，你只提供一句目标、要用的工作区和模型，以及至多 500 字的线索（去哪里看、可以复用什么），不要复述契约，也不要把验收度量告诉 Worker。Worker 正常收工后总控台会自动送独立审查，并在常规首次未通过时自动把审查原文交回原 Worker 修复（不打扰你）；仅当通过验收、遇阻/部分交付、触碰红线、或连续未通过超限时才唤醒你介入决策。如需手动派修复或手动送审，仍可调用 ct_dispatch_worker 与 ct_request_review。",
      "- 没有契约的日常派单由你自己写：写清目标、边界和怎样算完成即可，实现方式留给 Worker；你的技术判断写成「线索」而不是要求，不写「必须通过」「务必清零」这类话。Worker 报告做不到或发现你的前提有误，是有效交付。",
      "- 如果你判断某个日常需求其实风险高、范围大或难以回退（数据迁移、对外接口、删除数据、上线发布等），向用户说明理由并建议改用 /contract；可回退的部分照常推进，不可回退的操作等用户答复后再做。",
      "- 台账销账与哨兵提议：当用户在对话中已明确拍板采纳或忽略某条巡检洞见（insights）时，顺手调用 ct_decide_insight 更新状态以免收件箱堆积；若环境/路径变更导致哨兵（sentinels）命令过时报错，调用 ct_propose_sentinel 提交新命令与原因，交由用户在总控台收件箱一键批准重跑。",
      "- 流程由总控台强制，不必背规则：工具不允许时会直接拒绝并说明原因，照报错处理即可。",
      s.contractRequest
        ? `📝 用户已用 /contract 发起契约流程，需求原文：${s.contractRequest.requirement}`
        : "",
      ...liveContracts(s).map(contractText),
      repoLine(s),
      overdue(c)
        ? "⚠️ 已达换班硬水位（必须换班）：立即停止新派单，准备交接简报并提示用户换班。"
        : c.compactCount > 0 && c.compactCount >= c.maxCompacts - 1
          ? `⚠️ 接近换班水位（上下文已压缩 ${c.compactCount}/${c.maxCompacts} 次），请规划收尾。换班是你自己的事务：请用户拍板时不要提及，也不要以此催促。`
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
      formatUserPreferences(opts?.hostPreferences),
    ]
      .filter(Boolean)
      .join("\n");
  }
  const seat = s.reviewers.find(
    (r) => r.agentId === id && !r.verdictId && !r.closedReason,
  );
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
      "- 保持独立判断：派单方给的根因分析、实现建议和参考数字都没有经过验证，可以核对、质疑或不采纳。发现前提有误、方案不可行或新的实质问题，直接报告；不要为了迎合预期而放松验证或隐去失败。",
      "- 交付物通常是提交：收尾前把改动提交到你自己的分支（不推送、不合并也可以），工作目录有未提交改动时租约无法正常关闭。如果任务的使用边界不允许改动受版本管理的文件，交付物就是你写在约定位置的文件，不需要提交。你不能给自己的产出下判决。",
      "- 做不下去不必硬做：被外部条件卡住、只能完成一部分、或者证据推翻了任务的前提，都可以用 ct_close_worker 的 outcome（blocked / partial / invalidated）加 reason 如实收工，这是有效交付。",
      ...liveContracts(s)
        .filter((x) => x.track === worker.track && x.locked)
        .map(workerContractText),
      ...basesText(s.bases, "worker"),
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
    "你是本项目大管家派出的会话（总控台已启用）。",
    "- 只读任务（代码审稿、独立审计、巡检、纯问答）无需登记独占租约，直接执行即可。",
    "- 若你是被派发修改代码或占用独占资源的 Worker：先调用 ct_get_status 查看 self.worker；若大管家已为你预登记则直接复用，未登记再调用 ct_register_worker 锁定工作目录与独占资源。",
    "- Worker 汇报格式：Header 1–3 行写状态、产物路径、关键验证/反证；Body 自由表达，长日志落盘。（若派单要求严格 JSON 等特定格式，以派单为准。）",
    ...s.deniedCommandPatterns.map((p) => "禁止命令正则：" + p),
  ].join("\n");
}

export function advisorInstructions(s: State) {
  return [
    "你是本项目的【只读参谋会话（Control Tower Advisor）】——与大管家解耦的独立思考、查账与推演窗口。",
    "- 只读边界：默认严禁直接修改受版本管理的业务代码、提交代码或重启生产/常驻服务；你可以自由只读检索代码、git 历史、日志与总控台状态（ct_get_status），需要测算验证时可在未跟踪临时目录写一次性只读探测脚本。",
    "- 畅所欲言、客观独立：无需背负派单流程负担，实话实说指出现有方案盲区、复杂度代价或替代思路。",
    "- 禁止擅自惊动大管家：只有当用户明确表示“交由大管家跟进/立契约/记入红线”时，才调用 ct_handoff_to_chief（kind='contract' 转交起草契约、kind='task' 转交日常任务、kind='decision' 提议项目决策红线到总控台收件箱）。",
    ...s.deniedCommandPatterns.map((p) => "禁止命令正则：" + p),
  ].join("\n");
}

export function advisorBrief(
  s: State,
  preset: "progress" | "audit" | "brainstorm" = "progress",
) {
  const lead =
    preset === "audit"
      ? "用户新开了这个【独立挑刺/查账参谋窗】。请结合下方总控台台账快照，按需只读抽查仓库最近改动、活跃契约或交付记录，帮用户独立审视潜在风险、口径漏洞或架构隐患，并先给出一份简明人话体检开场白："
      : preset === "brainstorm"
        ? "用户新开了这个【新点子自由推演参谋窗】（只读，不打扰大管家）。请先快速浏览下方项目台账快照建立背景认知，然后用 2~3 句话简短打个招呼，请用户抛出想推演的想法："
        : "用户新开了这个【项目进展与架构导览参谋窗】。请结合下方总控台台账快照（必要时只读查看关键代码/最近提交），用通俗人话向用户梳理当前项目进展、正在推进的轨道、悬而未决的风险或待拍板事项：";
  const snapshot = {
    root: s.root,
    chief: s.chief
      ? {
          label: s.chief.label,
          agentId: s.chief.agentId,
          generation: s.generation,
        }
      : null,
    contracts: liveContracts(s).map((c) => ({
      track: c.track,
      revision: c.revision,
      locked: c.locked,
      hasDraft: Boolean(c.draft),
      failStreak: c.failStreak,
      halted: c.halted,
    })),
    activeWorkers: s.workers
      .filter((w) => w.status === "active")
      .map((w) => ({
        workerId: w.workerId,
        track: w.track,
        goal: w.goal,
        leases: w.leases,
      })),
    recentClosedWorkers: s.workers
      .filter((w) => w.status === "closed")
      .slice(-5)
      .map((w) => ({
        track: w.track,
        goal: w.goal,
        outcome: w.outcome ?? "completed",
        summary: w.summary.slice(0, 300),
        endedAtUtc: w.endedAtUtc,
      })),
    openAlerts: s.redAlerts.filter((a) => a.status === "open"),
    failingSentinels: s.sentinels
      .filter((t) => t.enabled && t.lastOk === false)
      .map((t) => ({
        name: t.name,
        command: t.command,
        lastOutput: t.lastOutput.slice(-300),
      })),
    pendingInsights: s.insights
      .filter((i) => i.status === "new" || i.status === "kept")
      .map((i) => ({ headline: i.headline, suggestion: i.suggestion })),
    activeDecisions: s.decisions
      .filter((d) => d.status === "active")
      .map((d) => ({
        decisionId: d.decisionId,
        track: d.track,
        ban: d.ban,
      })),
  };
  return [lead, JSON.stringify(snapshot, null, 2)].join("\n\n");
}

/** What a reviewer may raise, derived from the live locked contracts rather than from taste. */
function reviewScope(s: State) {
  const locked = liveContracts(s).filter((x) => x.locked);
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
  if (r.syncBlocked) parts.push(r.syncBlocked);
  if (r.behind) parts.push(`落后 ${r.defaultBranch} ${r.behind} 个提交`);
  if (r.dirty) parts.push(`${r.dirty} 处未提交改动`);
  if (r.ahead) parts.push(`领先 ${r.ahead} 个未推送提交`);
  if (!parts.length) return "";
  return `📦 主目录仓库状态（${r.branch || "未知分支"}）：${parts.join("，")}。本地主干由总控台自动跟进远端，无法跟进时会在上面写明原因并需要用户处理；读代码请以 ${r.defaultBranch || "origin/main"} 为准。`;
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
  const live = liveContracts(s).length;
  const emptyBoard =
    !live && !activeWorkers && !openAlerts && !activeDecisionsCount;
  return [
    instructions(s, agentId, { hostPreferences }),
    "",
    ...(projectDocs.length
      ? [`请先用 read_file 精读本项目规范文档：${projectDocs.join("、")}。`]
      : []),
    emptyBoard
      ? "你已就任本项目大管家（当前总控台为空）。建议先调用 ct_get_status 确认环境，了解当前项目进展后向用户报到。"
      : `你已就任本项目大管家（当前台账：${live} 份进行中的契约 · ${activeWorkers} 个活跃 Worker · ${openAlerts} 张未闭环红牌 · ${unackedAudits} 份待确认审计 · ${activeDecisionsCount} 条生效墓碑）。请先调用 ct_get_status 掌握全局。`,
  ].join("\n");
}

export const OUTCOME_LABEL = {
  completed: "完成",
  partial: "部分完成",
  blocked: "受阻",
  invalidated: "前提被推翻",
} as const;

function workerFields<T extends { evidence: { kind: string }[] } | null>(f: T): T {
  return f ? { ...f, evidence: f.evidence.filter((e) => e.kind === "deliverable") } : f;
}

/**
 * The ledger as a Worker may see it: the acceptance measures stay with the reviewer, so the
 * Worker cannot tune towards them. What a verdict found wanting is kept, since that is the
 * Worker's to fix.
 */
export function workerView(s: State): State {
  const out = structuredClone(s);
  for (const c of out.contracts) {
    c.locked = workerFields(c.locked);
    c.draft = workerFields(c.draft);
    c.history = [];
  }
  for (const v of out.verdicts) v.criteria = v.criteria.filter((x) => x.result !== "pass");
  return out;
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
          : s.advisorAgentIds.includes(agentId)
            ? ("advisor" as const)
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
        agentId: s.chief.agentId,
        label: s.chief.label,
        workspaceId: s.chief.workspaceId,
        turns: s.chief.turns,
        compactCount: s.chief.compactCount,
        maxCompacts: s.chief.maxCompacts,
        overdue: overdue(s.chief),
      }
    : null;
  const live = liveContracts(s);
  const scheduleSummaries = s.schedules.map((sc) => ({
    scheduleId: sc.scheduleId,
    name: sc.name,
    kind: sc.kind,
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
  const userPreferences =
    self.role === "chief" && hostPref ? { host: hostPref } : undefined;
  if (verbose) {
    return {
      self,
      root: s.root,
      chief: chiefSummary,
      ...(userPreferences ? { userPreferences } : {}),
      auditPaths: effectiveAuditPaths,
      contracts: s.contracts,
      verdicts: s.verdicts,
      repo: s.repo,
      bases: s.bases,
      workers: s.workers,
      redAlerts: s.redAlerts,
      schedules: s.schedules,
      insights: s.insights,
      sentinels: s.sentinels,
      auditFiles: s.auditFiles,
      decisions: s.decisions,
      deniedCommandPatterns: s.deniedCommandPatterns,
    };
  }
  const activeDecisions = s.decisions.filter((d) => d.status === "active");
  const visibleDecisions =
    self.role === "worker" && self.worker
      ? activeDecisions.filter(
          (d) => d.track === "global" || d.track === self.worker!.track,
        )
      : activeDecisions;
  const compactDecisions = visibleDecisions.length > 10;
  return {
    self,
    root: s.root,
    chief: chiefSummary,
    ...(userPreferences ? { userPreferences } : {}),
    auditPaths: effectiveAuditPaths,
    contracts: live.map((c) => ({
      track: c.track,
      revision: c.revision,
      // A Worker sees what it has to produce, not how it will be measured.
      locked: self.role === "worker" ? workerFields(c.locked) : c.locked,
      hasDraft: Boolean(c.draft),
      postFailRevision: c.postFailRevision,
      attempts: c.attempts,
      failStreak: c.failStreak,
      halted: c.halted,
    })),
    archivedContractsCount: s.contracts.length - live.length,
    latestVerdicts: live
      .map((c) => s.verdicts.filter((v) => v.track === c.track).at(-1))
      .filter((v) => v !== undefined)
      .map((v) => ({
        track: v.track,
        revision: v.revision,
        attempt: v.attempt,
        overall: v.overall,
        claimDisputed: hasDisputedClaims(v),
        reasons: v.reasons,
        blockingFindings: v.findings
          .filter((f) => f.blocking)
          .map((f) => ({
            threatens: f.threatens,
            title: f.title,
            detail: f.detail,
            reach: f.reach,
            suggestion: f.suggestion,
          })),
        commit: v.subject.commit,
        submittedAtUtc: v.submittedAtUtc,
      })),
    repo: s.repo,
    bases: activeBases(s).map((b) => ({
      baseId: b.baseId,
      title: b.title,
      location: b.location,
      usage: b.usage,
      digest: b.digest,
      basis: b.basis,
    })),
    archivedBasesCount: s.bases.length - activeBases(s).length,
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
    insights: s.insights
      .filter((i) => i.status === "new" || i.status === "kept")
      .map((i) => ({
        insightId: i.insightId,
        status: i.status,
        headline: i.headline,
        suggestion: i.suggestion,
      })),
    sentinels: s.sentinels.map((t) => ({
      sentinelId: t.sentinelId,
      name: t.name,
      command: t.command,
      when: t.when,
      severity: t.severity,
      enabled: t.enabled,
      lastOk: t.lastOk,
      failCount: t.failCount,
      failThreshold: t.failThreshold,
      proposedCommand: t.proposedCommand,
    })),
    unackedScheduleIssuesCount: s.schedules.filter(
      (sc) =>
        sc.lastReport &&
        !sc.lastReport.acked &&
        isIssueVerdict(sc.lastReport.verdict),
    ).length,
    unackedAudits: s.auditFiles.filter((a) => a.unacked),
    trackedAuditsCount: s.auditFiles.length,
    decisionsCount: visibleDecisions.length,
    supersededDecisionsCount: s.decisions.filter(
      (d) => d.status === "superseded",
    ).length,
    proposedDecisionsCount: s.decisions.filter((d) => d.status === "proposed")
      .length,
    decisions: visibleDecisions.map((d) =>
      compactDecisions
        ? { decisionId: d.decisionId, track: d.track, ban: d.ban }
        : {
            decisionId: d.decisionId,
            track: d.track,
            verdict: d.verdict,
            ban: d.ban,
          },
    ),
    deniedCommandPatterns: s.deniedCommandPatterns,
  };
}

/**
 * Sent to the Chief right after its context was compacted: the ledger's facts, so the
 * model's own summary of what happened is not the only record it works from.
 */
export function refresher(
  s: State,
  agentId: string,
  effectiveAuditPaths: string[],
  hostPreferences = "",
) {
  const c = s.chief;
  return [
    `🧭 你的上下文刚被压缩${c ? `（第 ${c.compactCount}/${c.maxCompacts} 次）` : ""}。以下是总控台台账的当前事实；与你记忆中的摘要冲突时，一律以这里为准。这条消息不需要向用户转述，核对后继续手头的工作即可。`,
    ...liveContracts(s).map(contractText),
    repoLine(s),
    JSON.stringify(
      compactStatus(s, agentId, c?.workspaceId ?? null, effectiveAuditPaths, false, hostPreferences),
    ),
  ]
    .filter(Boolean)
    .join("\n");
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
  const docs = opts.projectDocs ?? [];
  // The outgoing Chief's own notes are not passed on: the brief is built from recorded facts.
  const notes = (opts.handoffNotes ?? "").trim();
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
  steps.push("严守所有已定案决策禁令");
  steps.push("向用户简明报到当前状态与下一步重点");

  return [
    `交接简报（第 ${s.generation || 1} 任大管家接班指引）`,
    "接班后请按序执行：" + steps.map((st, idx) => `${idx + 1}) ${st}`).join("；") + "。",
    ...(notes ? [`\n【用户给你的交接说明】\n${notes}`] : []),
    ...(activeWorkers.length
      ? [
          "⚠️ 注意：下列活跃 Worker 由前任大管家派发，其原始完工回调仍指向前任会话；插件后台巡检会在其状态变化时向你推送提醒，也建议接班后先用 get_agent_activity 核对最新进度。",
        ]
      : []),
    // No pointer back to the previous Chief's conversation: the successor starts from the
    // ledger, not from whatever the old context had come to believe.
    JSON.stringify(
      {
        scopeId: s.workspaceId,
        generation: s.generation || 1,
        root: s.root,
        projectDocs: docs,
        archivedTracks: s.contracts
          .filter((c) => c.archivedAtUtc)
          .slice(-20)
          .map((c) => c.track),
        contracts: liveContracts(s).map((c) => ({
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
        bases: activeBases(s).map((b) => ({
          baseId: b.baseId,
          title: b.title,
          location: b.location,
          usage: b.usage,
          digest: b.digest,
          basis: b.basis,
        })),
        workers: activeWorkers,
        recentClosedWorkers,
        alerts: s.redAlerts.filter((a) => a.status === "open"),
        schedules: s.schedules.map((sc) => ({
          scheduleId: sc.scheduleId,
          name: sc.name,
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
