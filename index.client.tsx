import { Platform } from "react-native";
import type { PluginClientContext } from "@getpaseo/plugin/client";
import { Panel, Badge } from "./client/panel";
import { ChiefHubScreen, ChiefSidebarItem } from "./client/hub";
import { SettingsPage } from "./client/settings";
import { installPills } from "./client/pills";
import { control, insightSchema, verdictSchema } from "./shared/contracts";
import { VerdictTimelineItem } from "./client/contract";
import { InsightTimelineItem } from "./client/insights";

export default function contribute(client: PluginClientContext) {
  client.addScreen({
    id: "hub",
    title: (params) => (params.workspaceId ? "总控台" : "大管家指挥中心"),
    Component: ChiefHubScreen,
  });
  client.addSidebarHeaderItem({
    id: "hub",
    title: "大管家",
    Component: ChiefSidebarItem,
  });
  client.addWorkspacePanel({
    id: "tower",
    title: "总控台",
    icon: "Crown",
    Component: Panel,
  });
  client.addWorkspaceRowBadgeItem({
    id: "tower-status",
    title: "总控台状态",
    icon: "Crown",
    Component: Badge,
  });
  client.addSettingsScreen({
    id: "governance",
    title: "总控台设置",
    icon: "Settings",
    Component: SettingsPage,
  });
  client.addSlashCommand({
    name: "chief",
    argumentHint: "[off]",
    context: "agent",
    description: "将当前会话设为或卸任大管家",
    async onSubmit({ args, workspace, agent, rpc }) {
      if (args && args !== "off") throw Error("使用 /chief 或 /chief off");
      await rpc(control, {
        workspaceId: workspace.id,
        action:
          args === "off"
            ? { op: "off", agentId: agent.id }
            : {
                op: "crown",
                agentId: agent.id,
                label: agent.title || agent.id,
              },
      });
    },
  });
  client.addSlashCommand({
    name: "ct",
    argumentHint: "",
    context: "workspace",
    description: "打开总控台面板",
    onSubmit({ workspace, workspaceLayout, openScreen }) {
      if (Platform.OS === "ios" || Platform.OS === "android") {
        openScreen({ screenId: "hub", params: { workspaceId: workspace.id } });
      } else {
        workspaceLayout.open({ panelId: "tower" });
      }
    },
  });
  client.addSlashCommand({
    name: "contract",
    argumentHint: "<需求说明>",
    context: "workspace",
    description: "这件事走契约流程：大管家起草契约，你锁定后才开工，完成后独立验收",
    async onSubmit({ args, workspace, rpc }) {
      const requirement = (args ?? "").trim();
      if (!requirement)
        throw Error("请在命令后写明需求，例如：/contract 把搜索排序改成按 7 日留存加权");
      await rpc(control, {
        workspaceId: workspace.id,
        action: { op: "start_contract", requirement },
      });
    },
  });
  client.addSlashCommand({
    name: "lock",
    argumentHint: "[轨道]",
    context: "workspace",
    description: "让大管家起草的契约生效（只有你能执行）",
    async onSubmit({ args, workspace, rpc }) {
      const { state } = await rpc(control, {
        workspaceId: workspace.id,
        action: { op: "get_status", data: {} },
      });
      const drafts = state.contracts.filter((c) => c.draft);
      const wanted = (args ?? "").trim();
      const target = wanted
        ? drafts.find((c) => c.track === wanted)
        : drafts.length === 1
          ? drafts[0]
          : undefined;
      if (!target)
        throw Error(
          !drafts.length
            ? "没有待生效的契约草稿"
            : wanted
              ? `没有名为「${wanted}」的待生效草稿；现有：${drafts.map((c) => c.track).join("、")}`
              : `有多份草稿，请写明轨道：/lock ${drafts.map((c) => c.track).join(" 或 /lock ")}`,
        );
      await rpc(control, {
        workspaceId: workspace.id,
        action: { op: "lock_contract", track: target.track },
      });
    },
  });
  // Older apps have no plugin timeline rows; the verdict still reaches the panel and the chat text.
  const stopVerdict =
    typeof client.addTimelineRenderer === "function"
      ? client.addTimelineRenderer({
          kind: "verdict",
          version: 1,
          schema: verdictSchema,
          Component: VerdictTimelineItem,
        })
      : () => {};
  const stopInsight =
    typeof client.addTimelineRenderer === "function"
      ? client.addTimelineRenderer({
          kind: "insight",
          version: 1,
          schema: insightSchema,
          Component: InsightTimelineItem,
        })
      : () => {};
  const stopPills = installPills(client);
  return () => {
    stopVerdict();
    stopInsight();
    stopPills();
  };
}
