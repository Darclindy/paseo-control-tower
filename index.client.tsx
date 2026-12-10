import type { PluginClientContext } from "@getpaseo/plugin/client";
import { Panel, Badge } from "./client/panel";
import { SettingsPage } from "./client/settings";
import { installPills } from "./client/pills";
import { control } from "./shared/contracts";

export default function contribute(client: PluginClientContext) {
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
    onSubmit({ workspaceLayout }) {
      workspaceLayout.open({ panelId: "tower" });
    },
  });
  return installPills(client);
}
