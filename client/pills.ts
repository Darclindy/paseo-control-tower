import { Platform } from "react-native";
type Identifier = string;
import type {
  PluginClientContext,
  PluginButtonRegistration,
} from "@getpaseo/plugin/client";
import { control, changes, type State } from "../shared/contracts";

export function installPills(client: PluginClientContext) {
  const pills = new Map<
    string,
    { workspaceId: string; agentTitle: string; reg: PluginButtonRegistration }
  >();
  const headerButtons = new Map<string, PluginButtonRegistration>();
  const streams = new Map<string, () => void>(),
    states = new Map<string, State>();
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

  function render(id: string) {
    const pill = pills.get(id);
    if (!pill) return;
    const { workspaceId } = pill,
      state = states.get(workspaceId);
    if (!state) return;
    const chief = state.chief?.agentId === id,
      worker = state.workers.some(
        (w) => w.status === "active" && w.agentId === id,
      ),
      hasOtherChief = Boolean(state.chief && !chief);
    const label = chief
      ? "大管家"
      : worker
        ? "Worker"
        : hasOtherChief
          ? "总控台"
          : "设为大管家";
    const title = chief
      ? "当前为大管家，点击打开总控台"
      : worker
        ? "当前为活跃 Worker，点击打开总控台"
        : hasOtherChief
          ? "本项目已有大管家在值，点击打开总控台"
          : "将当前会话设为大管家";
    pill.reg.update({
      icon: worker ? "Wrench" : "Crown",
      label,
      title,
      disabled: false,
      behavior: {
        kind: "action",
        async onPress() {
          if (!chief && !worker && !hasOtherChief)
            await client.rpc(control, {
              workspaceId,
              action: {
                op: "crown",
                agentId: id,
                label: pill.agentTitle || id,
                workspaceId,
              },
            });
          openTower(workspaceId);
        },
      },
    });
  }
  async function refresh() {
    if (running || stopped) return;
    running = true;
    try {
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
            headerButtons.set(
              workspaceId,
              client.addHeaderButton({
                id: "ct-hdr-" + workspaceId,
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
          }
          const existing = pills.get(id);
          if (existing) {
            existing.agentTitle = agent.title ?? "";
          } else {
            pills.set(id, {
              workspaceId,
              agentTitle: agent.title ?? "",
              reg: client.addComposerPill({
                id: "ct-" + id,
                workspaceId,
                agentId: id,
                button: {
                  icon: "Crown",
                  title: "总控台",
                  disabled: true,
                  behavior: { kind: "action", onPress() {} },
                },
              }),
            });
            render(id);
          }
          if (!streams.has(workspaceId)) {
            const sub = client.subscribe(changes, { workspaceId }, (s) => {
              states.set(workspaceId, s);
              for (const [key, p] of pills)
                if (p.workspaceId === workspaceId) render(key);
            });
            streams.set(workspaceId, sub);
            void sub.ready.catch(() => {
              streams.delete(workspaceId);
              sub();
            });
          }
        }
        cursor = page.pageInfo.hasMore
          ? (page.pageInfo.nextCursor ?? undefined)
          : undefined;
      } while (cursor);
      for (const [id, p] of pills)
        if (!seen.has(id)) {
          p.reg.remove();
          pills.delete(id);
        }
      for (const [id, reg] of headerButtons)
        if (!workspaces.has(id)) {
          reg.remove();
          headerButtons.delete(id);
        }
      for (const [id, stop] of streams)
        if (!workspaces.has(id)) {
          stop();
          streams.delete(id);
          states.delete(id);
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
    for (const p of pills.values()) p.reg.remove();
    for (const reg of headerButtons.values()) reg.remove();
    for (const stop of streams.values()) stop();
  };
}
