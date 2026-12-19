import type {
  Contract,
  DecisionRecord,
  Insight,
  ScheduleRecord,
  ScheduleVerdict,
  Sentinel,
  State,
} from "./contracts";

export type InboxGroup = "blocker" | "approval" | "insight" | "attention";

export type InboxItem =
  | {
      id: string;
      group: "blocker" | "attention";
      kind: "sentinel";
      state: State;
      workspaceId: string;
      projectName: string;
      sentinel: Sentinel;
      countsInBadge: boolean;
    }
  | {
      id: string;
      group: "blocker";
      kind: "contract_halted";
      state: State;
      workspaceId: string;
      projectName: string;
      contract: Contract;
      countsInBadge: boolean;
    }
  | {
      id: string;
      group: "blocker";
      kind: "schedule_failed";
      state: State;
      workspaceId: string;
      projectName: string;
      schedule: ScheduleRecord;
      countsInBadge: boolean;
    }
  | {
      id: string;
      group: "blocker";
      kind: "chief_overdue";
      state: State;
      workspaceId: string;
      projectName: string;
      countsInBadge: boolean;
    }
  | {
      id: string;
      group: "blocker";
      kind: "repo_error";
      state: State;
      workspaceId: string;
      projectName: string;
      message: string;
      countsInBadge: boolean;
    }
  | {
      id: string;
      group: "blocker" | "attention";
      kind: "alert";
      state: State;
      workspaceId: string;
      projectName: string;
      alert: State["redAlerts"][number];
      countsInBadge: boolean;
    }
  | {
      id: string;
      group: "approval";
      kind: "contract_draft";
      state: State;
      workspaceId: string;
      projectName: string;
      contract: Contract;
      countsInBadge: boolean;
    }
  | {
      id: string;
      group: "approval";
      kind: "decision_proposed";
      state: State;
      workspaceId: string;
      projectName: string;
      decision: DecisionRecord;
      countsInBadge: boolean;
    }
  | {
      id: string;
      group: "approval";
      kind: "sentinel_proposed";
      state: State;
      workspaceId: string;
      projectName: string;
      sentinel: Sentinel;
      countsInBadge: boolean;
    }
  | {
      id: string;
      group: "insight";
      kind: "insight";
      state: State;
      workspaceId: string;
      projectName: string;
      insight: Insight;
      countsInBadge: boolean;
    }
  | {
      id: string;
      group: "blocker" | "attention";
      kind: "schedule_issue";
      state: State;
      workspaceId: string;
      projectName: string;
      schedule: ScheduleRecord;
      countsInBadge: boolean;
    }
  | {
      id: string;
      group: "attention";
      kind: "audit_unacked";
      state: State;
      workspaceId: string;
      projectName: string;
      audit: State["auditFiles"][number];
      countsInBadge: boolean;
    };

export interface ProjectSummary {
  state: State;
  scopeId: string;
  targetWorkspaceId: string;
  name: string;
  hasChief: boolean;
  activeWorkers: number;
  liveContracts: number;
  haltedContracts: number;
  enabledSentinels: number;
  failingSentinels: number;
  badgeCount: number;
  blockerCount: number;
  itemsCount: number;
}

export interface InboxModel {
  projects: ProjectSummary[];
  items: InboxItem[];
  byGroup: Record<InboxGroup, InboxItem[]>;
  badgeCount: number;
  blockerCount: number;
  approvalCount: number;
  newInsightCount: number;
  attentionCount: number;
}

export function isIssueVerdict(v?: ScheduleVerdict | null) {
  return v === "CRITICAL" || v === "WARNING" || v === "WATCH" || v === "FAILED";
}

export function projectBaseName(root: string, fallback: string) {
  if (!root) return fallback;
  const parts = root.replace(/\\/g, "/").replace(/\/+$/, "").split("/");
  return parts[parts.length - 1] || fallback;
}

export function targetWorkspaceOf(s: State) {
  return s.chief?.workspaceId || s.workspaceId;
}

