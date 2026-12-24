import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { open as openFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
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
  pillStates,
  inputs,
  toolInputs,
  handoffInputSchema,
  actionSchema,
  userOnlyOps,
  type Action,
  type PillScopeSummary,
  type Sentinel,
  type State,
} from "./shared/contracts";
import {
  HANDOFF_ONLY_OPS,
  activeBases,
  contractOf,
  draftText,
  dedupeFindings,
  hasDisputedClaims,
  insightText,
  isPartialDeliverableSlice,
  isUnsupportedReviewerProvider,
  liveContracts,
  oversizedContractHint,
  providerFamily,
  rankToolCapableProviders,
  recheckBrief,
  scopedWorkersSinceLastReview,
  workerBrief,
  fixBrief,
  contractText,
  reviewerMode,
  reviewBrief,
  shouldAutoFix,
  shouldAutoReview,
  verdictText,
  worthWaking,
} from "./server/governance";
import {
  changeSize,
  defaultRemoteBranch,
  fetchRemote,
  inspectRepo,
  isCommitMerged,
  isWorktreeIntegrated,
  remoteBaseRef,
  removeReviewCheckout,
  resolveCommit,
  reviewCheckout,
  worktreeDelivery,
} from "./server/repo";
import {
  apply,
  crown,
  overdue,
  instructions,
  advisorInstructions,
  advisorBrief,
  extractInlineContractRequest,
  settleAutoLockContractRequest,
  towerRole,
  ROLE_KEY,
  crownGreeting,
  compactStatus,
  workerView,
  refresher,
  brief,
} from "./server/model";
import { Store } from "./server/store";
import { normalizeAuditPath, detectProjectDocs } from "./server/audit";
import {
  cliControlSchedule,
  cliCreateSchedule,
  cliUpdateSchedule,
  fetchAllSchedules,
  fetchProjectSchedules,
  filterSchedulesForRoot,
  formatScheduleAlert,
  mergeScheduleRecord,
  resolveRunFailure,
  shouldNotifyChief,
  type RawScheduleDetail,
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
  // Sessions spawned by a tower member stay managed on reopen even after Chief steps down,
  // without mutating request.metadata inside agent.open.before (which Paseo forbids).
  // Maps agentId -> scopeId so background cleanup can archive closed delegated sessions.
  const delegatedAgents = new Map<string, string>();
  const seenInlineContract = new Set<string>();
  const WORKER_IDLE_GRACE_MS = 25000;
  const WORKER_ARCHIVE_GRACE_MS = 2 * 60000;
  const known = new Map<string, PluginHandlerContext["paseo"]>();

  async function archiveAgentSafe(
    paseo: PluginHandlerContext["paseo"],
    agentId: string,
    label: string,
  ): Promise<boolean> {
    const ref = paseo.agents.ref(agentId);
    if (typeof ref.archive !== "function") return false;
    try {
      await ref.archive();
      return true;
    } catch (e) {
      const msg = String((e as Error)?.message ?? e);
      if (/not found|already archived|404/i.test(msg)) return true;
      console.warn(`Control Tower archive ${label} agent`, agentId, e);
      return false;
    }
  }

  async function syncInlineContract(
    scopeId: string,
    chiefId: string,
    paseo: PluginHandlerContext["paseo"] | undefined,
    expectedTurnId?: string | null,
  ) {
    if (!paseo) return;
    try {
      const timeline = paseo.agents.ref(chiefId).timeline;
      if (!timeline?.refetch) return;
      const page = await timeline.refetch({
        direction: "tail",
        limit: 2,
        wholeTurns: true,
      });
      const entry = [...(page?.entries ?? [])]
        .reverse()
        .find(
          (e) =>
            e.item.type === "user_message" &&
            (!expectedTurnId || !e.turnId || e.turnId === expectedTurnId),
        );
      if (!entry || entry.item.type !== "user_message") return;
      const req = extractInlineContractRequest(entry.item.text);
      if (!req) return;
      const dedupeKey = `${chiefId}:${entry.turnId ?? entry.item.messageId ?? entry.seqStart ?? req}`;
      if (seenInlineContract.has(dedupeKey)) return;
      seenInlineContract.add(dedupeKey);
      store.update(scopeId, (s) => {
        if (s.chief?.agentId === chiefId) {
          s.contractRequest = {
            requirement: req,
            requestedAtUtc: new Date().toISOString(),
          };
        }
      });
    } catch (e) {
      console.warn("Control Tower inline /contract sync", e);
    }
  }

  async function pickAdvisorProvider(
    s: State,
    cwd: string,
    requested: string | undefined,
    defaultReviewer: string,
    paseo: PluginHandlerContext["paseo"],
  ): Promise<string> {
    if (requested?.trim()) return requested.trim();
    let chiefProvider = "";
    if (s.chief) {
      try {
        const info = await paseo.agents.ref(s.chief.agentId).refresh();
        if (info?.agent.provider) {
          chiefProvider = info.agent.model
            ? `${info.agent.provider}/${info.agent.model}`
            : info.agent.provider;
        }
      } catch {
        // ignore missing or unreachable chief agent
      }
    }
    const chiefFamily = chiefProvider ? providerFamily(chiefProvider) : "";
    const candidates: string[] = [];
    if (defaultReviewer.trim() && !isUnsupportedReviewerProvider(defaultReviewer))
      candidates.push(defaultReviewer.trim());
    let hasSnapshot = false;
    try {
      const snap = await paseo.providers?.snapshot?.({ cwd: cwd || undefined });
      if (snap?.entries?.length) {
        hasSnapshot = true;
        const ready = rankToolCapableProviders(
          snap.entries.filter((e) => e.status === "ready" && e.enabled !== false),
        );
        for (const entry of ready) {
          candidates.push(entry.provider);
        }
      }
    } catch {
      // Test mocks may omit providers.snapshot
    }
    if (!hasSnapshot && !candidates.length) {
      candidates.push("codex", "claude", "antigravity");
    }
    if (chiefFamily) {
      const cross = candidates.find((c) => providerFamily(c) !== chiefFamily);
      if (cross) return resolveProviderSpec(cross, paseo, cwd);
    }
    const fallbackChief = !isUnsupportedReviewerProvider(chiefProvider)
      ? chiefProvider
      : "";
    return resolveProviderSpec(
      candidates[0] || fallbackChief || "antigravity",
      paseo,
      cwd,
    );
  }

  async function resolveProviderSpec(
    raw: string,
    paseo: PluginHandlerContext["paseo"],
    cwd?: string,
  ): Promise<string> {
    const trimmed = raw.trim();
    if (!trimmed || trimmed.includes("/")) return trimmed;
    try {
      const snap = await paseo.providers?.snapshot?.({ cwd: cwd || undefined });
      const entry = (snap?.entries ?? []).find(
        (e) => e.provider.toLowerCase() === trimmed.toLowerCase(),
      );
      const models = entry?.models ?? [];
      const picked =
        models.find((m) => m.isDefault && m.isSelectable !== false) ??
        models.find((m) => !m.legacy && m.isSelectable !== false) ??
        models[0];
      if (picked?.id) return `${entry!.provider}/${picked.id}`;
    } catch {
      // Test mocks may omit providers.snapshot and accept bare provider names
    }
    return trimmed;
  }

  async function pickAutoReviewerProvider(
    s: State,
    track: string,
    cwd: string,
    cfg: Awaited<ReturnType<typeof config>>,
    paseo: PluginHandlerContext["paseo"],
  ): Promise<string | undefined> {
    const c = contractOf(s, track);
    const configured = [c?.locked?.reviewer, cfg.reviewerProvider]
      .map((x) => (x ?? "").trim())
      .filter((x, i, a) => x && a.indexOf(x) === i && !isUnsupportedReviewerProvider(x));
    const used = new Set<string>();
    if (cfg.reviewerProviderMustDiffer) {
      for (const w of s.workers.filter((x) => x.track === track).slice(-8)) {
        if (w.provider) used.add(providerFamily(w.provider));
        else {
          try {
            const info = await paseo.agents.ref(w.agentId).refresh();
            if (info?.agent.provider) used.add(providerFamily(info.agent.provider));
          } catch {
            // ignore unreachable worker
          }
        }
      }
      const nonClashing = configured.find((x) => !used.has(providerFamily(x)));
      if (nonClashing) return resolveProviderSpec(nonClashing, paseo, cwd);
    } else if (configured.length) {
      return resolveProviderSpec(configured[0], paseo, cwd);
    }
    try {
      const snap = await paseo.providers?.snapshot?.({ cwd: cwd || undefined });
      const ready = rankToolCapableProviders(
        (snap?.entries ?? []).filter(
          (e) => e.status === "ready" && e.enabled !== false,
        ),
      );
      const cross = cfg.reviewerProviderMustDiffer
        ? ready.find((e) => !used.has(providerFamily(e.provider)))
        : ready[0];
      if (cross) return resolveProviderSpec(cross.provider, paseo, cwd);
    } catch {
      // Test mocks may omit providers.snapshot
    }
    if (!configured.length && s.chief?.agentId) {
      try {
        const chiefInfo = await paseo.agents.ref(s.chief.agentId).refresh();
        if (
          chiefInfo?.agent.provider &&
          !isUnsupportedReviewerProvider(chiefInfo.agent.provider) &&
          (!cfg.reviewerProviderMustDiffer ||
            !used.has(providerFamily(chiefInfo.agent.provider)))
        ) {
          return resolveProviderSpec(chiefInfo.agent.provider, paseo, cwd);
        }
      } catch {
        // Optional fallback; request_review will report if no reviewer model is available.
      }
    }
    return undefined;
  }

  const sendingClose = new Set<string>();
  const closeRetryState = new Map<string, { attempts: number; nextAtMs: number }>();
  async function notifyClose(
    scope: string,
    id: string,
    paseo: PluginHandlerContext["paseo"],
    autoReviewError?: string,
  ) {
    if (sendingClose.has(id)) return;
    const retry = closeRetryState.get(id);
    if (!autoReviewError && retry && Date.now() < retry.nextAtMs) return;
    sendingClose.add(id);
    try {
      // A concurrent close, retry or Chief rotation may have changed the ledger.
      const current = store.read(scope);
      const w = current.workers.find((x) => x.workerId === id);
      if (!w?.closeNoticePending || !current.chief) {
        closeRetryState.delete(id);
        return;
      }
      const currentCfg = await config();
      const c = contractOf(current, w.track);
      const isPartial = Boolean(
        c?.locked && isPartialDeliverableSlice(c, w.assignedDeliverables),
      );
      const partialSlice = isPartial
        ? `本单负责子产出：${w.assignedDeliverables!.join("、")}（待整轨全部产出集成齐备后再送独立验收）`
        : "";
      const scopedCount = isPartial
        ? scopedWorkersSinceLastReview(current, w.track)
        : 0;
      const scopedWarn =
        isPartial &&
        scopedCount >= Math.max(2, currentCfg.maxScopedWorkersBeforeReview - 2)
          ? `⚠️ 子工单收敛提醒：轨道「${w.track}」本轮已派发 ${scopedCount}/${currentCfg.maxScopedWorkersBeforeReview} 个子产出切片工单；达到上限后将禁止继续拆分子切片，请尽快收拢整轨集成送审，或把真实外部卡点直接汇报给用户。`
          : "";
      const hasSiblingActive = current.workers.some(
        (x) => x.track === w.track && x.status === "active",
      );
      const denoiseHint =
        !autoReviewError &&
        (w.outcome ?? "completed") === "completed" &&
        (isPartial || hasSiblingActive)
          ? "💬 主对话降噪提示：本次为轨道中途子步骤收工；若无需用户拍板，请直接安排后续合流或等待在跑同轨工单，对用户回复保持 1~2 句极简摘要即可，切勿每单展开长篇汇报。"
          : "";
      const text = [
        `🔔 Worker 收工 [${w.track}] ${w.outcome ?? "completed"}（workerId=${id}，agentId=${w.agentId}）`,
        `任务：${w.goal.slice(0, 300)}`,
        partialSlice,
        scopedWarn,
        w.deliveredCommit && `工作区 HEAD：${w.deliveredCommit}`,
        w.uncommittedAtClose && `未提交改动：${w.uncommittedAtClose} 处`,
        ...(w.delivered ?? []).map((d) => `${d.evidenceId}：${d.where}`),
        `Worker 摘要：${w.summary.slice(0, 1200)}`,
        autoReviewError
          ? `⚠️ 自动送审未能启动（${autoReviewError}），已转交你接手：请传入可用异源模型或处理上述问题后调用 ct_request_review 送审。`
          : "",
        denoiseHint,
        "租约已释放。请核对交付和未解决项，再按任务约定继续。收工不代表验收通过。",
      ].filter(Boolean).join("\n");
      await paseo.agents.ref(current.chief.agentId).send(text, { activeTurnBehavior: "queue" });
      closeRetryState.delete(id);
      store.update(scope, (s) => {
        const worker = s.workers.find((x) => x.workerId === id);
        if (worker) delete worker.closeNoticePending;
      });
    } catch (e) {
      const msg = String((e as Error)?.message ?? e);
      if (/already has \d+ queued messages|not found|archived/i.test(msg)) {
        closeRetryState.delete(id);
        const chiefId = store.read(scope).chief?.agentId;
        store.update(scope, (s) => {
          const worker = s.workers.find((x) => x.workerId === id);
          if (worker) delete worker.closeNoticePending;
        });
        console.warn("Control Tower Worker close notification dropped (chief queue full or unavailable)", id, msg);
        if (/queued messages/i.test(msg) && chiefId) {
          try {
            await server.notifications.send({
              title: "大管家消息队列已满",
              body: "现役大管家队列积压已达上限，部分收工通知已转入台账记录；请检查大管家会话或在总控台换班。",
              key: `chief-queue-full:${scope}:${chiefId}`,
              open: { type: "agent", agentId: chiefId },
            });
          } catch {
            // ignore notification error
          }
        }
      } else {
        const attempts = (retry?.attempts ?? 0) + 1;
        const delayMs =
          attempts <= 1
            ? 0
            : Math.min(30 * 60000, 30000 * 2 ** Math.min(attempts - 1, 6));
        closeRetryState.set(id, { attempts, nextAtMs: Date.now() + delayMs });
        if (attempts <= 2) {
          console.warn("Control Tower Worker close notification pending", id, msg);
        }
      }
    } finally {
      sendingClose.delete(id);
    }
  }
  const workspaceToScope = new Map<string, string>();
  const scopeRoot = new Map<string, string>();
  const agentScheduleMeta = new Map<
    string,
    { scheduleId: string; runId?: string }
  >();
  const syncingSchedules = new Set<string>();
  // Reviewers work in their own checkout, which Paseo may file under another workspace:
  // their seat, not their directory, says which project they belong to.
  const reviewsDir = join(home, "plugin-data", "paseo-control-tower-reviews");
  const normReviews = normRoot(reviewsDir);
  function isReviewCheckoutRoot(root: string) {
    if (!root) return false;
    const nr = normRoot(root);
    return nr === normReviews || nr.startsWith(normReviews + "/");
  }
  function pruneOrphanReviewStates() {
    for (const s of store.all()) {
      if (
        isReviewCheckoutRoot(s.root) &&
        !s.chief &&
        !s.contracts.length &&
        !s.workers.length &&
        !s.schedules.length &&
        !s.sentinels.length &&
        !s.decisions.length
      ) {
        store.delete(s.workspaceId);
      }
    }
  }
  pruneOrphanReviewStates();
  const reviewerScope = new Map<string, string>();
  /**
   * Archives the workspace a review ran in. Only ever a workspace whose directory is one of
   * the plugin's own checkouts: a reviewer placed in the Chief's workspace is left alone.
   */
  async function archiveReviewWorkspace(
    paseo: PluginHandlerContext["paseo"],
    r: State["reviewers"][number],
  ) {
    let workspaceId = r.workspaceId;
    if (!workspaceId) {
      const ref = paseo.agents.ref(r.agentId);
      const info = await ref.refresh();
      const cwd = info?.agent.cwd ?? "";
      if (cwd.startsWith(reviewsDir)) workspaceId = ref.workspaceId ?? null;
    }
    await archiveAgentSafe(paseo, r.agentId, "reviewer");
    if (workspaceId) await paseo.workspaces.archive(workspaceId);
  }
  function seatScope(agentId: string) {
    const hit = reviewerScope.get(agentId);
    if (hit) return hit;
    const owner = store
      .all()
      .find((s) => s.reviewers.some((r) => r.agentId === agentId && r.worktree));
    if (owner) reviewerScope.set(agentId, owner.workspaceId);
    return owner?.workspaceId;
  }

  async function syncProjectSchedules(
    scopeId: string,
    paseo: PluginHandlerContext["paseo"] | undefined,
    rootOverride?: string,
    preloaded?: RawScheduleDetail[],
  ) {
    if (syncingSchedules.has(scopeId)) return store.read(scopeId);
    const current = store.read(scopeId);
    const root = rootOverride || current.root || scopeRoot.get(scopeId) || "";
    if (!root) return current;
    syncingSchedules.add(scopeId);
    try {
      const details =
        preloaded !== undefined
          ? filterSchedulesForRoot(preloaded, root)
          : await fetchProjectSchedules(root, home);
      const notifications: Array<{
        chiefAgentId: string;
        message: string;
      }> = [];
      const userNotifications: Array<{
        title: string;
        body: string;
        key: string;
        open?: { type: "agent"; agentId: string };
      }> = [];
      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();
      const updated = store.update(scopeId, (s) => {
        if (!s.root && root) s.root = root;
        const prevMap = new Map(s.schedules.map((sc) => [sc.scheduleId, sc]));
        const nextList = details.map((d) => {
          const prev = prevMap.get(d.id);
          const merged = mergeScheduleRecord(d, prev, root);
          merged.seen = prev?.seen;
          const rep = merged.lastReport;
          if (rep?.runId && rep.runId !== prev?.lastReport?.runId) {
            const baseSeen =
              rep.verdict !== "FAILED" && rep.status !== "failed"
                ? resolveRunFailure(prev?.seen, nowIso)
                : prev?.seen;
            const deduped = dedupeFindings(
              baseSeen,
              rep.findings,
              rep.runId,
              nowIso,
            );
            rep.findings = deduped.findings;
            merged.seen = deduped.seen;
          }
          if (rep?.runId && rep.runId !== merged.lastNotifiedRunId) {
            const endedMs = rep.endedAtUtc ? Date.parse(rep.endedAtUtc) : nowMs;
            const isHistoricalFirstDiscovery =
              !prev && Number.isFinite(endedMs) && nowMs - endedMs > 15 * 60000;
            if (isHistoricalFirstDiscovery) {
              // Avoid spamming Chief on first sync of older runs; still visible in panel.
              merged.lastNotifiedRunId = rep.runId;
            } else {
              const isFailure = rep.verdict === "FAILED";
              const failureTransition =
                isFailure &&
                (prev?.lastReport?.verdict !== "FAILED" ||
                  (prev?.lastReport?.error ?? "") !== (rep.error ?? ""));
              const shouldWake =
                !rep.findings.length ||
                worthWaking(rep.findings) ||
                failureTransition;
              let notified = false;
              if (isFailure && merged.notifyPolicy !== "off" && shouldWake) {
                userNotifications.push({
                  title: `定时任务运行失败 · ${merged.name || merged.scheduleId}`,
                  body: (rep.error || rep.summary || "定时任务执行失败").slice(0, 200),
                  key: `schedule-failed:${scopeId}:${merged.scheduleId}:${rep.runId}`,
                  ...(s.chief
                    ? { open: { type: "agent" as const, agentId: s.chief.agentId } }
                    : {}),
                });
                notified = true;
              }
              if (
                s.chief &&
                paseo &&
                shouldNotifyChief(merged.notifyPolicy, rep.verdict, rep.findings) &&
                shouldWake
              ) {
                notifications.push({
                  chiefAgentId: s.chief.agentId,
                  message: formatScheduleAlert({
                    name: merged.name || merged.scheduleId,
                    kind: merged.kind,
                    verdict: rep.verdict,
                    summary: rep.summary,
                    findings: rep.findings,
                    reportPath: rep.reportPath,
                    error: rep.error,
                  }),
                });
                notified = true;
              }
              if (notified) merged.lastNotifiedRunId = rep.runId;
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
      for (const u of userNotifications) {
        try {
          await server.notifications.send(u);
        } catch (e) {
          console.warn("Control Tower schedule failure notification", e);
        }
      }
      if (paseo) {
        for (const n of notifications) {
          try {
            await paseo.agents
              .ref(n.chiefAgentId)
              .send(n.message, { activeTurnBehavior: "queue" });
          } catch (e) {
            console.warn("Control Tower schedule notify chief", e);
          }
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

  // Sentinels: hard invariants are checked by running the user's command, not by asking a model.
  const runningSentinels = new Set<string>();
  async function execSentinel(t: Sentinel, cwd: string) {
    const options = {
      cwd,
      timeout: t.timeoutSeconds * 1000,
      maxBuffer: 4 * 1024 * 1024,
    };
    try {
      const r =
        process.platform === "win32"
          ? await execCommand(t.command, [], { ...options, shell: true })
          : await execCommand("sh", ["-c", t.command], options);
      return { ok: true, output: (r.stdout + r.stderr).trim().slice(-1500) };
    } catch (e) {
      const err = e as { stdout?: string; stderr?: string; message?: string };
      const out = [err.stdout, err.stderr]
        .map((v) => v?.trim())
        .filter(Boolean)
        .join("\n");
      return {
        ok: false,
        output: (out || err.message || "").trim().slice(-1500),
      };
    }
  }
  const lastLine = (text: string) =>
    text.split("\n").map((l) => l.trim()).filter(Boolean).at(-1)?.slice(0, 160) ?? "";
  /** Runs one sentinel in the project root, records the result and reports a change of state. */
  async function checkSentinel(scopeId: string, t: Sentinel, cfg: Awaited<ReturnType<typeof config>>) {
    const key = scopeId + ":" + t.sentinelId;
    const beforeState = store.read(scopeId);
    const root = beforeState.root;
    if (runningSentinels.has(key) || !root || !existsSync(root)) return beforeState;
    const prevOk =
      beforeState.sentinels.find((x) => x.sentinelId === t.sentinelId)?.lastOk ??
      null;
    runningSentinels.add(key);
    try {
      const result = await execSentinel(t, root);
      let suppressed = false;
      if (
        !result.ok &&
        t.when === "interval" &&
        /\b(dirty|uncommitted|clean and aligned|git status|working tree)\b/i.test(
          `${t.command}\n${result.output}`,
        )
      ) {
        const current = store.read(scopeId);
        const rootNorm = normRoot(root);
        const hasActiveInRootWorker = current.workers.some((w) => {
          if (w.status !== "active") return false;
          const wDir = normRoot(
            isAbsolute(w.worktree) ? w.worktree : join(root, w.worktree),
          );
          return wDir === rootNorm || wDir.startsWith(rootNorm + "/");
        });
        if (hasActiveInRootWorker) {
          const repoState = await inspectRepo(root, {
            fetch: false,
            autoSync: false,
          });
          if ((repoState?.dirty ?? 0) > 0) suppressed = true;
        }
      }
      const state = store.update(scopeId, (s) =>
        apply(
          s,
          {
            op: "record_sentinel",
            sentinelId: t.sentinelId,
            ...result,
            ...(suppressed ? { suppressed: true } : {}),
          },
          cfg,
        ),
      );
      const nextSentinel = state.sentinels.find(
        (x) => x.sentinelId === t.sentinelId,
      );
      const nextOk = nextSentinel?.lastOk ?? null;
      const changed = prevOk !== nextOk && !(prevOk === null && nextOk === true);
      if (!changed) return state;
      const paseo = known.get(scopeId);
      // Only a critical sentinel interrupts the user; a warning goes to the Chief and the panel.
      if (nextOk === false && t.severity === "critical") {
        try {
          await server.notifications.send({
            title: `哨兵未通过 · ${t.name}`,
            body: lastLine(result.output) || "命令以非零状态退出",
            key: `sentinel:${scopeId}:${t.sentinelId}:${nextSentinel?.failingSinceUtc}`,
            ...(state.chief
              ? { open: { type: "agent" as const, agentId: state.chief.agentId } }
              : {}),
          });
        } catch (e) {
          console.warn("Control Tower sentinel notification", e);
        }
      }
      if (state.chief && paseo)
        try {
          await paseo.agents.ref(state.chief.agentId).send(
            nextOk
              ? `🟢 哨兵「${t.name}」已恢复通过，对应红牌已自动关闭。`
              : `${t.severity === "critical" ? "🔴" : "🟡"} 哨兵「${t.name}」未通过（${t.severity === "critical" ? "严重" : "警告"}级，这是确定性检查，命令：${t.command}）。输出末尾：\n${result.output.slice(-600)}\n请安排处理；检查恢复通过后红牌会自动关闭。`,
            { activeTurnBehavior: "queue" },
          );
        } catch (e) {
          console.warn("Control Tower sentinel notify chief", e);
        }
      return state;
    } finally {
      runningSentinels.delete(key);
    }
  }

  function remember(scopeId: string, paseo: PluginHandlerContext["paseo"]) {
    known.set(scopeId, paseo);
  }

  async function resolveScope(
    workspaceId: string,
    paseo: PluginHandlerContext["paseo"],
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
    if (isReviewCheckoutRoot(root)) {
      return { scopeId, root };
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
              s.decisions.length ||
              s.sentinels.length ||
              s.workers.some((w) => w.status === "active"),
          );
        if (best) migrated = store.migrate(best.workspaceId, scopeId, root);
      }
      if (!migrated && root && store.exists(scopeId)) {
        store.update(scopeId, (s) => {
          if (!s.root) s.root = root;
        });
      }
    }

    if (root && store.exists(scopeId) && !store.read(scopeId).root) {
      store.update(scopeId, (s) => {
        if (!s.root) s.root = root;
      });
    }
    return { scopeId, root };
  }

  const title = "👑 大管家 | Control Tower";

  async function dispatch(
    callerWorkspaceId: string,
    a: Action,
    { paseo }: PluginHandlerContext,
    caller?: string,
  ) {
    const cfg = await config();
    let { scopeId, root: resolvedRoot } = await resolveScope(
      callerWorkspaceId,
      paseo,
    );
    if (
      caller &&
      (a.op === "submit_verdict" ||
        a.op === "get_status" ||
        isReviewCheckoutRoot(resolvedRoot)) &&
      !store.read(scopeId).reviewers.some((r) => r.agentId === caller)
    ) {
      const seated = seatScope(caller);
      if (seated && seated !== scopeId) {
        scopeId = seated;
        resolvedRoot = store.read(seated).root;
      }
    }
    if (rotating.has(scopeId) && a.op !== "get_status")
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
        const effectiveNotes = a.notes?.trim() || "";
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

    if (a.op === "open_advisor") {
      const current = store.read(scopeId);
      const rootDir = current.root || resolvedRoot;
      const targetWorkspaceId = current.chief?.workspaceId || callerWorkspaceId;
      const provider = await pickAdvisorProvider(
        current,
        rootDir,
        a.provider,
        cfg.reviewerProvider,
        paseo,
      );
      const presetTitle =
        a.preset === "audit"
          ? "💡 参谋 · 独立查账"
          : a.preset === "brainstorm"
            ? "💡 参谋 · 自由推演"
            : "💡 参谋 · 进展导览";
      const agentId = randomUUID();
      const state = store.update(scopeId, (s) => {
        if (resolvedRoot && !isReviewCheckoutRoot(resolvedRoot) && !s.root)
          s.root = resolvedRoot;
        s.advisorAgentIds = [
          ...s.advisorAgentIds.filter((id) => id !== agentId),
          agentId,
        ].slice(-30);
      });
      try {
        const modeId = reviewerMode(cfg.reviewerModeId, provider);
        const created = await paseo.workspaces
          .ref(targetWorkspaceId)
          .agents.create({
            agentId,
            config: { provider, ...(modeId ? { modeId } : {}) },
            title: presetTitle,
          });
        await created.send(advisorBrief(state, a.preset));
        return { state: store.read(scopeId), agentId: created.id };
      } catch (e) {
        store.update(scopeId, (s) => {
          s.advisorAgentIds = s.advisorAgentIds.filter((id) => id !== agentId);
        });
        throw e;
      }
    }

    if (a.op === "prompt_handoff") {
      const ref = paseo.agents.ref(a.agentId);
      await ref.refresh();
      if (!ref.workspaceId || ref.archivedAt)
        throw Error("会话不存在或已归档");
      const agentScope = await resolveScope(ref.workspaceId, paseo);
      if (agentScope.scopeId !== scopeId)
        throw Error("会话不属于当前项目");
      const current = store.read(scopeId);
      if (current.chief?.agentId === a.agentId)
        throw Error("当前会话本身就是大管家，无需转交");
      if ((a.kind === "contract" || a.kind === "task") && !current.chief)
        throw Error("当前项目尚未启用大管家：请先将主会话设为大管家");
      const wasAdvisor = current.advisorAgentIds.includes(a.agentId);
      const state = store.update(scopeId, (s) => {
        if (resolvedRoot && !isReviewCheckoutRoot(resolvedRoot) && !s.root)
          s.root = resolvedRoot;
        s.advisorAgentIds = [
          ...s.advisorAgentIds.filter((id) => id !== a.agentId),
          a.agentId,
        ].slice(-30);
      });
      if (!wasAdvisor) {
        try {
          await ref.reload?.();
        } catch (e) {
          console.warn("Control Tower advisor reload on handoff", a.agentId, e);
        }
      }
      const prompt =
        a.kind === "contract"
          ? "用户在总控台点击了【整理方案并转交大管家立契约】。请提炼我们刚才讨论确认的核心目标、范围边界、关键产物路径与验收建议，调用一次 ct_handoff_to_chief（kind='contract'，填好 summary、可选 track 与 artifacts 路径列表）正式转交现役大管家起草契约，完成后简短告知用户。"
          : a.kind === "task"
            ? "用户在总控台点击了【整理并交给大管家按日常任务办】。请提炼我们刚才确认的需求背景、执行要点与参考路径，调用一次 ct_handoff_to_chief（kind='task'，填好 summary 与可选 artifacts）转交现役大管家直接安排落实，完成后简短告知用户。"
            : "用户在总控台点击了【提议记入项目决策红线】。请将我们刚才确认的结论提炼为结构化决策墓碑，调用一次 ct_handoff_to_chief（kind='decision'，填好 verdict 结论、evidence 证据与 ban 后续禁令，以及可选 track），提交至总控台收件箱待用户一键确认生效。";
      await ref.send(prompt, { activeTurnBehavior: "queue" });
      return { state, agentId: a.agentId };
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
            kind: d.kind,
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
        if (d.notifyPolicy || d.kind) {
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

    if (caller && (userOnlyOps as readonly string[]).includes(a.op))
      throw Error("此操作只能由用户在总控台完成");
    if (a.op === "record_sentinel") throw Error("哨兵结果只能由总控台自己写入");
    if (a.op === "start_contract" && !store.read(scopeId).chief)
      throw Error("当前没有在任的大管家：请先在会话里输入 /chief 启用");
    if (a.op === "decide_insight" && a.decision === "adopt" && !store.read(scopeId).chief)
      throw Error("当前没有在任的大管家可以接手：请先启用大管家，或先把这条洞见留着");

    if (caller && a.op === "register_worker") {
      const d = inputs.register_worker.parse(a.data);
      const c = contractOf(store.read(scopeId), d.track);
      if (c?.locked && !c.archivedAtUtc)
        throw Error(
          `轨道「${d.track}」有已锁定的契约：这条轨道的 Worker 由总控台派出并下发任务书，请由大管家调用 ct_dispatch_worker（提供工作区、模型和一句目标即可）`,
        );
    }

    if (a.op === "dispatch_worker") {
      // On a contracted track the plugin creates the Worker and writes its brief from the contract.
      const d = inputs.dispatch_worker.parse(a.data);
      const current = store.read(scopeId);
      if (caller && current.chief?.agentId !== caller)
        throw Error("此操作需要现役大管家身份");
      const c = contractOf(current, d.track);
      if (!c?.locked || c.archivedAtUtc)
        throw Error(
          `轨道「${d.track}」没有生效中的契约：日常需求请直接创建会话派单，不需要这个工具`,
        );
      const target = await resolveScope(d.workspaceId, paseo);
      if (target.scopeId !== scopeId) throw Error("目标工作区不属于当前项目");
      const ws = await paseo.workspaces.ref(d.workspaceId).refresh();
      const worktree = ws?.workspaceDirectory || "";
      if (!worktree) throw Error("找不到目标工作区的目录：请先创建工作区，再把它的 ID 传进来");
      const rootForWt = current.root || resolvedRoot;
      const isDedicatedWorktree =
        d.workspaceId !== current.chief?.workspaceId &&
        (!rootForWt || normRoot(worktree) !== normRoot(rootForWt));
      if (isDedicatedWorktree) {
        const candidateWids = [
          ...new Set(
            current.workers
              .filter(
                (w) =>
                  w.track === d.track &&
                  w.workspaceId &&
                  w.workspaceId !== current.chief?.workspaceId &&
                  !w.workspaceArchived &&
                  (!rootForWt || normRoot(w.worktree) !== normRoot(rootForWt)),
              )
              .map((w) => w.workspaceId!),
          ),
        ];
        if (
          candidateWids.length >= cfg.maxOpenWorktreesPerTrack &&
          !candidateWids.includes(d.workspaceId)
        ) {
          const goneWids = new Set<string>();
          for (const wid of candidateWids) {
            try {
              const info = await paseo.workspaces.ref(wid).refresh();
              const dir = info?.workspaceDirectory ?? "";
              if (!info || info.archivingAt || (dir && rootForWt && existsSync(rootForWt) && !existsSync(dir))) {
                goneWids.add(wid);
              }
            } catch {
              goneWids.add(wid);
            }
          }
          if (goneWids.size) {
            store.update(scopeId, (s) => {
              for (const w of s.workers)
                if (w.workspaceId && goneWids.has(w.workspaceId))
                  w.workspaceArchived = true;
            });
          }
          const liveWids = candidateWids.filter((wid) => !goneWids.has(wid));
          if (liveWids.length >= cfg.maxOpenWorktreesPerTrack) {
            const activeWids = new Set(
              store
                .read(scopeId)
                .workers.filter((w) => w.status === "active" && w.workspaceId)
                .map((w) => w.workspaceId!),
            );
            const idleWids = liveWids.filter((wid) => !activeWids.has(wid));
            const hintList = (idleWids.length ? idleWids : liveWids).slice(-5).join("、");
            throw Error(
              `轨道「${d.track}」当前已累积 ${liveWids.length} 个未归档的独立 Worktree 工作区（上限 ${cfg.maxOpenWorktreesPerTrack} 个），禁止为每个微任务继续新建一次性 Worktree：请直接复用该轨道现有工作区（${hintList}），或先将已合入/废弃分支通过 archive_workspace 归档后再派新工作区`,
            );
          }
        }
      }
      const resolvedWorkerProvider = await resolveProviderSpec(
        d.provider,
        paseo,
        worktree,
      );
      // A fix after a failed verdict: the Worker gets the reviewer's findings verbatim, not the
      // Chief's retelling of them. The first fix goes back to the Worker who wrote the code, if
      // its session is still there; after a second failure a fresh session looks for the root cause.
      const failed: State["verdicts"] = [];
      for (const v of current.verdicts.filter(
        (v) => v.track === d.track && v.revision === c.revision,
      )) {
        if (v.overall === "PASS") failed.length = 0;
        else failed.push(v);
      }
      let agentId: string = randomUUID();
      let sameWorker = false;
      const before = current.workers
        .filter((w) => w.track === d.track && w.briefed && w.status !== "active")
        .at(-1);
      if (failed.length === 1 && before && before.workspaceId === d.workspaceId) {
        try {
          const info = await paseo.agents.ref(before.agentId).refresh();
          sameWorker =
            Boolean(info) &&
            !info!.agent.archivedAt &&
            info!.agent.status !== "closed" &&
            info!.agent.status !== "error";
        } catch {
          sameWorker = false;
        }
        if (sameWorker) agentId = before.agentId;
      }
      const startDelivery = await worktreeDelivery(
        current.root || resolvedRoot,
        worktree,
      );
      store.update(scopeId, (s) => {
        apply(
          s,
          {
            op: "register_worker",
            data: { agentId, track: d.track, goal: d.goal, worktree, leases: d.leases },
          },
          cfg,
          {
            workerWorkspaceId: d.workspaceId,
            workerStatus: "running",
            workerStartCommit: startDelivery?.head ?? null,
            assignedDeliverables: d.deliverables,
          },
        );
        const w = s.workers.find((x) => x.agentId === agentId && x.status === "active");
        if (w) {
          w.briefed = true;
          w.provider = resolvedWorkerProvider;
          if (d.modeId) w.modeId = d.modeId;
        }
      });
      const bases = activeBases(current);
      const text = failed.length
        ? fixBrief(c, failed, { goal: d.goal, note: d.note, sameWorker, bases })
        : workerBrief(c, { ...d, bases, assignedDeliverables: d.deliverables });
      try {
        if (sameWorker)
          await paseo.agents.ref(agentId).send(text, { activeTurnBehavior: "queue" });
        else {
          const worker = await paseo.workspaces.ref(d.workspaceId).agents.create({
            agentId,
            config: {
              provider: resolvedWorkerProvider,
              ...(d.modeId ? { modeId: d.modeId } : {}),
            },
            title: `Worker · ${d.track} · ${d.goal.slice(0, 40)}`,
          });
          await worker.send(text);
        }
      } catch (e) {
        store.update(scopeId, (s) => {
          s.workers = s.workers.filter((w) => !(w.agentId === agentId && w.status === "active"));
        });
        throw e;
      }
      const who = sameWorker
        ? `已把修复交回原 Worker（agentId=${agentId}）`
        : `已派出 Worker（${resolvedWorkerProvider}，agentId=${agentId}）`;
      const updatedAfterDispatch = store.read(scopeId);
      const isPartialDispatch = Boolean(
        c.locked && isPartialDeliverableSlice(c, d.deliverables),
      );
      const scopedUsed = isPartialDispatch
        ? scopedWorkersSinceLastReview(updatedAfterDispatch, d.track)
        : 0;
      const scopedDispatchHint =
        isPartialDispatch &&
        scopedUsed >= Math.max(2, cfg.maxScopedWorkersBeforeReview - 2)
          ? ` ⚠️ 子工单收敛提醒：本轨本轮已派发 ${scopedUsed}/${cfg.maxScopedWorkersBeforeReview} 个子产出切片工单；达到上限后将禁止继续拆分子切片，请尽快收拢整轨集成并送审。`
          : "";
      return {
        state: updatedAfterDispatch,
        brief: failed.length
          ? `${who}。修复任务书由总控台生成：审查者的发现原文、要求它自己确认根因并排查同类问题${failed.length >= 2 ? "；因为已连续未通过，要求它先找共同根源再动手" : ""}。不要再另发消息向它转述判决、指定修法或给出期望结果。修复提交后用 ct_request_review 申请复验。${scopedDispatchHint}`
          : `${who}。任务书由总控台按契约生成：目标、边界、红线和必须交付的产出；验收度量没有给它。它状态变化时你会收到通知，无需再向它复述契约。${scopedDispatchHint}`,
      };
    }

    if (a.op === "request_review") {
      // The plugin, not the Chief, creates the reviewer and writes its brief.
      const d = inputs.request_review.parse(a.data);
      const current = store.read(scopeId);
      if (caller && current.chief?.agentId !== caller)
        throw Error("此操作需要现役大管家身份");
      const c = contractOf(current, d.track);
      if (!c?.locked)
        throw Error(`轨道「${d.track}」没有已锁定的契约，无从审查`);
      if (c.archivedAtUtc)
        throw Error(
          `轨道「${d.track}」已验收归档：如需复审，请用户在总控台恢复该契约，或起草新一版`,
        );
      if (c.halted)
        throw Error(`轨道「${d.track}」已暂停，等待用户复盘后才能继续验收`);
      // A fix after a failed verdict goes back to the reviewer who failed it: it already has
      // the data, the environment and the understanding, and only re-checks what did not pass.
      const last = current.verdicts
        .filter((v) => v.track === d.track && v.revision === c.revision)
        .at(-1);
      // What the Worker said it left behind, and where: the only way a reviewer in its own
      // checkout finds output that is not committed.
      const closedWorker = current.workers
        .filter((w) => w.track === d.track && w.status === "closed" && w.briefed)
        .at(-1);
      const handover = closedWorker
        ? {
            summary: closedWorker.summary,
            worktree: closedWorker.worktree,
            delivered: closedWorker.delivered ?? [],
          }
        : null;
      const prevSeat =
        last && last.overall !== "PASS"
          ? current.reviewers.find((r) => r.verdictId === last.verdictId)
          : undefined;
      // The same reviewer keeps re-checking for as long as the track is allowed to keep trying:
      // it carries what it learned in the earlier rounds.
      if (
        last &&
        prevSeat &&
        prevSeat.round < cfg.failStreakHalt &&
        !isUnsupportedReviewerProvider(prevSeat.provider)
      ) {
        let alive = false;
        try {
          const info = await paseo.agents.ref(prevSeat.agentId).refresh();
          alive =
            Boolean(info) &&
            !info!.agent.archivedAt &&
            info!.agent.status !== "closed" &&
            info!.agent.status !== "error" &&
            (!prevSeat.worktree || existsSync(prevSeat.worktree));
        } catch {
          alive = false;
        }
        if (alive) {
          const rootDir = current.root || resolvedRoot;
          const sha = (await resolveCommit(rootDir, d.commit)) || d.commit;
          // Same commit is fine when a Worker was sent to fix it and has delivered: its fix
          // lives in files that are not committed.
          const fixedSince =
            closedWorker &&
            Date.parse(closedWorker.startedAtUtc) > Date.parse(last.submittedAtUtc);
          if (last.subject.commit && sha === last.subject.commit && !fixedSince)
            throw Error(
              `提交 ${sha.slice(0, 12)} 就是上次未通过的那一个：请先让 Worker 提交修复，再申请复验`,
            );
          const round = prevSeat.round + 1;
          store.update(scopeId, (s) =>
            apply(
              s,
              {
                op: "register_reviewer",
                reviewer: {
                  agentId: prevSeat.agentId,
                  track: d.track,
                  provider: prevSeat.provider,
                  commit: sha,
                  noteLength: d.note?.length ?? 0,
                  worktree: prevSeat.worktree,
                  workspaceId: prevSeat.workspaceId,
                  previousVerdictId: last.verdictId,
                  round,
                },
              },
              cfg,
            ),
          );
          try {
            await paseo.agents.ref(prevSeat.agentId).send(
              recheckBrief(c, last, {
                sha,
                round,
                note: d.note,
                checkout: Boolean(prevSeat.worktree),
                handover,
                bases: activeBases(current),
              }),
              { activeTurnBehavior: "queue" },
            );
          } catch (e) {
            store.update(scopeId, (s) => {
              s.reviewers = s.reviewers.filter(
                (r) => !(r.agentId === prevSeat.agentId && !r.verdictId),
              );
            });
            throw e;
          }
          return {
            state: store.read(scopeId),
            brief: `已交回原审查者做第 ${round} 轮复验（${prevSeat.provider}）：它只检验上次没过的部分，并确认修复没有波及已通过的项。判决会直接展示给用户。`,
          };
        }
      }
      // Who reviews: the contract's own choice first, then what the caller asked for, then the
      // default from the settings. When reviewer and Worker must differ, the first of these
      // that does is used, so a clashing default does not stall the review.
      if (d.provider?.trim() && isUnsupportedReviewerProvider(d.provider))
        throw Error(
          `审查模型「${d.provider.trim()}」（${providerFamily(d.provider)}）暂不支持注入总控台的 ct_submit_verdict 判决工具，无法完成独立验收：请在 provider 里改传支持插件工具的模型来源（如 antigravity、claude 或 codex）`,
        );
      const rawCandidates = [c.locked?.reviewer, d.provider, cfg.reviewerProvider]
        .map((x) => (x ?? "").trim())
        .filter((x, i, a) => x && a.indexOf(x) === i);
      if (!rawCandidates.length)
        throw Error(
          "未指定审查者模型：请传 provider（如 antigravity、claude 或 codex），或在契约里写明审查模型，或由用户在总控台设置里填写默认审查模型",
        );
      const candidates = rawCandidates.filter(
        (x) => !isUnsupportedReviewerProvider(x),
      );
      if (!candidates.length)
        throw Error(
          `当前配置的审查模型（${rawCandidates.join("、")}）暂不支持注入总控台的 ct_submit_verdict 判决工具：请在 provider 里显式传支持插件工具的模型来源（如 antigravity、claude 或 codex）`,
        );
      let provider = candidates[0];
      const rootDir = current.root || resolvedRoot;
      if (cfg.reviewerProviderMustDiffer) {
        const used = new Set<string>();
        for (const w of current.workers
          .filter((x) => x.track === d.track)
          .slice(-8)) {
          if (w.provider) used.add(providerFamily(w.provider));
          else {
            try {
              const info = await paseo.agents.ref(w.agentId).refresh();
              if (info?.agent.provider) used.add(providerFamily(info.agent.provider));
            } catch {
              // A vanished worker cannot be compared; the verdict-time check still applies.
            }
          }
        }
        let free = candidates.find((x) => !used.has(providerFamily(x)));
        if (!free && !d.provider?.trim()) {
          try {
            const snap = await paseo.providers?.snapshot?.({
              cwd: rootDir || undefined,
            });
            const snapCross = rankToolCapableProviders(
              (snap?.entries ?? []).filter(
                (e) => e.status === "ready" && e.enabled !== false,
              ),
            ).find((e) => !used.has(providerFamily(e.provider)));
            if (snapCross) free = snapCross.provider;
          } catch {
            // Test mocks may omit providers.snapshot
          }
        }
        if (!free)
          throw Error(
            `审查者不能与该轨道执行者使用同一模型来源（${[...used].join("、")}），而可选的审查模型（${candidates.join("、")}）都与之相同：请在 provider 里传一个不同来源的模型（如 antigravity、claude 或 codex，勿选不支持插件工具的 opencode / pi）再调用一次，不需要用户改设置`,
          );
        provider = free;
      }
      provider = await resolveProviderSpec(provider, paseo, rootDir);
      const agentId = randomUUID();
      const title = `验收 · ${d.track} · 第 ${c.revision} 版`;
      // The reviewer gets its own checkout of exactly the commit under review.
      const checkout = await reviewCheckout(
        rootDir,
        d.commit,
        join(reviewsDir, agentId),
      );
      const dropCheckout = async () => {
        if (!checkout) return;
        try {
          await removeReviewCheckout(rootDir, checkout.path);
        } catch (e) {
          console.warn("Control Tower review checkout cleanup", checkout.path, e);
        }
      };
      try {
        store.update(scopeId, (s) =>
          apply(
            s,
            {
              op: "register_reviewer",
              reviewer: {
                agentId,
                track: d.track,
                provider,
                commit: checkout?.sha ?? d.commit,
                noteLength: d.note?.length ?? 0,
                worktree: checkout?.path ?? null,
              },
            },
            cfg,
          ),
        );
      } catch (e) {
        await dropCheckout();
        throw e;
      }
      if (checkout) reviewerScope.set(agentId, scopeId);
      try {
        const modeId = reviewerMode(cfg.reviewerModeId, provider);
        const options = {
          agentId,
          config: { provider, ...(modeId ? { modeId } : {}) },
          title,
        };
        let reviewer;
        if (!checkout) {
          reviewer = await paseo.workspaces.ref(callerWorkspaceId).agents.create(options);
        } else {
          // The checkout lives outside the project directory. Filed as a workspace of this
          // project, it shows up under the project instead of as a stray one named after its id.
          const projectId = scopeId.startsWith("project:")
            ? scopeId.slice("project:".length)
            : undefined;
          let home: Awaited<ReturnType<typeof paseo.workspaces.create>> | null = null;
          if (projectId)
            try {
              home = await paseo.workspaces.create({
                source: { kind: "directory", path: checkout.path, projectId },
                title,
              });
            } catch (e) {
              console.warn("Control Tower review workspace", e);
            }
          if (home) {
            const workspaceId = home.id;
            workspaceToScope.set(workspaceId, scopeId);
            store.update(scopeId, (s) => {
              const seat = s.reviewers.find((r) => r.agentId === agentId);
              if (seat) seat.workspaceId = workspaceId;
            });
            reviewer = await home.agents.create(options);
          } else {
            reviewer = await paseo.agents.create({ ...options, cwd: checkout.path });
          }
        }
        await reviewer.send(
          reviewBrief(c, { ...d, checkout, handover, bases: activeBases(current) }),
        );
      } catch (e) {
        const made = store.read(scopeId).reviewers.find((r) => r.agentId === agentId)?.workspaceId;
        if (made)
          try {
            await paseo.workspaces.archive(made);
          } catch (err) {
            console.warn("Control Tower review workspace rollback", err);
          }
        store.update(scopeId, (s) => {
          s.reviewers = s.reviewers.filter((r) => r.agentId !== agentId);
        });
        reviewerScope.delete(agentId);
        await dropCheckout();
        throw e;
      }
      return {
        state: store.read(scopeId),
        brief: `已派出独立审查者「${title}」（${provider}）。任务书由总控台按契约生成，判决会直接展示给用户；无需再向它补充说明。`,
      };
    }

    let callerProvider: string | null = null;
    let workerProviders: string[] = [];
    let worktreeDirty: number | null = null;
    let worktreeHead: string | null = null;
    let changed: { files: number; lines: number } | null = null;

    if (a.op === "close_worker") {
      const d = inputs.close_worker.parse(a.data);
      const current = store.read(scopeId);
      const w = current.workers.find((x) => x.workerId === d.workerId);
      if (w?.status === "active") {
        const delivery = await worktreeDelivery(
          current.root || resolvedRoot,
          w.worktree,
        );
        worktreeDirty = delivery?.dirty ?? null;
        worktreeHead = delivery?.head ?? null;
        if (delivery?.head) {
          const effectiveStart =
            w.briefed || (w.startCommit && w.startCommit !== delivery.head)
              ? w.startCommit
              : null;
          changed = await changeSize(w.worktree, delivery.head, effectiveStart);
        }
        // Close gates: the worker's own worktree has to pass before the lease is released.
        // A dead session cannot fix anything, and an explicitly abandoned one is not delivering.
        const rootDir = current.root || resolvedRoot;
        const dir = isAbsolute(w.worktree) ? w.worktree : join(rootDir, w.worktree);
        if (!w.staleReason && !d.leaveUncommitted && rootDir && existsSync(dir))
          for (const t of current.sentinels.filter(
            (x) => x.enabled && x.when === "worker_close",
          )) {
            const result = await execSentinel(t, dir);
            store.update(scopeId, (s) =>
              apply(s, { op: "record_sentinel", sentinelId: t.sentinelId, ...result }, cfg),
            );
            if (!result.ok)
              throw Error(
                `收工检查「${t.name}」未通过，租约保持打开（命令：${t.command}）。输出末尾：\n${result.output.slice(-800)}\n修复并提交后再关闭；确属放弃这份工作，可传 leaveUncommitted=true 并写明 reason。`,
              );
          }
      }
    }

    if (a.op === "submit_verdict") {
      const d = inputs.submit_verdict.parse(a.data);
      const providerOf = async (agentId: string) => {
        try {
          return (await paseo.agents.ref(agentId).refresh())?.agent.provider ?? null;
        } catch {
          return null;
        }
      };
      if (caller) callerProvider = await providerOf(caller);
      const trackWorkers = store
        .read(scopeId)
        .workers.filter((w) => w.track === d.track)
        .slice(-8);
      workerProviders = (
        await Promise.all(trackWorkers.map((w) => providerOf(w.agentId)))
      ).filter((v): v is string => Boolean(v));
    }

    let workerWorkspaceId: string | undefined;
    let workerStatus: string | null = null;
    let workerStartCommit: string | null | undefined;
    let actionToApply: Action = a;
    let normalizedReportPath: string | null | undefined;
    let resolvedBaseDigest: string | undefined;
    const schedMeta = caller ? agentScheduleMeta.get(caller) : undefined;

    if (a.op === "manage_base") {
      const d = inputs.manage_base.parse(a.data);
      const rootDir = store.read(scopeId).root || resolvedRoot;
      if (d.action === "set" && !d.digest && rootDir) {
        const loc = d.location.trim();
        if (loc.includes(":") && !/^[a-z]:[\\/]/i.test(loc)) {
          const sha = await resolveCommit(rootDir, loc.split(":")[0]);
          if (sha) resolvedBaseDigest = sha.slice(0, 12);
        } else {
          let fh: Awaited<ReturnType<typeof openFile>> | null = null;
          try {
            const full = resolve(rootDir, normalizeAuditPath(rootDir, loc));
            fh = await openFile(full, "r");
            const st = await fh.stat();
            if (st.isFile() && st.size <= 16 * 1024 * 1024) {
              resolvedBaseDigest = createHash("sha256")
                .update(await fh.readFile())
                .digest("hex")
                .slice(0, 16);
            }
          } catch {
            // Directories, external read-only paths or large datasets keep an empty digest unless supplied.
          } finally {
            await fh?.close();
          }
        }
      }
    }

    let insightsBefore = new Set<string>();
    if (a.op === "submit_report") {
      const d = inputs.submit_report.parse(a.data);
      insightsBefore = new Set(store.read(scopeId).insights.map((i) => i.insightId));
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
      const agentScope = await resolveScope(ref.workspaceId, paseo);
      if (agentScope.scopeId !== scopeId)
        throw Error("会话不属于当前项目");
      if (a.op === "crown") {
        actionToApply = {
          ...a,
          workspaceId: a.workspaceId ?? ref.workspaceId,
        };
      } else {
        const regInput = inputs.register_worker.parse(a.data);
        workerWorkspaceId = ref.workspaceId;
        workerStatus = refreshed?.agent.status ?? ref.status ?? null;
        const startDel = await worktreeDelivery(
          store.read(scopeId).root || resolvedRoot,
          regInput.worktree,
        );
        workerStartCommit = startDel?.head ?? null;
      }
    }

    if (
      a.op === "draft_contract" &&
      caller &&
      store.read(scopeId).chief?.agentId === caller &&
      !store.read(scopeId).contractRequest
    ) {
      await syncInlineContract(scopeId, caller, paseo);
    }

    let newBinding = false;
    const state = store.update(scopeId, (s) => {
      if (
        caller &&
        s.chief?.agentId === caller &&
        actionToApply.op === "handoff_to_chief"
      )
        throw Error("现役大管家无需调用 ct_handoff_to_chief 转交自己");
      if (
        caller &&
        s.chief?.agentId === caller &&
        s.chief.handoffRequired &&
        !HANDOFF_ONLY_OPS.includes(actionToApply.op)
      )
        throw Error(
          "已超过换班水位：现在只能查状态和关闭 Worker。请提示用户在总控台换班",
        );
      if (
        caller &&
        ![
          "get_status",
          "submit_report",
          "submit_verdict",
          "handoff_to_chief",
        ].includes(actionToApply.op) &&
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
      if (rotating.has(scopeId) && actionToApply.op !== "get_status")
        throw Error("正在换班");
      if (resolvedRoot && !isReviewCheckoutRoot(resolvedRoot))
        s.root = resolvedRoot;
      newBinding =
        actionToApply.op === "crown" &&
        s.chief?.agentId !== actionToApply.agentId;
      apply(s, actionToApply, cfg, {
        workerWorkspaceId,
        workerStatus,
        workerStartCommit,
        scheduleId: schedMeta?.scheduleId,
        scheduleRunId: schedMeta?.runId,
        callerAgentId: caller,
        normalizedReportPath,
        callerProvider,
        workerProviders,
        worktreeDirty,
        worktreeHead,
        changedFiles: changed?.files ?? null,
        changedLines: changed?.lines ?? null,
        resolvedBaseDigest,
      });
    });

    if (actionToApply.op === "submit_verdict") {
      // The verdict reaches the user as the plugin rendered it, not as anyone retells it.
      const v = state.verdicts.at(-1);
      if (v) {
        const text = verdictText(v);
        const c = contractOf(state, v.track);
        if (state.chief) {
          const chiefRef = paseo.agents.ref(state.chief.agentId);
          try {
            await chiefRef.timeline.append({
              type: "plugin",
              id: v.verdictId,
              kind: "verdict",
              version: 1,
              data: v,
            });
          } catch (e) {
            console.warn("Control Tower verdict card", e);
          }
        }
        // Plugin-brokered Worker <-> Reviewer loop: send routine FAIL rounds back to the Worker
        // directly without waking the Chief; escalate on PASS, red-line, INCOMPLETE, halt, or error.
        let autoFixed = false;
        let autoFixError = "";
        const autoFix = shouldAutoFix(state, v, cfg);
        if (autoFix.auto) {
          const lastW = state.workers
            .filter((w) => w.track === v.track && w.status === "closed" && w.briefed)
            .at(-1);
          if (lastW?.workspaceId && lastW.provider) {
            try {
              await dispatch(
                lastW.workspaceId,
                {
                  op: "dispatch_worker",
                  data: {
                    track: v.track,
                    goal: `修复第 ${v.attempt} 轮独立审查发现`,
                    workspaceId: lastW.workspaceId,
                    provider: lastW.provider,
                    ...(lastW.modeId ? { modeId: lastW.modeId } : {}),
                    leases: lastW.leases,
                    note: "",
                  },
                },
                { paseo } as PluginHandlerContext,
              );
              autoFixed = true;
            } catch (e) {
              autoFixError = e instanceof Error ? e.message : String(e);
              console.warn("Control Tower auto-fix fallback to chief", v.track, e);
            }
          }
        }
        if (!autoFixed) {
          let unmergedHint = "";
          if (
            v.overall === "PASS" &&
            c?.locked?.kind !== "study" &&
            v.subject.commit
          ) {
            const rootDir = state.root || resolvedRoot;
            const merged = rootDir
              ? await isCommitMerged(rootDir, v.subject.commit)
              : null;
            if (merged === false) {
              const wt = state.workers
                .filter((w) => w.track === v.track && w.status === "closed")
                .at(-1)?.worktree;
              unmergedHint = `📌 提交 ${v.subject.commit.slice(0, 12)} 尚未合入主干${wt ? `（工作区 ${wt}）` : ""}，请尽快合入并清理工作区。`;
            }
          }
          if (state.chief) {
            const chiefRef = paseo.agents.ref(state.chief.agentId);
            try {
              await chiefRef.send(
                [
                  text,
                  "",
                  "以上判决原文已由总控台直接展示给用户。请基于原文向用户说明下一步，不要改写结论。",
                  autoFixError
                    ? `⚠️ 自动回流原 Worker 修复未能启动（${autoFixError}），已转交你接手。`
                    : "",
                  hasDisputedClaims(v)
                    ? "⚠️ 报告结论失真警示：审查者已核实交付物中的部分声称/结论超出实测数据支撑（threatens=claim）。严禁直接采信或向用户转述 Worker 原报告中的摘要与结论，一切汇报与后续立项只能以审查者核实的实测数据和上述阻断发现明细为准。"
                    : "",
                  c?.halted
                    ? `该轨道已连续 ${c.failStreak} 次未通过，派单已暂停：请把原始目标和当前状态摆给用户，由用户决定是修订契约、继续还是放弃。`
                    : "",
                  v.overall === "PASS" && c?.locked?.kind === "study"
                    ? `该探索证伪契约已通过独立复核（verdictId=${v.verdictId}）。若实验确立了新的路线禁令或工程纪律，可凭此 verdictId 调用 ct_add_decision 直接立下生效墓碑。`
                    : "",
                  c?.archivedAtUtc
                    ? "该轨道已通过验收，契约已自动归档，不再出现在你的台账里；这条轨道上若有新需求，请起草新一版契约。"
                    : "",
                  unmergedHint,
                ]
                  .filter(Boolean)
                  .join("\n"),
                { activeTurnBehavior: "queue" },
              );
            } catch (e) {
              console.warn("Control Tower verdict notify chief", e);
            }
          }
          try {
            await server.notifications.send({
              title: `判决 ${v.overall} · ${v.track}`,
              body: v.reasons[0] ?? v.summary ?? "",
              key: "verdict:" + v.verdictId,
              ...(state.chief
                ? { open: { type: "agent" as const, agentId: state.chief.agentId } }
                : {}),
            });
          } catch (e) {
            console.warn("Control Tower verdict notification", e);
          }
        }
      }
    }

    if (
      state.chief &&
      (actionToApply.op === "lock_contract" ||
        actionToApply.op === "resume_contract" ||
        actionToApply.op === "edit_contract")
    ) {
      const c = contractOf(state, actionToApply.track);
      const message =
        actionToApply.op === "lock_contract"
          ? `📜 用户已锁定轨道「${actionToApply.track}」的意图契约（第 ${c?.revision ?? "?"} 版）。请调用 ct_get_status 读取契约原文，后续派单与验收均以此为准。`
          : actionToApply.op === "resume_contract"
            ? `▶️ 用户已复盘并允许轨道「${actionToApply.track}」继续派单。`
            : "";
      if (message)
        try {
          await paseo.agents
            .ref(state.chief.agentId)
            .send(message, { activeTurnBehavior: "queue" });
        } catch (e) {
          console.warn("Control Tower contract notify chief", e);
        }
    }

    if (actionToApply.op === "off" || (actionToApply.op === "crown" && newBinding)) {
      // Tools and role text are fixed when a session opens: reopen it so a hand-opened session
      // picks them up on /chief and drops them again on /chief off.
      try {
        await paseo.agents.ref(actionToApply.agentId).reload();
      } catch (e) {
        console.warn("Control Tower reload session", actionToApply.agentId, e);
      }
    }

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
      const contractMode =
        (sched?.kind ?? "patrol") !== "job" &&
        liveContracts(state).some((c) => c.locked);
      const blocking = rep?.findings.filter((f) => f.blocking) ?? [];
      const effectiveVerdict = rep?.verdict ?? d.verdict;
      // Under a contract, observations are archived and never wake the Chief.
      const toSend = contractMode ? blocking : (rep?.findings ?? []);
      const shouldNotify =
        (contractMode && !blocking.length) ||
        (toSend.length > 0 && !worthWaking(toSend)) ||
        d.notifyChief === false
          ? false
          : shouldNotifyChief(
              sched?.notifyPolicy ?? "on_issue",
              effectiveVerdict,
              toSend,
            );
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
              formatScheduleAlert({
                name: sched?.name || sid,
                kind: sched?.kind,
                verdict: effectiveVerdict,
                summary: d.summary,
                findings: contractMode ? blocking : rep.findings,
                reportPath: rep.reportPath,
                error: null,
              }),
              { activeTurnBehavior: "queue" },
            );
        } catch (e) {
          console.warn("Control Tower submit_report notify chief", e);
        }
      }
    }
    if (actionToApply.op === "start_contract" && state.chief) {
      await paseo.agents.ref(state.chief.agentId).send(
        [
          "📝 用户要求这件事走契约流程，需求如下：",
          actionToApply.requirement,
          "",
          "请先弄清目标、使用边界和怎样才算成功（不清楚的地方直接问用户），再用 ct_draft_contract 起草，把工具返回的契约全文原样贴给用户。" +
            "如果需求包含多个可解耦的独立模块或阶段，建议一次拆成 2~3 条小契约（各自独立 track）分别起草并并行推进，共用只读基座用 ct_manage_base 登记，避免把所有内容打包成一份巨型契约。" +
            (state.autoLock
              ? "用户已开启自动锁定：草稿提交后立即生效，贴给用户知悉后直接派单。"
              : "等他输入 /lock。锁定前不要派单。"),
        ].join("\n"),
        { activeTurnBehavior: "queue" },
      );
    }
    if (actionToApply.op === "draft_contract" && caller) {
      // Nobody typed /lock, so the user is told what just became binding.
      const c = contractOf(state, inputs.draft_contract.parse(actionToApply.data).track);
      if (c?.autoLocked && !c.draft && c.locked)
        try {
          await server.notifications.send({
            title: `契约已自动锁定 · ${c.track}（第 ${c.revision} 版）`,
            body: c.locked.goal.slice(0, 200),
            key: `autolock:${scopeId}:${c.track}:${c.revision}`,
            ...(state.chief
              ? { open: { type: "agent" as const, agentId: state.chief.agentId } }
              : {}),
          });
        } catch (e) {
          console.warn("Control Tower auto-lock notification", e);
        }
    }
    if (actionToApply.op === "close_worker") {
      // Unreviewed work is fine while it is small; past that the user should know it happened.
      const id = inputs.close_worker.parse(actionToApply.data).workerId;
      const w = state.workers.find((x) => x.workerId === id);
      let autoReviewed = false;
      let autoReviewError = "";
      if (
        w &&
        caller !== state.chief?.agentId &&
        shouldAutoReview(state, w)
      ) {
        // Clear pending notice before awaiting review dispatch so the background watcher
        // does not race and send a duplicate close notice to the Chief.
        store.update(scopeId, (s) => {
          const target = s.workers.find((x) => x.workerId === id);
          if (target) delete target.closeNoticePending;
        });
        const rootDir = state.root || resolvedRoot;
        const fallbackProvider = await pickAutoReviewerProvider(
          state,
          w.track,
          rootDir,
          cfg,
          paseo,
        );
        try {
          await dispatch(
            w.workspaceId ?? callerWorkspaceId,
            {
              op: "request_review",
              data: {
                track: w.track,
                commit: w.deliveredCommit!,
                worktree: w.worktree,
                ...(fallbackProvider ? { provider: fallbackProvider } : {}),
                note: "",
              },
            },
            { paseo } as PluginHandlerContext,
          );
          autoReviewed = true;
        } catch (e) {
          autoReviewError = e instanceof Error ? e.message : String(e);
          console.warn("Control Tower auto-review fallback to chief", w.track, e);
          store.update(scopeId, (s) => {
            const target = s.workers.find((x) => x.workerId === id);
            if (target) target.closeNoticePending = true;
          });
        }
      }
      if (!autoReviewed && w?.closeNoticePending)
        await notifyClose(scopeId, id, paseo, autoReviewError || undefined);
      if (
        w?.unreviewed &&
        ((w.changedFiles ?? 0) > cfg.largeChangeFiles ||
          (w.changedLines ?? 0) > cfg.largeChangeLines)
      )
        try {
          await server.notifications.send({
            title: `一次较大的改动没有经过验收 · ${w.track}`,
            body: `${w.goal}：改了 ${w.changedFiles} 个文件、${w.changedLines} 行。如需把关，可输入 /contract 补一份契约再验收。`,
            key: "large:" + w.workerId,
            ...(state.chief
              ? { open: { type: "agent" as const, agentId: state.chief.agentId } }
              : {}),
          });
        } catch (e) {
          console.warn("Control Tower large change notification", e);
        }
    }
    if (actionToApply.op === "submit_report") {
      // Insights go to the user, where they were written, and never into the Chief's queue.
      for (const i of state.insights.filter((x) => !insightsBefore.has(x.insightId))) {
        if (caller)
          try {
            await paseo.agents.ref(caller).timeline.append({
              type: "plugin",
              id: i.insightId,
              kind: "insight",
              version: 1,
              data: i,
            });
          } catch (e) {
            console.warn("Control Tower insight card", e);
          }
        try {
          await server.notifications.send({
            title: "💡 " + i.headline,
            body: i.implication,
            key: "insight:" + i.insightId,
            ...(caller ? { open: { type: "agent" as const, agentId: caller } } : {}),
          });
        } catch (e) {
          console.warn("Control Tower insight notification", e);
        }
      }
    }
    if (
      actionToApply.op === "decide_insight" &&
      actionToApply.decision === "adopt" &&
      !caller &&
      state.chief
    ) {
      const id = actionToApply.insightId;
      const i = state.insights.find((x) => x.insightId === id);
      if (i)
        try {
          await paseo.agents.ref(state.chief.agentId).send(
            [
              "用户采纳了一条巡检洞见，希望据此推进：",
              insightText(i),
              "",
              "请先向用户确认你的理解，再用 ct_draft_contract 起草契约；这只是方向，成功标准仍由用户锁定。",
            ].join("\n"),
            { activeTurnBehavior: "queue" },
          );
        } catch (e) {
          console.warn("Control Tower insight notify chief", e);
        }
    }
    if (actionToApply.op === "handoff_to_chief") {
      const d = handoffInputSchema.parse(actionToApply.data);
      if (d.kind === "decision") {
        return {
          state,
          brief:
            "已提交决策红线提议至总控台收件箱（状态：待确认），用户在总控台一键确认后即正式生效。",
        };
      }
      if (state.chief) {
        const artifactLines = d.artifacts.length
          ? ["关联产物/文件路径：", ...d.artifacts.map((p) => `- ${p}`)]
          : [];
        const trackLine = d.track?.trim() ? `建议轨道：${d.track.trim()}` : "";
        const msg =
          d.kind === "contract"
            ? [
                `📝 【旁路参谋转交 · 契约需求】（来自会话 ${caller ?? "参谋窗"}，契约起草权限已自动开启）：`,
                trackLine,
                (d.summary ?? "").trim(),
                ...artifactLines,
                "",
                "请先按需阅读上述关联文件，使用 ct_draft_contract 起草契约并将返回全文原样贴给用户（若存在用户未拍板的阈值或关键分歧，先向用户简明确认）。",
              ]
                .filter(Boolean)
                .join("\n")
            : [
                `📨 【旁路参谋转交 · 日常任务】（来自会话 ${caller ?? "参谋窗"}）：`,
                trackLine,
                (d.summary ?? "").trim(),
                ...artifactLines,
                "",
                "用户已在旁路窗口讨论确认上述事项并转交给你按日常任务推进。请核对上下文后直接拆解派 Worker 落实（若你判断风险高、难回退，再向用户建议改走 /contract）。",
              ]
                .filter(Boolean)
                .join("\n");
        try {
          await paseo.agents
            .ref(state.chief.agentId)
            .send(msg, { activeTurnBehavior: "queue" });
        } catch (e) {
          console.warn("Control Tower handoff notify chief", e);
        }
      }
      return {
        state,
        brief:
          d.kind === "contract"
            ? "已将方案与产物路径正式投递给现役大管家，并已开启契约起草权限（contractRequest）。用户可以切回大管家会话审阅契约。"
            : "已将日常任务摘要与参考路径正式投递给现役大管家跟进落实。",
      };
    }
    if (
      actionToApply.op === "manage_sentinel" &&
      (actionToApply.data.action === "run" ||
        actionToApply.data.action === "approve_proposal")
    ) {
      const id = actionToApply.data.sentinelId;
      const t = state.sentinels.find((x) => x.sentinelId === id);
      if (!t) throw Error("未知哨兵：" + id);
      if (
        actionToApply.data.action === "run" ||
        (t.enabled && t.when === "interval")
      ) {
        return { state: await checkSentinel(scopeId, t, cfg) };
      }
    }
    return {
      state,
      brief:
        actionToApply.op === "draft_contract" && caller
          ? draftReply(state, actionToApply.data)
          : undefined,
    };
  }

  /** What the Chief gets back from drafting: the text to show the user, as the plugin laid it out. */
  function draftReply(state: State, data: unknown) {
    const c = contractOf(state, String((data as { track?: string }).track ?? ""));
    if (c && !c.draft && c.autoLocked && c.locked) {
      const oversizedHint = oversizedContractHint(c.locked);
      const splitHint = state.contractRequest
        ? "（同一轮内如需继续拆解并行小契约，可直接继续调用 ct_draft_contract 创建独立 track。）"
        : "";
      return [
        `契约已生效（第 ${c.revision} 版）：用户开启了自动锁定，不需要等 /lock。请把下面两条分隔线之间的内容原样贴给用户知悉，然后直接按契约派单，不要停下来等确认。${splitHint}`,
        ...(oversizedHint ? [oversizedHint] : []),
        "-----",
        contractText(c),
        "-----",
      ].join("\n");
    }
    if (!c?.draft) return undefined;
    return [
      state.autoLock
        ? "草稿已保存，尚未生效：这是验收未通过之后的修订，自动锁定不适用，需要用户亲自输入 /lock。请把下面两条分隔线之间的内容原样贴给用户，不要改写、省略或加评价；贴完就停下等用户确认。"
        : "草稿已保存，尚未生效。请把下面两条分隔线之间的内容原样贴给用户，不要改写、省略或加评价；贴完就停下等用户确认。",
      "-----",
      draftText(c),
      "-----",
    ].join("\n");
  }

  server.handle(control, ({ workspaceId, action }, ctx) =>
    dispatch(workspaceId, action, ctx),
  );

  server.handle(changes, async ({ workspaceId }, { signal, push, paseo }) => {
    const { scopeId } = await resolveScope(workspaceId, paseo);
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
    const currentState = store.read(scopeId);
    emit(currentState);
    if (
      (currentState.root || scopeRoot.get(scopeId)) &&
      currentState.schedules.length > 0
    ) {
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
      .filter((s) => {
        if (
          isReviewCheckoutRoot(s.root) &&
          !s.chief &&
          !s.contracts.length &&
          !s.workers.length &&
          !s.schedules.length &&
          !s.sentinels.length
        ) {
          return false;
        }
        return (
          s.workspaceId.startsWith("project:") ||
          !s.root ||
          !projectRoots.has(normRoot(s.root))
        );
      })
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

  function readPillSummaries(): PillScopeSummary[] {
    return readOverviewStates().map((s) => ({
      scopeId: s.workspaceId,
      root: s.root,
      chiefAgentId: s.chief?.agentId ?? null,
      activeWorkerAgentIds: s.workers
        .filter((w) => w.status === "active")
        .map((w) => w.agentId),
      advisorAgentIds: s.advisorAgentIds,
      draftTracks: s.contracts.filter((c) => c.draft).map((c) => c.track),
    }));
  }

  server.handle(pillStates, async (_input, { signal, push }) => {
    if (signal.aborted) return;
    let pending = Promise.resolve();
    let lastJson = "";
    const emit = () => {
      const summaries = readPillSummaries();
      const json = JSON.stringify(summaries);
      if (json === lastJson) return;
      lastJson = json;
      pending = pending
        .then(() => push(summaries))
        .catch((e) => console.error("Pill stream", e));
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
            "Read your own role/workerId (self), chief thresholds, active workers, sentinels, insights, schedules, and decisions. Pass verbose=true for full history.",
          register_worker:
            "Register a write/exclusive-resource Worker (same project, including worktrees) and reserve exclusive leases. Idempotent if called again by the same active session. Read-only reviewers/auditors do NOT need to register.",
          close_worker:
            "Record outcome summary and release the worker's exclusive resource leases. Rejected while the worker's own worktree has uncommitted changes: the deliverable is normally a commit (files in an agreed, untracked location when the boundary forbids touching tracked files). A Worker dispatched by Control Tower must list, in delivered, where each deliverable of its contract ended up. To stop honestly without them, set outcome to blocked, partial or invalidated (the premise was disproved) and give the reason: that is a valid delivery.",
          draft_contract:
            "Chief only. Draft or propose a revision of a track's intent contract (kind: 'delivery' default or 'study' for hypothesis/attribution studies where rigorous disproof passes equally; goal, usage boundary, success evidence, red lines). Optionally set reviewer to the model that should review this track (e.g. codex/gpt-5.4); pick one from a different source than the model you plan to give the Worker. Drafts are not binding and you cannot make one effective. The tool returns the full draft laid out for reading: paste it to the user verbatim in your reply. The user makes it effective by typing /lock; do not ask them to open the panel.",
          dispatch_worker:
            "Chief only, for a track with a locked contract. Control Tower creates the Worker in the workspace you name and writes its brief from the contract (goal, boundary, red lines, deliverables; the acceptance measures are withheld). Give a one-line goal, the workspaceId, the provider and narrow module/subdirectory leases; optionally pass deliverables: ['E1'] when assigning a specific subset of deliverables to a sub-worker so it can close cleanly as completed without fake partial stops; note may only point at where to look or what to reuse. Do not restate the contract, and do not sleep/poll after dispatching. After a failed verdict, call it again to dispatch the fix (name the previous Worker's workspace to hand it back to that Worker): Control Tower gives the Worker the reviewer's findings verbatim, so do not retell the verdict, prescribe the root cause or the fix, state expected numbers, or demand a pass.",
          request_review:
            "Chief only. Ask Control Tower to dispatch an independent reviewer for a track with a locked contract. Give the commit under review; the reviewer model is the contract's reviewer if set, else your provider, else the default from the settings (when reviewer and Worker must differ, the first of these that does is used); the plugin writes the reviewer's brief from the contract. note may only point at where to look. After a failed verdict, call it again with the fix commit: the same reviewer re-checks only what did not pass.",
          submit_verdict:
            "Only for the reviewer session Control Tower dispatched via ct_request_review. Submit the acceptance verdict against the locked contract: one entry per evidence id with pass/fail/not_tested, the measured result, and the do-nothing baseline where the evidence requires it. The plugin computes the overall verdict and shows it to the user verbatim.",
          add_decision:
            "Append an immutable, evidence-backed decision tombstone and ban rule (pass verdictId of a FAIL verdict or a study contract's PASS verdict to make it active at once). Optionally pass track and supersedes: [oldDecisionId] to archive outdated decisions superseded by this one.",
          supersede_decision:
            "Mark an outdated decision tombstone as superseded (keeps audit history intact while removing it from active context and handoff briefs).",
          manage_base:
            "Chief only. Register (action='set' with baseId, title, location, usage) or archive (action='archive' with baseId) a shared read-only project base (cleaned dataset, frozen benchmark harness, or baseline bundle) so every Worker and independent reviewer reuses the exact same foundation and write leases overlapping its path are blocked.",
          propose_sentinel:
            "Chief only. Propose an updated command for an existing sentinel when hostnames, paths, or flags changed (give sentinelId, new command, and a short plain-language reason). Does not execute until the user approves it with one click in Control Tower Inbox.",
          decide_insight:
            "Chief only. Update a patrol insight's status (adopt, keep, dismiss, reopen) after the user has explicitly decided on it in conversation, keeping the Control Tower Inbox in sync.",
          submit_report:
            "Submit a structured JSON patrol/audit report (verdict, plain-language summary, findings: [{ severity, category, title, detail, suggestion }], optional reportPath) to Control Tower. Renders editable finding cards and routes alerts to the active Chief.",
        } as Record<string, string>
      )[op],
      async execute(data, ctx) {
        const id = ctx.agent.workspaceId;
        if (!id) throw Error("缺少工作区");
        const cfg = await config();
        const parsedAction =
          op === "decide_insight"
            ? actionSchema.parse({ op, ...(data as Record<string, unknown>) })
            : actionSchema.parse({ op, data });
        const result = await dispatch(
          id,
          parsedAction,
          ctx,
          ctx.agent.id,
        );
        // A Worker gets the ledger without the acceptance measures, whatever it called.
        const isWorker =
          result.state.chief?.agentId !== ctx.agent.id &&
          result.state.workers.some((w) => w.agentId === ctx.agent.id);
        const seen = <T extends { state: State }>(r: T): T =>
          isWorker ? { ...r, state: workerView(r.state) } : r;
        if (op === "get_status") {
          const verbose = Boolean((data as { verbose?: boolean }).verbose);
          const summary = compactStatus(
            result.state,
            ctx.agent.id,
            ctx.agent.workspaceId,
            verbose,
            cfg.chiefPreferences,
          );
          // Data only: the role text is already in the system prompt of every session.
          return {
            text: JSON.stringify(summary),
            structuredContent: { ...seen(result), self: summary.self },
          };
        }
        return {
          text: result.brief ?? "已保存",
          structuredContent: seen(result),
        };
      },
    }),
  );

  const handoffTool = defineAgentTool({
    name: "ct_handoff_to_chief",
    input: handoffInputSchema,
    description:
      "Advisor / side-session bridge tool. Call ONLY when the user asks to hand off a discussed plan/task to the active Chief or record a project decision rule. Pass kind='contract' (opens contractRequest and wakes Chief to draft a contract; provide summary, optional track and artifacts), kind='task' (wakes Chief for a routine task; provide summary and optional artifacts), or kind='decision' (submits a proposed decision tombstone to Control Tower Inbox; provide verdict, evidence, ban, and optional track).",
    async execute(data, ctx) {
      const id = ctx.agent.workspaceId;
      if (!id) throw Error("缺少工作区");
      const result = await dispatch(
        id,
        actionSchema.parse({ op: "handoff_to_chief", data }),
        ctx,
        ctx.agent.id,
      );
      return {
        text: result.brief ?? "已转交",
        structuredContent: result,
      };
    },
  });
  const advisorTools = [
    ...tools.filter((t) => t.name === "ct_get_status"),
    handoffTool,
  ];

  server.addHook("agent.open.before", async ({ request }, ctx) => {
    if (!request.workspaceId || request.purpose === "history") return;
    const cfg = await config();
    const { scopeId } = await resolveScope(request.workspaceId, ctx.paseo);
    const seated =
      reviewerScope.get(request.agentId) ??
      (store.exists(scopeId) ? undefined : seatScope(request.agentId));
    const s = store.read(seated ?? scopeId);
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
    const role =
      towerRole(s, request.agentId, request.labels, request.metadata) ??
      (delegatedAgents.has(request.agentId) ? "delegated" : null);
    // A session the user opened by hand is left alone unless opened/promoted as an Advisor.
    if (!role) {
      if (!s.advisorAgentIds.includes(request.agentId)) return;
      const prompt = advisorInstructions(s);
      return {
        ...request,
        tools: [...request.tools, ...advisorTools],
        appendSystemPrompt: prompt
          ? [...(request.appendSystemPrompt ?? []), prompt]
          : request.appendSystemPrompt,
      };
    }
    if (role === "delegated") delegatedAgents.set(request.agentId, seated ?? scopeId);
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

  server.addHook("worktree.create.before", async ({ request }) => {
    // New work starts from the remote default branch, not from a possibly stale local one.
    if (request.kind !== "branch-off") return;
    try {
      if (!(await config()).forceRemoteBase) return;
      // Start from what the remote has now, not from the last periodic fetch.
      await fetchRemote(request.repoRoot);
      const base = remoteBaseRef(
        request.baseRef,
        await defaultRemoteBranch(request.repoRoot),
      );
      if (base !== request.baseRef) return { ...request, baseRef: base };
    } catch (e) {
      console.warn("Control Tower worktree base", e);
    }
  });

  server.addHook("agent.turn.before", async ({ agent, turnId }, ctx) => {
    if (!agent.workspaceId) return;
    const scopeId = ctx?.paseo
      ? (await resolveScope(agent.workspaceId, ctx.paseo)).scopeId
      : (workspaceToScope.get(agent.workspaceId) ?? agent.workspaceId);
    if (!store.exists(scopeId)) return;
    if (store.read(scopeId).chief?.agentId === agent.id) {
      await syncInlineContract(scopeId, agent.id, ctx?.paseo, turnId);
    }
    store.update(scopeId, (s) => {
      const c = s.chief;
      if (c?.agentId === agent.id && (!turnId || turnId !== c.lastTurn)) {
        c.turns++;
        c.lastTurn = turnId;
        c.handoffRequired = overdue(c);
        settleAutoLockContractRequest(s, false);
      }
    });
  });

  server.addHook("agent.turn.after", async ({ agent, turnId }, ctx) => {
    const id = agent.workspaceId;
    if (!id || !turnId || !ctx?.paseo) return;
    const { scopeId } = await resolveScope(id, ctx.paseo);
    if (store.read(scopeId).chief?.agentId !== agent.id) return;
    store.update(scopeId, (s) => {
      if (s.chief?.agentId === agent.id) {
        settleAutoLockContractRequest(s, true);
      }
    });
    const page = await ctx.paseo.agents
      .ref(agent.id)
      .timeline.refetch({ direction: "tail", limit: 1, wholeTurns: true });
    const count = page.entries.filter(
      (e) =>
        e.turnId === turnId &&
        e.item.type === "compaction" &&
        e.item.status === "completed",
    ).length;
    if (!count) return;
    let counted = false;
    const state = store.update(scopeId, (s) => {
      const c = s.chief;
      if (c?.agentId === agent.id && c.lastCompactTurn !== turnId) {
        c.lastCompactTurn = turnId;
        c.compactCount += count;
        c.handoffRequired = overdue(c);
        counted = true;
      }
    });
    if (!counted || !state.chief) return;
    const cfg = await config();
    if (!state.chief.handoffRequired) {
      // Compaction is the normal way to stay within context: restate the facts and carry on.
      try {
        await ctx.paseo.agents
          .ref(agent.id)
          .send(
            refresher(state, agent.id, cfg.chiefPreferences),
            { activeTurnBehavior: "queue" },
          );
      } catch (e) {
        console.warn("Control Tower post-compaction refresher", e);
      }
      return;
    }
    if (!cfg.autoRotate) return;
    // Past the limit and the turn has just ended: hand over without waiting for the user.
    try {
      const result = await dispatch(
        id,
        { op: "rotate", agentId: agent.id },
        { paseo: ctx.paseo } as PluginHandlerContext,
      );
      const next = result.state.chief;
      try {
        await server.notifications.send({
          title: "大管家已自动换班",
          body: `上下文压缩已达 ${state.chief.compactCount} 次，第 ${result.state.generation} 任大管家已按台账事实接班。`,
          key: "rotate:" + scopeId + ":" + result.state.generation,
          ...(next ? { open: { type: "agent" as const, agentId: next.agentId } } : {}),
        });
      } catch (e) {
        console.warn("Control Tower auto-rotate notification", e);
      }
    } catch (e) {
      // The Chief stays locked to wind-down tools; the panel's manual handoff still works.
      console.warn("Control Tower auto-rotate", scopeId, e);
      try {
        await server.notifications.send({
          title: "大管家自动换班失败",
          body: `请在总控台手动换班：${String((e as Error).message).slice(0, 160)}`,
          key: "rotate-failed:" + scopeId + ":" + turnId,
          open: { type: "agent" as const, agentId: agent.id },
        });
      } catch (err) {
        console.warn("Control Tower auto-rotate failure notification", err);
      }
    }
  });

  let scanning = false,
    closed = false,
    scanTick = 0;

  async function scan() {
    if (scanning || closed) return;
    scanning = true;
    scanTick++;
    try {
      const cfg = await config();
      pruneOrphanReviewStates();
      const allStates = store.all();
      const projectRoots = new Set(
        allStates
          .filter((s) => s.workspaceId.startsWith("project:") && s.root)
          .map((s) => normRoot(s.root)),
      );
      const scheduleTargets: Array<{
        workspaceId: string;
        root: string;
        paseo: PluginHandlerContext["paseo"] | undefined;
      }> = [];

      for (const s of allStates) {
        // Skip legacy workspace files superseded by a migrated project scope.
        if (
          !s.workspaceId.startsWith("project:") &&
          s.root &&
          projectRoots.has(normRoot(s.root))
        )
          continue;

        if (s.chief && overdue(s.chief) !== s.chief.handoffRequired)
          store.update(s.workspaceId, (x) => {
            if (x.chief) x.chief.handoffRequired = overdue(x.chief);
          });

        const paseo = known.get(s.workspaceId);

        // Worker liveness & completion transition watcher (routes updates to current Chief even after rotation).
        if (paseo) {
          for (const w of s.workers.filter((x) => x.closeNoticePending)) {
            if (closed) return;
            await notifyClose(s.workspaceId, w.workerId, paseo);
          }
          let chiefRunningNow = false;
          if (s.chief && s.workers.some((x) => x.status === "active")) {
            try {
              const chiefInfo = await paseo.agents.ref(s.chief.agentId).refresh();
              chiefRunningNow = chiefInfo?.agent.status === "running";
            } catch {
              chiefRunningNow = false;
            }
          }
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
              const nowMs = Date.now();
              const nowIso = new Date(nowMs).toISOString();
              const rotatedSinceStart = Boolean(
                s.chief &&
                  Date.parse(s.chief.boundAtUtc) > Date.parse(w.startedAtUtc),
              );

              if (currentStatus === "running") {
                if (
                  (w.staleReason ?? null) !== reason ||
                  (w.lastObservedStatus ?? null) !== "running" ||
                  w.idleSinceUtc ||
                  w.idleNotified
                ) {
                  store.update(s.workspaceId, (x) => {
                    const target = x.workers.find(
                      (item) => item.workerId === w.workerId,
                    );
                    if (target && target.status === "active") {
                      target.staleReason = reason;
                      target.lastObservedStatus = "running";
                      target.idleSinceUtc = null;
                      target.idleNotified = false;
                    }
                  });
                }
              } else {
                const nextIdleSince =
                  reason === null && !rotatedSinceStart
                    ? (w.idleSinceUtc ?? (transitionedFromRunning ? nowIso : null))
                    : null;
                const immediateNotify =
                  (reason !== null || rotatedSinceStart) &&
                  transitionedFromRunning;
                // Defer normal idle nudges while the Chief is actively running a turn (e.g. handling
                // Paseo's native finish callback and closing the worker right now) to prevent double-wake.
                const delayedIdleNotify =
                  reason === null &&
                  !rotatedSinceStart &&
                  !chiefRunningNow &&
                  !w.idleNotified &&
                  nextIdleSince !== null &&
                  nowMs - Date.parse(nextIdleSince) >= WORKER_IDLE_GRACE_MS;
                const shouldNotify = immediateNotify || delayedIdleNotify;

                if (
                  (w.staleReason ?? null) !== reason ||
                  (w.lastObservedStatus ?? null) !== currentStatus ||
                  (w.idleSinceUtc ?? null) !== nextIdleSince ||
                  shouldNotify
                ) {
                  const updated = store.update(s.workspaceId, (x) => {
                    const target = x.workers.find(
                      (item) => item.workerId === w.workerId,
                    );
                    if (target && target.status === "active") {
                      target.staleReason = reason;
                      target.lastObservedStatus = currentStatus;
                      target.idleSinceUtc = nextIdleSince;
                      if (shouldNotify) target.idleNotified = true;
                    }
                  });
                  // Wait one grace window on normal running -> idle under the same Chief so
                  // Paseo's native notifyOnFinish + ct_close_worker don't trigger a duplicate turn.
                  if (
                    shouldNotify &&
                    updated.chief &&
                    updated.workers.some(
                      (x) => x.workerId === w.workerId && x.status === "active",
                    )
                  ) {
                    await paseo.agents
                      .ref(updated.chief.agentId)
                      .send(
                        `🔔 Worker 状态更新：[${w.track}] ${w.goal}（agentId=${w.agentId}，workerId=${w.workerId}）已由 running 变为 ${currentStatus}。请用 get_agent_activity 验收结果，完工后及时调用 ct_close_worker 释放租约。`,
                        { activeTurnBehavior: "queue" },
                      );
                  }
                }
              }
            } catch (e) {
              console.warn("Worker liveness check", w.agentId, e);
            }
          }
          // Closed Worker session auto-archive: retire workers that are no longer needed for
          // first-fix reuse (superseded by a newer worker, contract passed/archived, non-contract,
          // or past the 24h reuse window), once they are no longer running.
          // Periodically re-check recent already-archived workers so sessions unarchived by a late
          // peer agent message do not stay leaked in the sidebar forever.
          const closedCandidates = [
            ...s.workers.filter((x) => x.status === "closed" && !x.agentArchived),
            ...(scanTick % 4 === 0
              ? s.workers.filter((x) => x.status === "closed" && x.agentArchived).slice(-20)
              : []),
          ];
          const seenClosedWorkerAgents = new Set<string>();
          for (const w of closedCandidates) {
            if (closed) return;
            if (seenClosedWorkerAgents.has(w.agentId)) continue;
            seenClosedWorkerAgents.add(w.agentId);
            if (s.workers.some((x) => x.status === "active" && x.agentId === w.agentId)) continue;
            const latestForAgent = s.workers
              .filter((x) => x.status === "closed" && x.agentId === w.agentId)
              .at(-1)!;
            const endedMs = Date.parse(
              latestForAgent.endedAtUtc ?? latestForAgent.startedAtUtc,
            );
            const ageMs = Date.now() - endedMs;
            const contract = s.contracts.find((x) => x.track === latestForAgent.track);
            const openContract =
              Boolean(contract?.locked) &&
              !contract!.archivedAtUtc &&
              !contract!.halted &&
              s.verdicts
                .filter(
                  (v) =>
                    v.track === latestForAgent.track &&
                    v.revision === contract!.revision,
                )
                .at(-1)?.overall !== "PASS";
            const isLatestBriefedOnTrack =
              Boolean(latestForAgent.briefed) &&
              s.workers
                .filter(
                  (x) =>
                    x.track === latestForAgent.track &&
                    x.briefed &&
                    x.status === "closed",
                )
                .at(-1)?.agentId === latestForAgent.agentId &&
              !s.workers.some(
                (x) =>
                  x.track === latestForAgent.track &&
                  x.agentId !== latestForAgent.agentId &&
                  Date.parse(x.startedAtUtc) > Date.parse(latestForAgent.startedAtUtc),
              );
            const keepForReuse =
              openContract && isLatestBriefedOnTrack && ageMs < 24 * 3600000;
            if (keepForReuse) continue;
            try {
              const info = await paseo.agents.ref(latestForAgent.agentId).refresh();
              if (!info || info.agent.archivedAt) {
                if (!latestForAgent.agentArchived) {
                  store.update(s.workspaceId, (x) => {
                    for (const item of x.workers)
                      if (item.agentId === latestForAgent.agentId && item.status === "closed")
                        item.agentArchived = true;
                  });
                }
                continue;
              }
              if (info.agent.status === "running") {
                if (latestForAgent.agentArchived) {
                  store.update(s.workspaceId, (x) => {
                    for (const item of x.workers)
                      if (item.agentId === latestForAgent.agentId && item.status === "closed")
                        item.agentArchived = false;
                  });
                }
                continue;
              }
              const settledNow =
                info.agent.status === "closed" ||
                info.agent.status === "error" ||
                ageMs >= WORKER_ARCHIVE_GRACE_MS;
              if (!settledNow) continue;
              if (await archiveAgentSafe(paseo, latestForAgent.agentId, "worker")) {
                store.update(s.workspaceId, (x) => {
                  for (const item of x.workers)
                    if (item.agentId === latestForAgent.agentId && item.status === "closed")
                      item.agentArchived = true;
                });
              }
            } catch (e) {
              console.warn("Control Tower worker archive check", latestForAgent.agentId, e);
            }
          }
          // Settled Worktree workspace auto-archive: once all workers in a dedicated worktree
          // workspace are closed & archived, no active base/reviewer references it, its tree is
          // clean, and its contract is archived or its HEAD is merged into main or integrated
          // into another branch, archive the workspace so Paseo does not accumulate dozens of
          // idle git watchers.
          if (scanTick % 4 === 1 && s.root && typeof paseo.workspaces?.archive === "function") {
            const latestState = store.read(s.workspaceId);
            const rootNorm = normRoot(s.root);
            const activeBaseNorms = activeBases(latestState)
              .map((b) => normRoot(isAbsolute(b.location) ? b.location : join(s.root, b.location)))
              .filter(Boolean);
            const checkedWorkspaces = new Set<string>();
            let archivedThisPass = 0;
            const MAX_WORKTREE_ARCHIVES_PER_PASS = 15;
            const hasBlockingRef = (wid: string, wtNorm: string) =>
              latestState.reviewers.some(
                (r) =>
                  !r.verdictId &&
                  !r.closedReason &&
                  (r.workspaceId === wid || (r.worktree && normRoot(r.worktree) === wtNorm)),
              ) ||
              activeBaseNorms.some(
                (bn) =>
                  bn === wtNorm ||
                  bn.startsWith(wtNorm + "/") ||
                  wtNorm.startsWith(bn + "/"),
              );
            for (const w of latestState.workers) {
              if (closed || archivedThisPass >= MAX_WORKTREE_ARCHIVES_PER_PASS) break;
              const wid = w.workspaceId;
              if (!wid || wid === latestState.chief?.workspaceId || w.workspaceArchived) continue;
              if (checkedWorkspaces.has(wid)) continue;
              checkedWorkspaces.add(wid);
              const wtNorm = normRoot(isAbsolute(w.worktree) ? w.worktree : join(s.root, w.worktree));
              if (!wtNorm || wtNorm === rootNorm) continue;
              const wsWorkers = latestState.workers.filter((x) => x.workspaceId === wid);
              if (!wsWorkers.every((x) => x.status === "closed" && x.agentArchived)) continue;
              if (hasBlockingRef(wid, wtNorm)) continue;
              const delivery = await worktreeDelivery(s.root, w.worktree);
              if (!delivery || delivery.dirty > 0) continue;
              const tracksOnWs = [...new Set(wsWorkers.map((x) => x.track))];
              const allTracksArchived =
                tracksOnWs.length > 0 &&
                tracksOnWs.every((tName) => Boolean(contractOf(latestState, tName)?.archivedAtUtc));
              const integrated = allTracksArchived
                ? true
                : (await isCommitMerged(s.root, delivery.head)) === true ||
                  (await isWorktreeIntegrated(s.root, w.worktree, delivery.head)) === true;
              if (!integrated) continue;
              try {
                await paseo.workspaces.archive(wid);
                archivedThisPass++;
                store.update(s.workspaceId, (x) => {
                  for (const item of x.workers)
                    if (item.workspaceId === wid) item.workspaceArchived = true;
                });
              } catch (e) {
                const msg = String((e as Error)?.message ?? e);
                if (/not found|already archived|404/i.test(msg)) {
                  store.update(s.workspaceId, (x) => {
                    for (const item of x.workers)
                      if (item.workspaceId === wid) item.workspaceArchived = true;
                  });
                } else {
                  console.warn("Control Tower worker workspace archive", wid, e);
                }
              }
            }
            // Also reclaim idle project git worktrees whose closed worker entries aged out past
            // MAX_CLOSED, provided the project is governed, the worktree has been idle >= 10m,
            // has zero active agents, is clean, and its HEAD is already integrated into another branch.
            const governedProject =
              s.workspaceId.startsWith("project:") &&
              Boolean(
                latestState.chief ||
                  latestState.previousChiefAgentId ||
                  latestState.contracts.length,
              );
            if (
              !closed &&
              governedProject &&
              archivedThisPass < MAX_WORKTREE_ARCHIVES_PER_PASS &&
              typeof paseo.workspaces.list === "function" &&
              typeof paseo.agents?.list === "function"
            ) {
              try {
                const projectId = s.workspaceId.slice("project:".length);
                const wsList = await paseo.workspaces.list({
                  includeBackground: true,
                  filter: { projectId, includeBackground: true },
                  page: { limit: 200 },
                });
                const busyWorkspaceIds = new Set<string>();
                let agentCursor: string | undefined;
                let agentListComplete = true;
                for (let pageIdx = 0; pageIdx < 10; pageIdx++) {
                  const agPage = await paseo.agents.list({
                    scope: "active",
                    includeBackground: true,
                    page: { limit: 200, ...(agentCursor ? { cursor: agentCursor } : {}) },
                  });
                  for (const entry of agPage.entries ?? []) {
                    if (entry.agent?.workspaceId && !entry.agent.archivedAt) {
                      busyWorkspaceIds.add(entry.agent.workspaceId);
                    }
                  }
                  if (!agPage.pageInfo?.hasMore) break;
                  if (!agPage.pageInfo.nextCursor) {
                    agentListComplete = false;
                    break;
                  }
                  agentCursor = agPage.pageInfo.nextCursor;
                  if (pageIdx === 9) agentListComplete = false;
                }
                if (agentListComplete) {
                  const nowMs = Date.now();
                  for (const wsEntry of wsList.entries ?? []) {
                    if (closed || archivedThisPass >= MAX_WORKTREE_ARCHIVES_PER_PASS) break;
                    if (
                      wsEntry.workspaceKind !== "worktree" ||
                      wsEntry.id === latestState.chief?.workspaceId ||
                      checkedWorkspaces.has(wsEntry.id) ||
                      wsEntry.pinnedAt ||
                      wsEntry.archivingAt ||
                      wsEntry.status === "running" ||
                      wsEntry.status === "needs_input" ||
                      busyWorkspaceIds.has(wsEntry.id)
                    )
                      continue;
                    const actMs = wsEntry.activityAt ? Date.parse(wsEntry.activityAt) : NaN;
                    const creMs = wsEntry.createdAt ? Date.parse(wsEntry.createdAt) : NaN;
                    const lastTouchMs = Number.isFinite(actMs) && Number.isFinite(creMs)
                      ? Math.max(actMs, creMs)
                      : Number.isFinite(actMs)
                        ? actMs
                        : creMs;
                    // Grace period prevents racing a freshly created workspace before Chief dispatches onto it.
                    if (!Number.isFinite(lastTouchMs) || nowMs - lastTouchMs < 10 * 60000) continue;
                    const wsDir = wsEntry.workspaceDirectory ?? "";
                    const wtNorm = wsDir ? normRoot(wsDir) : "";
                    if (!wtNorm || wtNorm === rootNorm || isReviewCheckoutRoot(wsDir)) continue;
                    if (
                      latestState.workers.some(
                        (x) =>
                          (x.workspaceId === wsEntry.id || normRoot(x.worktree) === wtNorm) &&
                          (x.status === "active" || !x.agentArchived),
                      )
                    )
                      continue;
                    if (hasBlockingRef(wsEntry.id, wtNorm)) continue;
                    const delivery = await worktreeDelivery(s.root, wsDir);
                    if (!delivery || delivery.dirty > 0) continue;
                    const integrated =
                      (await isCommitMerged(s.root, delivery.head)) === true ||
                      (await isWorktreeIntegrated(s.root, wsDir, delivery.head)) === true;
                    if (!integrated) continue;
                    try {
                      await paseo.workspaces.archive(wsEntry.id);
                      archivedThisPass++;
                    } catch (e) {
                      const msg = String((e as Error)?.message ?? e);
                      if (!/not found|already archived|404/i.test(msg)) {
                        console.warn("Control Tower project worktree archive", wsEntry.id, e);
                      }
                    }
                  }
                }
              } catch (e) {
                console.warn("Control Tower project worktree sweep", s.workspaceId, e);
              }
            }
          }
          // Delegated / research child session fallback: archive sessions spawned by a tower member
          // once they are closed or errored so ad-hoc research sessions don't pile up.
          for (const [agentId, dScope] of [...delegatedAgents.entries()]) {
            if (closed) return;
            if (dScope !== s.workspaceId) continue;
            if (
              s.chief?.agentId === agentId ||
              s.advisorAgentIds.includes(agentId) ||
              s.workers.some((x) => x.status === "active" && x.agentId === agentId) ||
              s.reviewers.some((x) => !x.verdictId && !x.closedReason && x.agentId === agentId)
            )
              continue;
            try {
              const info = await paseo.agents.ref(agentId).refresh();
              if (!info || info.agent.archivedAt) {
                delegatedAgents.delete(agentId);
                continue;
              }
              if (info.agent.status === "closed" || info.agent.status === "error") {
                if (await archiveAgentSafe(paseo, agentId, "delegated"))
                  delegatedAgents.delete(agentId);
              }
            } catch (e) {
              console.warn("Control Tower delegated archive check", agentId, e);
            }
          }
          // Reconcile open reviewer seats whose verdicts were submitted via direct RPC (`caller = undefined`),
          // so they are never misreported as dead/unsubmitted and their review checkouts settle cleanly.
          if (s.reviewers.some((x) => !x.verdictId && !x.closedReason) && s.verdicts.length) {
            const linkedIds = new Set(
              s.reviewers.map((x) => x.verdictId).filter((x): x is string => Boolean(x)),
            );
            const unlinkedVerdicts = s.verdicts.filter((v) => !linkedIds.has(v.verdictId));
            if (unlinkedVerdicts.length) {
              store.update(s.workspaceId, (x) => {
                const taken = new Set(
                  x.reviewers.map((r) => r.verdictId).filter((id): id is string => Boolean(id)),
                );
                for (const seat of x.reviewers) {
                  if (seat.verdictId || seat.closedReason) continue;
                  const match = x.verdicts.find(
                    (v) =>
                      !taken.has(v.verdictId) &&
                      v.track === seat.track &&
                      v.revision === seat.revision &&
                      ((seat.worktree && v.subject.worktree === seat.worktree) ||
                        (seat.agentId && v.subject.note.includes(seat.agentId)) ||
                        (seat.commit &&
                          v.subject.commit &&
                          (v.subject.commit === seat.commit ||
                            seat.commit.startsWith(v.subject.commit) ||
                            v.subject.commit.startsWith(seat.commit)))),
                  );
                  if (match) {
                    seat.verdictId = match.verdictId;
                    match.reviewerAgentId ??= seat.agentId;
                    match.reviewerProvider ??= seat.provider || null;
                    taken.add(match.verdictId);
                  }
                }
              });
            }
          }
          // Reviewer liveness watcher: detect dead/archived reviewers before they stall a track or leak checkouts.
          for (const r of store.read(s.workspaceId).reviewers.filter((x) => !x.verdictId && !x.closedReason)) {
            if (closed) return;
            try {
              const info = await paseo.agents.ref(r.agentId).refresh();
              let reason: string | null = null;
              if (!info) reason = "找不到对应会话";
              else if (info.agent.archivedAt) reason = "会话已归档";
              else if (info.agent.status === "closed" || info.agent.status === "error")
                reason = `会话状态为 ${info.agent.status}`;
              if (!reason) continue;
              if (r.worktree && s.root) {
                try {
                  await removeReviewCheckout(s.root, r.worktree);
                } catch (e) {
                  console.warn("Control Tower dead reviewer checkout cleanup", r.worktree, e);
                }
              }
              try {
                await archiveReviewWorkspace(paseo, r);
              } catch (e) {
                console.warn("Control Tower dead reviewer workspace cleanup", r.agentId, e);
              }
              const updated = store.update(s.workspaceId, (x) => {
                for (const seat of x.reviewers) {
                  if (seat.agentId === r.agentId && !seat.verdictId && !seat.closedReason) {
                    seat.closedReason = reason;
                    seat.worktree = null;
                    seat.tidied = true;
                  }
                }
              });
              reviewerScope.delete(r.agentId);
              if (updated.chief) {
                await paseo.agents
                  .ref(updated.chief.agentId)
                  .send(
                    `⚠️ 独立审查者异常结束 [${r.track}]（agentId=${r.agentId}，第 ${r.round} 轮）：${reason}，尚未提交判决。已清理审查检出目录，请重新调用 ct_request_review 派出审查者。`,
                    { activeTurnBehavior: "queue" },
                  );
              }
            } catch (e) {
              console.warn("Reviewer liveness check", r.agentId, e);
            }
          }
        }

        if (!s.root) continue;
        // Due sentinels run on their own: a slow check must not hold up the rest of the scan.
        for (const t of s.sentinels)
          if (
            t.enabled &&
            t.when === "interval" &&
            (!t.lastRunAtUtc ||
              Date.now() - Date.parse(t.lastRunAtUtc) >= t.everyMinutes * 60000)
          )
            void checkSentinel(s.workspaceId, t, cfg).catch((e) =>
              console.warn("Control Tower sentinel", t.name, e),
            );
        // Reviews from before workspaces were filed under the project: their checkout is already
        // gone, but the stray workspace named after its id is still in the sidebar.
        if (paseo)
          for (const r of s.reviewers.filter(
            (x) => !x.worktree && !x.tidied && (x.verdictId || x.closedReason),
          )) {
            try {
              await archiveReviewWorkspace(paseo, r);
            } catch (e) {
              console.warn("Control Tower review workspace cleanup", r.agentId, e);
            }
            store.update(s.workspaceId, (x) => {
              for (const seat of x.reviewers)
                if (seat.agentId === r.agentId) seat.tidied = true;
            });
          }
        // A reviewer's checkout goes once its verdict has settled, or after a day without one.
        const freshForReviewCleanup = store.read(s.workspaceId);
        for (const r of freshForReviewCleanup.reviewers.filter((x) => x.worktree)) {
          const settledAt = r.verdictId
            ? freshForReviewCleanup.verdicts.find((v) => v.verdictId === r.verdictId)?.submittedAtUtc
            : null;
          // Kept for a day while the track is still failing: the same reviewer re-checks the
          // fix there, with the data and environment it already has (unless the provider cannot
          // run ct_submit_verdict and will never be reused for a re-check).
          const contract = freshForReviewCleanup.contracts.find((x) => x.track === r.track);
          const reusableSeat = !isUnsupportedReviewerProvider(r.provider);
          const open =
            reusableSeat &&
            contract &&
            !contract.archivedAtUtc &&
            freshForReviewCleanup.verdicts.filter((v) => v.track === r.track).at(-1)?.overall !== "PASS";
          const age = Date.now() - Date.parse(settledAt ?? r.createdAtUtc);
          const done =
            r.verdictId && !open ? age > 10 * 60000 : age > 24 * 3600000;
          // A later seat on the same checkout (a re-check in progress) keeps it alive.
          const newer = freshForReviewCleanup.reviewers.some(
            (x) =>
              x.worktree === r.worktree &&
              x !== r &&
              Date.parse(x.createdAtUtc) > Date.parse(r.createdAtUtc),
          );
          if (!done || newer || !r.worktree!.startsWith(reviewsDir)) continue;
          // Archiving needs a live connection; without one, wait for the next scan.
          if (!paseo) continue;
          try {
            await archiveReviewWorkspace(paseo, r);
            await removeReviewCheckout(s.root, r.worktree!);
            store.update(s.workspaceId, (x) => {
              for (const seat of x.reviewers)
                if (seat.worktree === r.worktree) {
                  seat.worktree = null;
                  seat.tidied = true;
                }
            });
          } catch (e) {
            console.warn("Control Tower review checkout cleanup", r.worktree, e);
          }
        }
        // Once a project has been run through Control Tower its main branch keeps tracking the
        // remote, Chief in office or not; projects that never used it are left untouched.
        const governed = Boolean(
          s.chief || s.previousChiefAgentId || s.contracts.length || s.repo,
        );
        if (governed && scanTick % 10 === 1) {
          try {
            const repo = await inspectRepo(s.root, {
              fetch: true,
              autoSync: cfg.autoSyncMain,
              previous: s.repo,
            });
            if (closed) return;
            const dirtyByWorker = new Map<string, number | null>();
            for (const w of s.workers.filter((x) => x.status === "active")) {
              const d = await worktreeDelivery(s.root, w.worktree);
              dirtyByWorker.set(w.workerId, d?.dirty ?? null);
            }
            if (closed) return;
            store.update(s.workspaceId, (x) => {
              x.repo = repo;
              for (const w of x.workers)
                if (dirtyByWorker.has(w.workerId))
                  w.repoDirty = dirtyByWorker.get(w.workerId) ?? null;
            });
          } catch (e) {
            console.warn("Control Tower repo hygiene", s.root, e);
          }
        }
        if (s.schedules.length > 0 && scanTick % 4 === 1) {
          scheduleTargets.push({
            workspaceId: s.workspaceId,
            root: s.root,
            paseo,
          });
        }
      }
      // Sync schedules only for projects that actually have schedules, using incremental inspect cache.
      if (scheduleTargets.length && !closed) {
        try {
          const allSchedules = await fetchAllSchedules(home);
          if (closed) return;
          for (const target of scheduleTargets) {
            await syncProjectSchedules(
              target.workspaceId,
              target.paseo,
              target.root,
              allSchedules,
            );
            if (closed) return;
          }
        } catch (e) {
          console.warn("Control Tower schedule list", e);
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
    `Control Tower ready: project-scoped RPC, schedule governance, lifecycle, intent contracts, verdicts, repo hygiene and ${tools.length} agent tools`,
  );
  return () => {
    closed = true;
    clearInterval(timer);
    store.events.removeAllListeners();
  };
}
