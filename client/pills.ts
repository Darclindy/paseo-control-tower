import { Platform } from "react-native";
type Identifier = string;
import type {
  PluginButton,
  PluginClientContext,
  PluginButtonRegistration,
} from "@getpaseo/plugin/client";
import {
  control,
  pillStates,
  type PillScopeSummary,
} from "../shared/contracts";

function normRoot(p: string | null | undefined) {
  return (p ?? "").replace(/\\/g, "/").replace(/\/+$/, "");
}

export function installPills(client: PluginClientContext) {
  const pills = new Map<
    string,
    {
      workspaceId: string;
      agentTitle: string;
      sig: string;
      lockSig: string;
      reg: PluginButtonRegistration;
      // Shown on the Chief's composer only while a contract draft waits for the user's lock.
      lock: PluginButtonRegistration;
    }
  >();
  const headerButtons = new Map<string, PluginButtonRegistration>();
  const workspaceScopes = new Map<string, string>();
  const workspaceRoots = new Map<string, string>();
  let summaries: PillScopeSummary[] = [];
  const summaryByScope = new Map<string, PillScopeSummary>();
  const summaryByRoot = new Map<string, PillScopeSummary>();
  let stream: (() => void) | null = null;
  let stopped = false,
    running = false;
  const isMobile = Platform.OS === "ios" || Platform.OS === "android";

  function openTower(workspaceId: string) {
    if (isMobile) {
      client.openScreen({ screenId: "hub", params: { workspaceId } });
    } else {
      client.workspaceLayout(workspaceId).open({ panelId: "tower" });
    }
  }

  async function spawnAdvisor(
    workspaceId: string,
    preset: "progress" | "audit" | "brainstorm",
  ) {
    const res = await client.rpc(control, {
      workspaceId,
      action: { op: "open_advisor", preset },
    });
    if (res.agentId) {
      client.openScreen({
        screenId: "hub",
        params: {
          workspaceId,
          jumpAgentId: res.agentId,
          ts: String(Date.now()),
        },
      });
    }
  }

  async function handoffFromHere(
    workspaceId: string,
    agentId: string,
    kind: "contract" | "task" | "decision",
  ) {
    await client.rpc(control, {
      workspaceId,
      action: { op: "prompt_handoff", agentId, kind },
    });
  }

  function advisorMenuItems(workspaceId: string) {
    return [
      {
        kind: "item" as const,
        id: "adv-progress",
        title: "新开参谋窗 · 进展与架构导览",
        icon: "Lightbulb",
        behavior: {
          kind: "action" as const,
          onPress: () => void spawnAdvisor(workspaceId, "progress"),
        },
      },
      {
        kind: "item" as const,
        id: "adv-audit",
        title: "新开参谋窗 · 独立挑刺查账",
        icon: "Search",
        behavior: {
          kind: "action" as const,
          onPress: () => void spawnAdvisor(workspaceId, "audit"),
        },
      },
      {
        kind: "item" as const,
        id: "adv-brainstorm",
        title: "新开参谋窗 · 新点子自由推演",
        icon: "Sparkles",
        behavior: {
          kind: "action" as const,
          onPress: () => void spawnAdvisor(workspaceId, "brainstorm"),
        },
      },
    ];
  }

  function findSummary(
    agentId: string,
    workspaceId: string,
  ): PillScopeSummary | undefined {
    const scopeId = workspaceScopes.get(workspaceId);
    if (scopeId) {
      const byScope = summaryByScope.get(scopeId);
      if (byScope) return byScope;
    }
    const byWs = summaryByScope.get(workspaceId);
    if (byWs) return byWs;
    const root = workspaceRoots.get(workspaceId);
    if (root) {
      const byRoot = summaryByRoot.get(root);
      if (byRoot) return byRoot;
    }
    return summaries.find(
      (s) =>
        s.chiefAgentId === agentId ||
        s.activeWorkerAgentIds.includes(agentId) ||
        s.advisorAgentIds.includes(agentId),
    );
  }

  function buildMainButton(
    id: string,
    workspaceId: string,
    agentTitle: string,
    summary?: PillScopeSummary,
  ): PluginButton<string> {
    const chief = summary?.chiefAgentId === id,
      worker = Boolean(summary?.activeWorkerAgentIds.includes(id)),
      isAdvisor =
        !chief && !worker && Boolean(summary?.advisorAgentIds.includes(id)),
      hasOtherChief = Boolean(summary?.chiefAgentId && !chief);
    const label = chief
      ? "大管家"
      : worker
        ? "Worker"
        : isAdvisor
          ? "参谋"
          : "总控台";
    const title = chief
      ? "当前为大管家：打开总控台或新开跨模型只读参谋窗"
      : worker
        ? "当前为活跃 Worker，点击打开总控台"
        : isAdvisor
          ? "当前为只读参谋窗：一键整理结论转交大管家或记入决策红线"
          : hasOtherChief
            ? "本项目已有大管家：一键把当前讨论转交大管家，或打开总控台"
            : "打开总控台、设为大管家，或新开只读参谋窗";
    return {
      icon: worker ? "Wrench" : isAdvisor ? "Lightbulb" : "Crown",
      label,
      title,
      disabled: false,
      behavior: worker
        ? { kind: "action", onPress: () => openTower(workspaceId) }
        : chief
          ? {
              kind: "menu",
              items: [
                {
                  kind: "item",
                  id: "open",
                  title: "打开总控台",
                  icon: "LayoutDashboard",
                  behavior: {
                    kind: "action",
                    onPress: () => openTower(workspaceId),
                  },
                },
                { kind: "separator", id: "sep-adv" },
                ...advisorMenuItems(workspaceId),
              ],
            }
          : hasOtherChief
            ? {
                kind: "menu",
                items: [
                  {
                    kind: "item",
                    id: "handoff-contract",
                    title: "整理方案并转交大管家立契约",
                    icon: "Lock",
                    behavior: {
                      kind: "action",
                      onPress: () =>
                        void handoffFromHere(workspaceId, id, "contract"),
                    },
                  },
                  {
                    kind: "item",
                    id: "handoff-task",
                    title: "整理并交给大管家按日常任务办",
                    icon: "Send",
                    behavior: {
                      kind: "action",
                      onPress: () =>
                        void handoffFromHere(workspaceId, id, "task"),
                    },
                  },
                  {
                    kind: "item",
                    id: "handoff-decision",
                    title: "提议记入项目决策红线",
                    icon: "ShieldCheck",
                    behavior: {
                      kind: "action",
                      onPress: () =>
                        void handoffFromHere(workspaceId, id, "decision"),
                    },
                  },
                  { kind: "separator", id: "sep-more" },
                  {
                    kind: "item",
                    id: "more-advisor",
                    title: "再开一个跨模型参谋窗",
                    icon: "Lightbulb",
                    behavior: {
                      kind: "menu",
                      items: advisorMenuItems(workspaceId),
                    },
                  },
                  {
                    kind: "item",
                    id: "open",
                    title: "打开总控台",
                    icon: "LayoutDashboard",
                    behavior: {
                      kind: "action",
                      onPress: () => openTower(workspaceId),
                    },
                  },
                ],
              }
            : {
                kind: "menu",
                items: [
                  {
                    kind: "item",
                    id: "open",
                    title: "打开总控台",
                    icon: "LayoutDashboard",
                    behavior: {
                      kind: "action",
                      onPress: () => openTower(workspaceId),
                    },
                  },
                  {
                    kind: "item",
                    id: "crown",
                    title: "设为大管家",
                    icon: "Crown",
                    behavior: {
                      kind: "action",
                      async onPress() {
                        await client.rpc(control, {
                          workspaceId,
                          action: {
                            op: "crown",
                            agentId: id,
                            label: agentTitle || id,
                            workspaceId,
                          },
                        });
                        openTower(workspaceId);
                      },
                    },
                  },
                  { kind: "separator", id: "sep-adv" },
                  ...advisorMenuItems(workspaceId),
                ],
              },
    };
  }

  function pillSig(
    id: string,
    agentTitle: string,
    summary?: PillScopeSummary,
  ) {
    const chief = summary?.chiefAgentId === id,
      worker = Boolean(summary?.activeWorkerAgentIds.includes(id)),
      isAdvisor =
        !chief && !worker && Boolean(summary?.advisorAgentIds.includes(id)),
      hasOtherChief = Boolean(summary?.chiefAgentId && !chief);
    return `${chief ? 1 : 0}:${worker ? 1 : 0}:${isAdvisor ? 1 : 0}:${hasOtherChief ? 1 : 0}:${agentTitle}`;
  }

  function render(id: string) {
    const pill = pills.get(id);
    if (!pill) return;
    try {
      const { workspaceId, agentTitle } = pill;
      const summary = findSummary(id, workspaceId);
      const nextSig = pillSig(id, agentTitle, summary);
      if (nextSig !== pill.sig) {
        pill.sig = nextSig;
        pill.reg.update(buildMainButton(id, workspaceId, agentTitle, summary));
      }
      const isChief = summary?.chiefAgentId === id;
      const drafts = isChief ? (summary?.draftTracks ?? []) : [];
      const nextLockSig = drafts.join("\0");
      if (nextLockSig !== pill.lockSig) {
        pill.lockSig = nextLockSig;
        renderLock(id, workspaceId, drafts);
      }
    } catch (e) {
      console.warn("Control Tower pill render", id, e);
    }
  }

  function renderLock(id: string, workspaceId: string, drafts: string[]) {
    const pill = pills.get(id);
    if (!pill) return;
    if (!drafts.length) {
      pill.lock.update({ visible: false });
      return;
    }
    const lock = (track: string) =>
      client.rpc(control, {
        workspaceId,
        action: { op: "lock_contract", track },
      });
    pill.lock.update({
      visible: true,
      disabled: false,
      icon: "Lock",
      label:
        drafts.length === 1
          ? `锁定契约 · ${drafts[0]}`
          : `锁定契约（${drafts.length}）`,
      title: "大管家起草的契约等你确认生效",
      // A menu, not a bare action: locking binds the Worker and the reviewer, so it takes a
      // second, explicit click.
      behavior: {
        kind: "menu",
        items: [
          ...drafts.map((track) => ({
            kind: "item" as const,
            id: "lock-" + track,
            title: `确认生效：「${track}」`,
            icon: "Lock",
            behavior: {
              kind: "action" as const,
              onPress: () => lock(track).then(() => {}),
            },
          })),
          { kind: "separator" as const, id: "sep" },
          {
            kind: "item" as const,
            id: "review",
            title: "先去总控台看看草稿",
            icon: "LayoutDashboard",
            behavior: {
              kind: "action" as const,
              onPress: () => openTower(workspaceId),
            },
          },
        ],
      },
    });
  }

  function ensureStream() {
    if (stream || stopped) return;
    const sub = client.subscribe(
      pillStates,
      {},
      (list) => {
        if (stopped) return;
        summaries = list;
        summaryByScope.clear();
        summaryByRoot.clear();
        for (const s of list) {
          summaryByScope.set(s.scopeId, s);
          const nr = normRoot(s.root);
          if (nr) summaryByRoot.set(nr, s);
        }
        for (const key of pills.keys()) render(key);
      },
      {
        onClosed() {
          if (stream === sub) stream = null;
        },
      },
    );
    stream = sub;
    void sub.ready.catch(() => {
      if (stream === sub) {
        stream = null;
        sub();
      }
    });
  }

  async function refreshWorkspaces() {
    try {
      let cursor: string | undefined;
      do {
        const page = await client.paseo.workspaces.list({
          page: { limit: 100, cursor },
        });
        if (stopped) return;
        for (const ws of page.entries) {
          if (ws.projectId) {
            workspaceScopes.set(ws.id, "project:" + ws.projectId);
          } else {
            workspaceScopes.set(ws.id, ws.id);
          }
          const nr = normRoot(ws.projectRootPath || ws.workspaceDirectory);
          if (nr) workspaceRoots.set(ws.id, nr);
        }
        cursor = page.pageInfo.hasMore
          ? (page.pageInfo.nextCursor ?? undefined)
          : undefined;
      } while (cursor);
    } catch (e) {
      console.warn("Control Tower workspace discovery", e);
    }
  }

  async function refresh() {
    if (running || stopped) return;
    running = true;
    try {
      ensureStream();
      await refreshWorkspaces();
      if (stopped) return;
      let cursor: string | undefined;
      const seen = new Set<Identifier>(),
        workspaces = new Set<Identifier>();
      do {
        const page = await client.paseo.agents.list({
          page: { limit: 100, cursor },
        });
        if (stopped) return;
        for (const { agent } of page.entries) {
          const { id, workspaceId } = agent;
          if (!workspaceId) continue;
          seen.add(id);
          workspaces.add(workspaceId);
          if (!headerButtons.has(workspaceId)) {
            try {
              headerButtons.set(
                workspaceId,
                client.addHeaderButton({
                  id: "ct-hdr",
                  workspaceId,
                  button: {
                    icon: "Crown",
                    title: "打开总控台",
                    behavior: {
                      kind: "action",
                      onPress() {
                        client.openScreen({
                          screenId: "hub",
                          params: { workspaceId },
                        });
                      },
                    },
                  },
                }),
              );
            } catch (e) {
              console.warn("Control Tower header button", e);
            }
          }
          const existing = pills.get(id);
          const agentTitle = agent.title ?? "";
          if (existing) {
            const changed =
              existing.agentTitle !== agentTitle ||
              existing.workspaceId !== workspaceId;
            existing.agentTitle = agentTitle;
            if (changed) render(id);
          } else {
            try {
              const summary = findSummary(id, workspaceId);
              const sig = pillSig(id, agentTitle, summary);
              const isChief = summary?.chiefAgentId === id;
              const drafts = isChief ? (summary?.draftTracks ?? []) : [];
              pills.set(id, {
                workspaceId,
                agentTitle,
                sig,
                lockSig: "",
                reg: client.addComposerPill({
                  id: "ct",
                  workspaceId,
                  agentId: id,
                  button: buildMainButton(id, workspaceId, agentTitle, summary),
                }),
                lock: client.addComposerPill({
                  id: "ct-lock",
                  workspaceId,
                  agentId: id,
                  button: {
                    icon: "Lock",
                    title: "锁定契约",
                    visible: false,
                    behavior: { kind: "action", onPress() {} },
                  },
                }),
              });
              if (drafts.length) {
                const created = pills.get(id);
                if (created) {
                  created.lockSig = drafts.join("\0");
                  renderLock(id, workspaceId, drafts);
                }
              }
            } catch (e) {
              console.warn("Control Tower composer pill", id, e);
            }
          }
        }
        cursor = page.pageInfo.hasMore
          ? (page.pageInfo.nextCursor ?? undefined)
          : undefined;
      } while (cursor);
      for (const [id, p] of pills)
        if (!seen.has(id)) {
          p.reg.remove();
          p.lock.remove();
          pills.delete(id);
        }
      for (const [id, reg] of headerButtons)
        if (!workspaces.has(id)) {
          reg.remove();
          headerButtons.delete(id);
          workspaceScopes.delete(id);
          workspaceRoots.delete(id);
        }
    } catch (e) {
      console.warn("Control Tower composer discovery", e);
    } finally {
      running = false;
    }
  }
  void refresh();
  const timer = setInterval(() => void refresh(), 15000);
  return () => {
    stopped = true;
    clearInterval(timer);
    for (const p of pills.values()) {
      p.reg.remove();
      p.lock.remove();
    }
    for (const reg of headerButtons.values()) reg.remove();
    if (stream) {
      stream();
      stream = null;
    }
  };
}
