import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  defineAgentTool,
  execCommand,
  type PluginServerContext,
  type PluginHandlerContext,
} from "@getpaseo/plugin/server";
import {
  settings,
  control,
  changes,
  overview,
  inputs,
  toolInputs,
  actionSchema,
  type Action,
  type ScheduleFinding,
  type State,
} from "./shared/contracts";
import {
  apply,
  crown,
  overdue,
  instructions,
  crownGreeting,
  compactStatus,
  brief,
} from "./server/model";
import { Store } from "./server/store";
import { inspect, normalizeAuditPath, detectProjectDocs } from "./server/audit";
import {
  cliControlSchedule,
  cliCreateSchedule,
  cliUpdateSchedule,
  fetchProjectSchedules,
  mergeScheduleRecord,
  shouldNotifyChief,
} from "./server/schedules";

function normRoot(p: string) {
  return p.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

export default function contribute(server: PluginServerContext) {
  const home = process.env.PASEO_HOME || join(homedir(), ".paseo");
  const store = new Store(join(home, "plugin-data", "paseo-control-tower"));
  const prefs = server.registerSettings(settings);
  async function config() {
    const state = await prefs.read();
    if (state.status !== "ready") throw Error(state.error);
    return state.values;
  }
  const rotating = new Set<string>();
  const pendingChief = new Map<
    string,
    { agentId: string; workspaceId: string; title: string }
  >();
  const known = new Map<string, PluginHandlerContext["paseo"]>();
  const workspaceToScope = new Map<string, string>();
  const scopeRoot = new Map<string, string>();
  const agentScheduleMeta = new Map<
    string,
    { scheduleId: string; runId?: string }
  >();
  const syncingSchedules = new Set<string>();

  function formatScheduleAlert(
    name: string,
    verdict: string,
    summary: string,
    findings: ScheduleFinding[],
    reportPath: string | null,
    error: string | null,
  ) {
    const lines = [
      `⏰ [定时计划汇报] ${name} · ${verdict}`,
      summary ? `摘要：${summary}` : "",
      error ? `错误：${error}` : "",
      ...findings.slice(0, 4).map((f, i) => {
        const parts = [`[${f.severity}/${f.category}] ${f.title}`];
        if (f.detail) parts.push(f.detail);
        if (f.suggestion) parts.push(`建议：${f.suggestion}`);
        return `${i + 1}. ${parts.join(" — ")}`;
      }),
      reportPath ? `报告路径：${reportPath}` : "",
      "请审阅上述发现，并用简洁人话向用户汇报（必要时转为红牌或派单处置）。",
    ].filter(Boolean);
    return lines.join("\n");
  }

  async function syncProjectSchedules(
    scopeId: string,
    paseo: PluginHandlerContext["paseo"],
    rootOverride?: string,
  ) {
    if (syncingSchedules.has(scopeId)) return store.read(scopeId);
    const current = store.read(scopeId);
    const root = rootOverride || current.root || scopeRoot.get(scopeId) || "";
    if (!root) return current;
    syncingSchedules.add(scopeId);
    try {
      const details = await fetchProjectSchedules(root, home);
      const notifications: Array<{
        chiefAgentId: string;
        message: string;
      }> = [];
      const nowMs = Date.now();
      const updated = store.update(scopeId, (s) => {
        if (!s.root && root) s.root = root;
        const prevMap = new Map(s.schedules.map((sc) => [sc.scheduleId, sc]));
        const nextList = details.map((d) => {
          const prev = prevMap.get(d.id);
          const merged = mergeScheduleRecord(d, prev, root);
          const rep = merged.lastReport;
          if (rep?.runId && rep.runId !== merged.lastNotifiedRunId) {
            const endedMs = rep.endedAtUtc ? Date.parse(rep.endedAtUtc) : nowMs;
            const isHistoricalFirstDiscovery =
              !prev && Number.isFinite(endedMs) && nowMs - endedMs > 15 * 60000;
            if (isHistoricalFirstDiscovery) {
              // Avoid spamming Chief on first sync of older runs; still visible in panel.
              merged.lastNotifiedRunId = rep.runId;
            } else if (
              s.chief &&
              shouldNotifyChief(merged.notifyPolicy, rep.verdict)
            ) {
              merged.lastNotifiedRunId = rep.runId;
              notifications.push({
                chiefAgentId: s.chief.agentId,
                message: formatScheduleAlert(
                  merged.name || merged.scheduleId,
                  rep.verdict,
                  rep.summary,
                  rep.findings,
                  rep.reportPath,
                  rep.error,
                ),
              });
            }
          }
          return merged;
        });
        // Preserve ad-hoc tool-submitted reports that are not backed by a cron schedule
        const syncedIds = new Set(nextList.map((sc) => sc.scheduleId));
        for (const oldSc of s.schedules) {
          if (
            !syncedIds.has(oldSc.scheduleId) &&
            oldSc.lastReport?.source === "tool" &&
            !oldSc.cron
          ) {
            nextList.push(oldSc);
          }
        }
        s.schedules = nextList;
      });
      for (const n of notifications) {
        try {
          await paseo.agents
            .ref(n.chiefAgentId)
            .send(n.message, { activeTurnBehavior: "queue" });
        } catch (e) {
          console.warn("Control Tower schedule notify chief", e);
        }
      }
      return updated;
    } catch (e) {
      console.warn("Control Tower schedule sync", scopeId, e);
      return store.read(scopeId);
    } finally {
      syncingSchedules.delete(scopeId);
    }
  }

  function remember(scopeId: string, paseo: PluginHandlerContext["paseo"]) {
    known.set(scopeId, paseo);
  }

  async function resolveScope(
    workspaceId: string,
    paseo: PluginHandlerContext["paseo"],
    defaults: string[] = [],
  ) {
    let scopeId = workspaceToScope.get(workspaceId) ?? workspaceId;
    let root = scopeRoot.get(scopeId) ?? "";
    try {
      const ws = await paseo.workspaces.ref(workspaceId).refresh();
      if (ws) {
        scopeId = ws.projectId ? "project:" + ws.projectId : workspaceId;
        root = ws.projectRootPath || ws.workspaceDirectory || root;
        workspaceToScope.set(workspaceId, scopeId);
        if (root) scopeRoot.set(scopeId, root);
      }
    } catch (e) {
      console.warn("Control Tower workspace lookup", workspaceId, e);
    }
    remember(scopeId, paseo);

    // Seamless one-time migration from legacy workspaceId-keyed state to project-scoped state.
    if (scopeId !== workspaceId && !store.exists(scopeId)) {
      let migrated = store.migrate(workspaceId, scopeId, root);
      if (!migrated && root) {
        const targetNorm = normRoot(root);
        const candidates = store
          .all()
          .filter(
            (s) =>
              !s.workspaceId.startsWith("project:") &&
              s.root &&
              normRoot(s.root) === targetNorm,
          );
        const best =
          candidates.find((s) => s.chief !== null) ??
          candidates.find(
            (s) =>
              s.hypotheses.length ||
              s.decisions.length ||
              s.redAlerts.length ||
              s.workers.some((w) => w.status === "active"),
          );
        if (best) migrated = store.migrate(best.workspaceId, scopeId, root);
      }
      if (!migrated && root && store.exists(scopeId)) {
        store.update(
          scopeId,
          (s) => {
            if (!s.root) s.root = root;
          },
          defaults,
        );
      }
    }

    if (root && store.exists(scopeId) && !store.read(scopeId).root) {
      store.update(
        scopeId,
        (s) => {
          if (!s.root) s.root = root;
        },
        defaults,
      );
    }
    return { scopeId, root };
  }

  function effectiveAuditPaths(s: State, globalPaths: string[]) {
    return Array.from(new Set([...globalPaths, ...s.auditPaths]));
  }

  const title = "👑 大管家 | Control Tower";

  async function dispatch(
    callerWorkspaceId: string,
    a: Action,
    { paseo }: PluginHandlerContext,
    caller?: string,
  ) {
    const cfg = await config();
    const { scopeId, root: resolvedRoot } = await resolveScope(
      callerWorkspaceId,
      paseo,
      cfg.deniedCommandPatterns,
    );
    if (
      rotating.has(scopeId) &&
      !["get_status", "prepare_handoff"].includes(a.op)
    )
      throw Error("正在换班");
    if (a.op === "rotate") {
      const snapshot = store.read(scopeId);
      const old = snapshot.chief;
      if (old?.agentId !== a.agentId) throw Error("大管家已变更");
      rotating.add(scopeId);
      try {
        const prev = (await paseo.agents.ref(old.agentId).refresh())?.agent;
        if (!prev) throw Error("找不到现役会话");
        const targetWorkspaceId = old.workspaceId || callerWorkspaceId;
        const nextGen = (snapshot.generation || 1) + 1;
        const nextTitle = cfg.autoRename
          ? `👑 大管家 #${nextGen} | Control Tower`
          : `Chief #${nextGen} · Control Tower`;
        const agentId = randomUUID();
        pendingChief.set(scopeId, {
          agentId,
          workspaceId: targetWorkspaceId,
          title: nextTitle,
        });
        const next = await paseo.workspaces
          .ref(targetWorkspaceId)
          .agents.create({
            agentId,
            config: {
              provider: prev.model
                ? prev.provider + "/" + prev.model
                : prev.provider,
              ...(prev.currentModeId ? { modeId: prev.currentModeId } : {}),
              ...(prev.thinkingOptionId
                ? { thinkingOptionId: prev.thinkingOptionId }
                : {}),
            },
            title: nextTitle,
          });
        const prevGeneration = snapshot.generation || 1;
        const prevPriorChief = snapshot.previousChiefAgentId;
        const prevNotes = snapshot.handoffNotes;
        const effectiveNotes = a.notes?.trim() || prevNotes || "";
        const state = store.update(scopeId, (s) => {
          if (s.chief?.agentId !== old.agentId) throw Error("大管家已变更");
          s.generation = nextGen;
          s.previousChiefAgentId = old.agentId;
          s.handoffNotes = "";
          crown(s, next.id, nextTitle, cfg, targetWorkspaceId);
        });
        const handoff = brief(state, {
          previousChiefAgentId: old.agentId,
          projectDocs: detectProjectDocs(state.root || resolvedRoot),
          handoffNotes: effectiveNotes,
        });
        try {
          // Role instructions are already injected via agent.open.before; send handoff brief only.
          await next.send(handoff);
        } catch (error) {
          store.update(scopeId, (s) => {
            if (s.chief?.agentId === next.id) {
              s.chief = old;
              s.generation = prevGeneration;
              s.previousChiefAgentId = prevPriorChief;
              s.handoffNotes = prevNotes;
            }
          });
          throw error;
        }
        if (cfg.autoPin) {
          try {
            const wsRef = paseo.workspaces.ref(targetWorkspaceId);
            if (typeof wsRef.setPinned === "function") {
              await wsRef.setPinned(true);
            }
          } catch (e) {
            console.warn("Control Tower pin chief workspace", targetWorkspaceId, e);
          }
        }
        if (a.archivePrevious) {
          try {
            await paseo.agents.ref(old.agentId).archive();
          } catch (e) {
            console.warn("Control Tower archive previous chief", old.agentId, e);
          }
        }
        return { state: store.read(scopeId), brief: handoff };
      } finally {
        rotating.delete(scopeId);
        pendingChief.delete(scopeId);
      }
    }

    if (a.op === "sync_schedules") {
      const synced = await syncProjectSchedules(scopeId, paseo, resolvedRoot);
      return { state: synced };
    }

    if (a.op === "manage_schedule") {
      const d = a.data;
      const rootDir = store.read(scopeId).root || resolvedRoot;
      if (d.action === "create") {
        if (!rootDir) throw Error("缺少项目根目录，无法创建定时计划");
        const createdId = await cliCreateSchedule(home, {
          name: d.name,
          cron: d.cron,
          timezone: d.timezone,
          cwd: rootDir,
          provider: d.provider || undefined,
          prompt: d.prompt,
        });
        store.update(scopeId, (s) => {
          s.schedules.push({
            scheduleId: createdId,
            name: d.name,
            cron: d.cron,
            timezone: d.timezone,
            provider: d.provider ?? "",
            status: "active",
            prompt: d.prompt,
            nextRunAtUtc: null,
            lastRunAtUtc: null,
            notifyPolicy: d.notifyPolicy,
            lastNotifiedRunId: null,
            lastReport: null,
          });
        });
        const synced = await syncProjectSchedules(scopeId, paseo, rootDir);
        return { state: synced };
      }
      if (d.action === "update") {
        await cliUpdateSchedule(home, {
          scheduleId: d.scheduleId,
          name: d.name,
          cron: d.cron,
          timezone: d.timezone,
          provider: d.provider,
          prompt: d.prompt,
        });
        if (d.notifyPolicy) {
          store.update(scopeId, (s) => apply(s, a, cfg));
        }
        const synced = await syncProjectSchedules(scopeId, paseo, rootDir);
        return { state: synced };
      }
      if (
        d.action === "pause" ||
        d.action === "resume" ||
        d.action === "run_once" ||
        d.action === "delete"
      ) {
        await cliControlSchedule(home, d.action, d.scheduleId);
        if (d.action === "delete") {
          store.update(scopeId, (s) => apply(s, a, cfg));
        }
        const synced = await syncProjectSchedules(scopeId, paseo, rootDir);
        return { state: synced };
      }
    }

    let workerWorkspaceId: string | undefined;
    let workerStatus: string | null = null;
    let actionToApply: Action = a;
    let inspectedAudit: State["auditFiles"][number] | null = null;
    let normalizedReportPath: string | null | undefined;
    const schedMeta = caller ? agentScheduleMeta.get(caller) : undefined;

    if (a.op === "submit_report") {
      const d = inputs.submit_report.parse(a.data);
      const rootDir = store.read(scopeId).root || resolvedRoot;
      normalizedReportPath = d.reportPath
        ? normalizeAuditPath(rootDir, d.reportPath)
        : null;
    }

    if (a.op === "crown" || a.op === "register_worker") {
      const agentId =
        a.op === "crown"
          ? a.agentId
          : inputs.register_worker.parse(a.data).agentId;
      const ref = paseo.agents.ref(agentId);
      const refreshed = await ref.refresh();
      if (!ref.workspaceId || ref.archivedAt)
        throw Error("会话不存在或已归档");
      const agentScope = await resolveScope(
        ref.workspaceId,
        paseo,
        cfg.deniedCommandPatterns,
      );
      if (agentScope.scopeId !== scopeId)
        throw Error("会话不属于当前项目");
      if (a.op === "crown") {
        actionToApply = {
          ...a,
          workspaceId: a.workspaceId ?? ref.workspaceId,
        };
      } else {
        workerWorkspaceId = ref.workspaceId;
        workerStatus = refreshed?.agent.status ?? ref.status ?? null;
      }
    }

    if (a.op === "ack_audit") {
      const d = inputs.ack_audit.parse(a.data);
      const current = store.read(scopeId, cfg.deniedCommandPatterns);
      const rootDir = current.root || resolvedRoot;
      const normalized = normalizeAuditPath(rootDir, d.path);
      actionToApply = {
        op: "ack_audit",
        data: { path: normalized, sha256: d.sha256 },
      };
      const existing = current.auditFiles.find((x) => x.path === normalized);
      if (!existing && rootDir) {
        try {
          const found = await inspect(rootDir, normalized);
          if (found.sha256 !== d.sha256)
            throw Error(
              `审计文件内容哈希不匹配（当前文件 SHA-256 为 ${found.sha256.slice(0, 12)}…），请重新阅读后再确认`,
            );
          inspectedAudit = found;
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code === "ENOENT") {
            throw Error(
              `未找到审计文件（${normalized}）。请确认相对路径正确，或在总控台配置监听路径`,
            );
          }
          throw e;
        }
      }
    }

    let newBinding = false;
    const state = store.update(
      scopeId,
      (s) => {
        if (
          caller &&
          !["get_status", "prepare_handoff", "submit_report"].includes(
            actionToApply.op,
          ) &&
          s.chief?.agentId !== caller
        ) {
          const ownClose =
            actionToApply.op === "close_worker" &&
            s.workers.some(
              (w) =>
                w.agentId === caller &&
                w.workerId ===
                  inputs.close_worker.parse(actionToApply.data).workerId,
            );
          const ownRegister =
            actionToApply.op === "register_worker" &&
            inputs.register_worker.parse(actionToApply.data).agentId === caller;
          if (!ownClose && !ownRegister)
            throw Error("此操作需要现役大管家身份");
        }
        if (
          rotating.has(scopeId) &&
          !["get_status", "prepare_handoff"].includes(actionToApply.op)
        )
          throw Error("正在换班");
        if (resolvedRoot) s.root = resolvedRoot;
        if (inspectedAudit) {
          s.auditFiles = s.auditFiles.filter(
            (v) => v.path !== inspectedAudit!.path,
          );
          s.auditFiles.push(inspectedAudit);
        }
        newBinding =
          actionToApply.op === "crown" &&
          s.chief?.agentId !== actionToApply.agentId;
        apply(s, actionToApply, cfg, {
          workerWorkspaceId,
          workerStatus,
          scheduleId: schedMeta?.scheduleId,
          scheduleRunId: schedMeta?.runId,
          callerAgentId: caller,
          normalizedReportPath,
        });
      },
      cfg.deniedCommandPatterns,
    );

    if (actionToApply.op === "crown") {
      if (newBinding)
        await paseo.agents
          .ref(actionToApply.agentId)
          .send(
            crownGreeting(
              state,
              actionToApply.agentId,
              detectProjectDocs(state.root || resolvedRoot),
              cfg.chiefPreferences,
            ),
            { activeTurnBehavior: "queue" },
          );
      if (cfg.autoPin && state.chief?.workspaceId) {
        try {
          const wsRef = paseo.workspaces.ref(state.chief.workspaceId);
          if (typeof wsRef.setPinned === "function") {
            await wsRef.setPinned(true);
          }
        } catch (e) {
          console.warn(
            "Control Tower pin chief workspace",
            state.chief.workspaceId,
            e,
          );
        }
      }
      if (cfg.autoRename)
        await execCommand(
          "paseo",
          [
            "agent",
            "update",
            actionToApply.agentId,
            "--name",
            title,
            "--home",
            home,
          ],
          { timeout: 12000 },
        );
    }
    if (actionToApply.op === "submit_report") {
      const d = inputs.submit_report.parse(actionToApply.data);
      const sid = d.scheduleId ?? schedMeta?.scheduleId ?? "manual-audit";
      const sched = state.schedules.find((x) => x.scheduleId === sid);
      const rep = sched?.lastReport;
      const shouldNotify =
        d.notifyChief ??
        (sched ? shouldNotifyChief(sched.notifyPolicy, d.verdict) : true);
      if (
        shouldNotify &&
        state.chief &&
        state.chief.agentId !== caller &&
        rep?.runId &&
        sched?.lastNotifiedRunId !== rep.runId
      ) {
        store.update(scopeId, (s) => {
          const target = s.schedules.find((x) => x.scheduleId === sid);
          if (target && rep.runId) target.lastNotifiedRunId = rep.runId;
        });
        try {
          await paseo.agents
            .ref(state.chief.agentId)
            .send(
              formatScheduleAlert(
                sched?.name || sid,
                d.verdict,
                d.summary,
                rep.findings,
                rep.reportPath,
                null,
              ),
              { activeTurnBehavior: "queue" },
            );
        } catch (e) {
          console.warn("Control Tower submit_report notify chief", e);
        }
      }
    }
    if (actionToApply.op === "set_audit_paths") {
      void scan();
    }
    return {
      state,
      brief:
        actionToApply.op === "prepare_handoff"
          ? brief(state, {
              previousChiefAgentId: state.chief?.agentId,
              projectDocs: detectProjectDocs(state.root || resolvedRoot),
              handoffNotes: state.handoffNotes,
            })
          : undefined,
    };
  }

  server.handle(control, ({ workspaceId, action }, ctx) =>
    dispatch(workspaceId, action, ctx),
  );

  server.handle(changes, async ({ workspaceId }, { signal, push, paseo }) => {
    const cfg = await config();
    const { scopeId } = await resolveScope(
      workspaceId,
      paseo,
      cfg.deniedCommandPatterns,
    );
    if (signal.aborted) return;
    let pending = Promise.resolve();
    const emit = (s: State) => {
      pending = pending
        .then(() => push(s))
        .catch((e) => console.error("State stream", e));
    };
    store.events.on(scopeId, emit);
    signal.addEventListener(
      "abort",
      () => store.events.off(scopeId, emit),
      { once: true },
    );
    const currentState = store.read(scopeId, cfg.deniedCommandPatterns);
    emit(currentState);
    if (currentState.root || scopeRoot.get(scopeId)) {
      void syncProjectSchedules(scopeId, paseo, scopeRoot.get(scopeId));
    }
    await new Promise<void>((resolve) =>
      signal.addEventListener("abort", () => resolve(), { once: true }),
    );
  });

  function readOverviewStates(): State[] {
    const allStates = store.all();
    const projectRoots = new Set(
      allStates
        .filter((s) => s.workspaceId.startsWith("project:") && s.root)
        .map((s) => normRoot(s.root)),
    );
    return allStates
      .filter(
        (s) =>
          s.workspaceId.startsWith("project:") ||
          !s.root ||
          !projectRoots.has(normRoot(s.root)),
      )
      .sort((a, b) => {
        const ac = a.chief ? 1 : 0;
        const bc = b.chief ? 1 : 0;
        if (ac !== bc) return bc - ac;
        return a.workspaceId.localeCompare(b.workspaceId);
      });
  }

  server.handle(overview, async (_input, { signal, push }) => {
    if (signal.aborted) return;
    let pending = Promise.resolve();
    const emit = () => {
      pending = pending
        .then(() => push(readOverviewStates()))
        .catch((e) => console.error("Overview stream", e));
    };
    store.events.on("*", emit);
    signal.addEventListener(
      "abort",
      () => store.events.off("*", emit),
      { once: true },
    );
    emit();
    await new Promise<void>((resolve) =>
      signal.addEventListener("abort", () => resolve(), { once: true }),
    );
  });

  const tools = Object.entries(toolInputs).map(([op, input]) =>
    defineAgentTool({
      name: "ct_" + op,
      input,
      description: (
        {
          get_status:
            "Read your own role/workerId (self), chief thresholds, active workers, open alerts, hypotheses, pending audits, and decisions. Pass verbose=true for full history.",
          register_worker:
            "Register a write/exclusive-resource Worker (same project, including worktrees) and reserve exclusive leases. Read-only reviewers/auditors do NOT need to register.",
          close_worker:
            "Record outcome summary and release the worker's exclusive resource leases.",
          manage_hypothesis:
            "Set or remove a primary track hypothesis and its falsification (kill) criteria.",
          manage_alert:
            "Open (optionally with a readable custom alertId) or resolve a governance red alert.",
          ack_audit:
            "Acknowledge an audit report by path and exact SHA-256 hash after reading it (supports tracked or project-local report paths).",
          add_decision:
            "Append an immutable, evidence-backed decision tombstone and ban rule. Optionally pass track and supersedes: [oldDecisionId] to archive outdated decisions superseded by this one.",
          supersede_decision:
            "Mark an outdated decision tombstone as superseded (keeps audit history intact while removing it from active context and handoff briefs).",
          prepare_handoff:
            "Generate the structured handoff brief for rotating to a new Chief. Optionally pass notes (e.g., user style preferences, implicit agreements, top priorities) to persist for the incoming Chief.",
          submit_report:
            "Submit a structured JSON patrol/audit report (verdict, plain-language summary, findings: [{ severity, category, title, detail, suggestion }], optional reportPath) to Control Tower. Renders editable finding cards and routes alerts to the active Chief.",
        } as Record<string, string>
      )[op],
      async execute(data, ctx) {
        const id = ctx.agent.workspaceId;
        if (!id) throw Error("缺少工作区");
        const cfg = await config();
        const result = await dispatch(
          id,
          actionSchema.parse({ op, data }),
          ctx,
          ctx.agent.id,
        );
        if (op === "get_status") {
          const verbose = Boolean((data as { verbose?: boolean }).verbose);
          const summary = compactStatus(
            result.state,
            ctx.agent.id,
            ctx.agent.workspaceId,
            effectiveAuditPaths(result.state, cfg.auditPaths),
            verbose,
            cfg.chiefPreferences,
          );
          const prompt = instructions(result.state, ctx.agent.id, {
            scheduleId: agentScheduleMeta.get(ctx.agent.id)?.scheduleId,
            hostPreferences: cfg.chiefPreferences,
          });
          return {
            text:
              (prompt ? prompt + "\n" : "") + JSON.stringify(summary),
            structuredContent: { ...result, self: summary.self },
          };
        }
        return {
          text: result.brief ?? "已保存",
          structuredContent: result,
        };
      },
    }),
  );

  server.addHook("agent.open.before", async ({ request }, ctx) => {
    if (!request.workspaceId || request.purpose === "history") return;
    const cfg = await config();
    const { scopeId } = await resolveScope(
      request.workspaceId,
      ctx.paseo,
      cfg.deniedCommandPatterns,
    );
    const s = store.read(scopeId, cfg.deniedCommandPatterns);
    const pending = pendingChief.get(scopeId);
    if (pending?.agentId === request.agentId)
      crown(s, request.agentId, pending.title, cfg, pending.workspaceId);
    const scheduleId = request.labels?.["paseo.schedule-id"];
    const scheduleRunId = request.labels?.["paseo.schedule-run"];
    if (scheduleId) {
      agentScheduleMeta.set(request.agentId, {
        scheduleId,
        runId: scheduleRunId,
      });
    }
    const prompt = instructions(s, request.agentId, {
      scheduleId,
      hostPreferences: cfg.chiefPreferences,
    });
    return {
      ...request,
      tools: [...request.tools, ...tools],
      appendSystemPrompt: prompt
        ? [...(request.appendSystemPrompt ?? []), prompt]
        : request.appendSystemPrompt,
    };
  });

  server.addHook("agent.turn.before", async ({ agent, turnId }, ctx) => {
    if (!agent.workspaceId) return;
    const scopeId = ctx?.paseo
      ? (await resolveScope(agent.workspaceId, ctx.paseo)).scopeId
      : (workspaceToScope.get(agent.workspaceId) ?? agent.workspaceId);
    if (!store.exists(scopeId)) return;
    store.update(scopeId, (s) => {
      const c = s.chief;
      if (c?.agentId === agent.id && (!turnId || turnId !== c.lastTurn)) {
        c.turns++;
        c.lastTurn = turnId;
        c.handoffRequired = overdue(c);
      }
    });
  });

  server.addHook("agent.turn.after", async ({ agent, turnId }, ctx) => {
    const id = agent.workspaceId;
    if (!id || !turnId || !ctx?.paseo) return;
    const { scopeId } = await resolveScope(id, ctx.paseo);
    if (store.read(scopeId).chief?.agentId !== agent.id) return;
    const page = await ctx.paseo.agents
      .ref(agent.id)
      .timeline.refetch({ direction: "tail", limit: 1, wholeTurns: true });
    const count = page.entries.filter(
      (e) =>
        e.turnId === turnId &&
        e.item.type === "compaction" &&
        e.item.status === "completed",
    ).length;
    if (count)
      store.update(scopeId, (s) => {
        const c = s.chief;
        if (c?.agentId === agent.id && c.lastCompactTurn !== turnId) {
          c.lastCompactTurn = turnId;
          c.compactCount += count;
          c.handoffRequired = overdue(c);
        }
      });
  });

  async function check(
    id: string | null,
    command: string,
    paseo?: PluginHandlerContext["paseo"],
  ) {
    if (!id) return;
    const cfg = await config();
    const scopeId = paseo
      ? (await resolveScope(id, paseo, cfg.deniedCommandPatterns)).scopeId
      : (workspaceToScope.get(id) ?? id);
    for (const p of store.read(scopeId, cfg.deniedCommandPatterns)
      .deniedCommandPatterns)
      if (new RegExp(p).test(command))
        throw Error("Control Tower 命令禁令：" + p);
  }

  server.addHook("terminal.create.before", async ({ request: r }, ctx) => {
    if (r.source === "agent")
      await check(
        r.workspaceId,
        [r.command, ...r.args, r.input].filter(Boolean).join(" "),
        ctx?.paseo,
      );
  });

  server.addHook("command.run.before", async ({ request: r }, ctx) =>
    check(r.workspaceId, r.command, ctx?.paseo),
  );

  let scanning = false,
    closed = false,
    scanTick = 0;

  async function scan() {
    if (scanning || closed) return;
    scanning = true;
    scanTick++;
    try {
      const cfg = await config();
      const allStates = store.all();
      const projectRoots = new Set(
        allStates
          .filter((s) => s.workspaceId.startsWith("project:") && s.root)
          .map((s) => normRoot(s.root)),
      );

      for (const s of allStates) {
        // Skip legacy workspace files superseded by a migrated project scope.
        if (
          !s.workspaceId.startsWith("project:") &&
          s.root &&
          projectRoots.has(normRoot(s.root))
        )
          continue;

        if (s.chief && overdue(s.chief) && !s.chief.handoffRequired)
          store.update(s.workspaceId, (x) => {
            if (x.chief) x.chief.handoffRequired = true;
          });

        const paseo = known.get(s.workspaceId);

        // Worker liveness & completion transition watcher (routes updates to current Chief even after rotation).
        if (paseo) {
          for (const w of s.workers.filter((x) => x.status === "active")) {
            if (closed) return;
            try {
              const info = await paseo.agents.ref(w.agentId).refresh();
              const currentStatus = !info
                ? "missing"
                : info.agent.archivedAt
                  ? "archived"
                  : info.agent.status;
              let reason: string | null = null;
              if (!info) reason = "找不到对应会话";
              else if (info.agent.archivedAt) reason = "会话已归档";
              else if (
                info.agent.status === "closed" ||
                info.agent.status === "error"
              )
                reason = `会话状态为 ${info.agent.status}`;

              const transitionedFromRunning =
                w.lastObservedStatus === "running" &&
                currentStatus !== "running";

              if (
                (w.staleReason ?? null) !== reason ||
                (w.lastObservedStatus ?? null) !== currentStatus
              ) {
                const updated = store.update(s.workspaceId, (x) => {
                  const target = x.workers.find(
                    (item) => item.workerId === w.workerId,
                  );
                  if (target && target.status === "active") {
                    target.staleReason = reason;
                    target.lastObservedStatus = currentStatus;
                  }
                });
                if (transitionedFromRunning && updated.chief) {
                  await paseo.agents
                    .ref(updated.chief.agentId)
                    .send(
                      `🔔 Worker 状态更新：[${w.track}] ${w.goal}（agentId=${w.agentId}，workerId=${w.workerId}）已由 running 变为 ${currentStatus}。请用 get_agent_activity 验收结果，完工后及时调用 ct_close_worker 释放租约。`,
                      { activeTurnBehavior: "queue" },
                    );
                }
              }
            } catch (e) {
              console.warn("Worker liveness check", w.agentId, e);
            }
          }
        }

        if (!s.root) continue;
        if (paseo && scanTick % 2 === 1) {
          await syncProjectSchedules(s.workspaceId, paseo, s.root);
          if (closed) return;
        }
        const pathsToWatch = effectiveAuditPaths(s, cfg.auditPaths);
        for (const path of pathsToWatch) {
          try {
            const a = await inspect(s.root, path);
            if (closed) return;
            let changed = false;
            const updated = store.update(s.workspaceId, (x) => {
              const old = x.auditFiles.find((v) => v.path === a.path);
              if (old?.sha256 === a.sha256) {
                old.mtimeUtc = a.mtimeUtc;
                return;
              }
              if (old?.unacked)
                apply(
                  x,
                  {
                    op: "manage_alert",
                    data: {
                      action: "open",
                      severity: "critical",
                      source: a.path,
                      summary:
                        "未确认的审计已被替换：" +
                        old.verdict +
                        " · " +
                        old.sha256,
                    },
                  },
                  cfg,
                );
              changed = true;
              x.auditFiles = x.auditFiles.filter((v) => v.path !== a.path);
              x.auditFiles.push(a);
            });
            if (changed && a.unacked && cfg.notifyChief && updated.chief)
              await paseo?.agents
                .ref(updated.chief.agentId)
                .send(
                  `新审计待确认：${a.path} · ${a.verdict}（请精读后调用 ct_ack_audit 确认哈希 ${a.sha256}）`,
                  { activeTurnBehavior: "queue" },
                );
          } catch (e) {
            if ((e as NodeJS.ErrnoException).code !== "ENOENT")
              console.error("Audit", path, e);
          }
        }
      }
    } catch (e) {
      console.error("Audit scan", e);
    } finally {
      scanning = false;
    }
  }

  const timer = setInterval(() => void scan(), 30000);
  console.info(
    "Control Tower ready: project-scoped RPC, schedule governance, lifecycle and 10 agent tools",
  );
  return () => {
    closed = true;
    clearInterval(timer);
    store.events.removeAllListeners();
  };
}