/** Projects worth showing in the Hub: actively governed or holding real pending work. */
export function isVisibleProject(s: State) {
  return Boolean(
    s.chief ||
      s.contracts.some((c) => !c.archivedAtUtc || c.draft) ||
      s.workers.some((w) => w.status === "active") ||
      s.bases.some((b) => b.status === "active") ||
      s.sentinels.length ||
      s.schedules.length ||
      s.redAlerts.some((a) => a.status === "open") ||
      s.decisions.some((d) => d.status === "proposed") ||
      s.insights.some((i) => i.status === "new" || i.status === "kept") ||
      s.auditFiles.some((a) => a.unacked),
  );
}

const GROUP_RANK: Record<InboxGroup, number> = {
  blocker: 0,
  approval: 1,
  insight: 2,
  attention: 3,
};

export function buildInbox(states: State[]): InboxModel {
  const visible = states
    .filter(isVisibleProject)
    .sort((a, b) => {
      const na = projectBaseName(a.root, a.workspaceId);
      const nb = projectBaseName(b.root, b.workspaceId);
      return na.localeCompare(nb);
    });

  const items: InboxItem[] = [];
  const projects: ProjectSummary[] = [];

  for (const s of visible) {
    const projectName = projectBaseName(s.root, s.workspaceId);
    const workspaceId = targetWorkspaceOf(s);
    const projectItems: InboxItem[] = [];

    // 1. Failing interval sentinels (deduplicate their mirrored sentinel:<id> red alerts below).
    const shownSentinelAlerts = new Set<string>();
    for (const t of s.sentinels) {
      if (t.proposedCommand) {
        projectItems.push({
          id: `${s.workspaceId}:sentinel-proposal:${t.sentinelId}`,
          group: "approval",
          kind: "sentinel_proposed",
          state: s,
          workspaceId,
          projectName,
          sentinel: t,
          countsInBadge: true,
        });
      }
      if (
        !t.enabled ||
        t.when !== "interval" ||
        t.lastOk !== false ||
        (t.failCount ?? 1) < (t.failThreshold ?? 1)
      )
        continue;
      shownSentinelAlerts.add("sentinel:" + t.sentinelId);
      projectItems.push({
        id: `${s.workspaceId}:sentinel:${t.sentinelId}`,
        group: t.severity === "critical" ? "blocker" : "attention",
        kind: "sentinel",
        state: s,
        workspaceId,
        projectName,
        sentinel: t,
        countsInBadge: true,
      });
    }

    // 2. Chief handoff overdue.
    if (s.chief?.handoffRequired) {
      projectItems.push({
        id: `${s.workspaceId}:chief-overdue`,
        group: "blocker",
        kind: "chief_overdue",
        state: s,
        workspaceId,
        projectName,
        countsInBadge: true,
      });
    }

    // 3. Contracts: halted tracks (blocker) & pending drafts (approval).
    for (const c of s.contracts) {
      if (c.halted && !c.archivedAtUtc) {
        projectItems.push({
          id: `${s.workspaceId}:halted:${c.track}`,
          group: "blocker",
          kind: "contract_halted",
          state: s,
          workspaceId,
          projectName,
          contract: c,
          countsInBadge: true,
        });
      }
      if (c.draft) {
        projectItems.push({
          id: `${s.workspaceId}:draft:${c.track}`,
          group: "approval",
          kind: "contract_draft",
          state: s,
          workspaceId,
          projectName,
          contract: c,
          countsInBadge: true,
        });
      }
    }

    // 4. Repo hygiene errors / sync blocks.
    const repoMsg = s.repo?.error || s.repo?.syncBlocked || "";
    if (repoMsg) {
      projectItems.push({
        id: `${s.workspaceId}:repo`,
        group: "blocker",
        kind: "repo_error",
        state: s,
        workspaceId,
        projectName,
        message: repoMsg,
        countsInBadge: true,
      });
    }

    // 5. Schedules: FAILED runs (blocker) & unacked issue reports (attention).
    for (const sc of s.schedules) {
      const rep = sc.lastReport;
      if (!rep || rep.acked || !isIssueVerdict(rep.verdict)) continue;
      if (rep.verdict === "FAILED") {
        projectItems.push({
          id: `${s.workspaceId}:sched-fail:${sc.scheduleId}`,
          group: "blocker",
          kind: "schedule_failed",
          state: s,
          workspaceId,
          projectName,
          schedule: sc,
          countsInBadge: true,
        });
      } else {
        projectItems.push({
          id: `${s.workspaceId}:sched:${sc.scheduleId}`,
          group: rep.verdict === "CRITICAL" ? "blocker" : "attention",
          kind: "schedule_issue",
          state: s,
          workspaceId,
          projectName,
          schedule: sc,
          countsInBadge: rep.verdict !== "WATCH",
        });
      }
    }

    // 6. Proposed decision tombstones waiting for human confirmation.
    for (const d of s.decisions) {
      if (d.status !== "proposed") continue;
      projectItems.push({
        id: `${s.workspaceId}:dec:${d.decisionId}`,
        group: "approval",
        kind: "decision_proposed",
        state: s,
        workspaceId,
        projectName,
        decision: d,
        countsInBadge: true,
      });
    }

    // 7. Patrol insights ("new" lights up badge; "kept" stays visible without nagging).
    const sortedInsights = s.insights
      .filter((i) => i.status === "new" || i.status === "kept")
      .sort((a, b) => {
        if (a.status !== b.status) return a.status === "new" ? -1 : 1;
        return b.createdAtUtc.localeCompare(a.createdAtUtc);
      });
    for (const i of sortedInsights) {
      projectItems.push({
        id: `${s.workspaceId}:insight:${i.insightId}`,
        group: "insight",
        kind: "insight",
        state: s,
        workspaceId,
        projectName,
        insight: i,
        countsInBadge: i.status === "new",
      });
    }

    // 8. Open red alerts (excluding alerts already represented by a failing sentinel card).
    for (const a of s.redAlerts) {
      if (a.status !== "open" || shownSentinelAlerts.has(a.alertId)) continue;
      projectItems.push({
        id: `${s.workspaceId}:alert:${a.alertId}`,
        group: a.severity === "critical" ? "blocker" : "attention",
        kind: "alert",
        state: s,
        workspaceId,
        projectName,
        alert: a,
        countsInBadge: true,
      });
    }

    // 9. Unacked external audit files.
    for (const a of s.auditFiles) {
      if (!a.unacked) continue;
      projectItems.push({
        id: `${s.workspaceId}:audit:${a.path}`,
        group: "attention",
        kind: "audit_unacked",
        state: s,
        workspaceId,
        projectName,
        audit: a,
        countsInBadge: true,
      });
    }

    items.push(...projectItems);
    projects.push({
      state: s,
      scopeId: s.workspaceId,
      targetWorkspaceId: workspaceId,
      name: projectName,
      hasChief: Boolean(s.chief),
      activeWorkers: s.workers.filter((w) => w.status === "active").length,
      liveContracts: s.contracts.filter((c) => c.locked && !c.archivedAtUtc).length,
      haltedContracts: s.contracts.filter((c) => c.halted && !c.archivedAtUtc).length,
      enabledSentinels: s.sentinels.filter((t) => t.enabled).length,
      failingSentinels: s.sentinels.filter((t) => t.enabled && t.lastOk === false).length,
      badgeCount: projectItems.filter((x) => x.countsInBadge).length,
      blockerCount: projectItems.filter((x) => x.group === "blocker").length,
      itemsCount: projectItems.length,
    });
  }

  items.sort((a, b) => {
    const gr = GROUP_RANK[a.group] - GROUP_RANK[b.group];
    if (gr !== 0) return gr;
    if (a.countsInBadge !== b.countsInBadge) return a.countsInBadge ? -1 : 1;
    return a.projectName.localeCompare(b.projectName);
  });

  const byGroup: Record<InboxGroup, InboxItem[]> = {
    blocker: [],
    approval: [],
    insight: [],
    attention: [],
  };
  for (const it of items) byGroup[it.group].push(it);

  return {
    projects,
    items,
    byGroup,
    badgeCount: items.filter((x) => x.countsInBadge).length,
    blockerCount: byGroup.blocker.length,
    approvalCount: byGroup.approval.length,
    newInsightCount: byGroup.insight.filter((x) => x.countsInBadge).length,
    attentionCount: byGroup.attention.length,
  };
}
