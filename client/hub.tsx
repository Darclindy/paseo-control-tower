import { useEffect, useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  useAgent,
  useAgents,
  useHosts,
  useProject,
  useProjects,
  useRpc,
  useSubscription,
  useWorkspace,
  useWorkspaces,
  type AgentRef,
  type PluginHostSummary,
  type PluginScreenProps,
  type PluginSidebarItemProps,
  type ProjectRef,
  type WorkspaceRef,
} from "@getpaseo/plugin/client";
import {
  Icon,
  Loading,
  ScrollView,
  SidebarRow,
  useToast,
} from "@getpaseo/plugin/client/ui";
import {
  control,
  overview,
  type Action,
  type State,
} from "../shared/contracts";
import {
  buildInbox,
  type InboxItem,
  type InboxModel,
  type ProjectSummary,
} from "../shared/inbox";
import { InsightView } from "./insights";
import { TowerBoard } from "./panel";
import {
  ActionButton,
  EmptyBox,
  ItemCard,
  Pill,
  SectionCard,
  type Colors,
} from "./ui";

type RunAction = (
  workspaceId: string,
  action: Action,
  successMsg?: string,
) => Promise<boolean>;

function formatAge(iso: string) {
  const mins = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 60000));
  if (mins < 60) return `${mins} 分钟`;
  const hours = mins / 60;
  return hours < 48
    ? `${hours.toFixed(1)} 小时`
    : `${(hours / 24).toFixed(1)} 天`;
}

function lastLine(text: string) {
  return (
    text
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean)
      .at(-1)
      ?.slice(0, 180) ?? ""
  );
}

function useOverviewStream() {
  const [list, setList] = useState<State[] | null>(null);
  const sub = useSubscription(overview, {}, setList);
  return {
    list,
    error: sub.status === "error" ? sub.error.message : "",
  };
}

const handledJumpKeys = new Set<string>();

function rememberJumpKey(key: string) {
  handledJumpKeys.add(key);
  if (handledJumpKeys.size > 60) {
    const oldest = handledJumpKeys.values().next().value;
    if (oldest) handledJumpKeys.delete(oldest);
  }
}

/**
 * Paseo main sidebar entry: a single compact row per host.
 * All per-project Control Tower panels and the Decision Inbox live inside the Hub's unified sidebar.
 */
export function ChiefSidebarItem({
  theme,
  host,
  currentScreen,
  openScreen,
}: PluginSidebarItemProps) {
  const { list } = useOverviewStream();
  const hosts = useHosts();
  const c = theme.colors;
  const inbox = useMemo(() => buildInbox(list ?? []), [list]);
  const label = hosts.length > 1 ? `大管家 · ${host.label}` : "大管家";
  const hasUrgent = inbox.blockerCount > 0;

  const trailing =
    inbox.projects.length > 0 || inbox.badgeCount > 0 ? (
      <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
        {inbox.projects.length > 0 && (
          <View
            style={{
              backgroundColor: c.surface2,
              borderColor: c.border,
              borderWidth: 1,
              borderRadius: 999,
              paddingHorizontal: 6,
              paddingVertical: 1,
            }}
          >
            <Text
              style={{
                color: c.foregroundMuted,
                fontSize: 11,
                fontWeight: "600",
              }}
            >
              {String(inbox.projects.length)}
            </Text>
          </View>
        )}
        {inbox.badgeCount > 0 && (
          <View
            style={{
              backgroundColor: hasUrgent ? c.statusDanger : c.statusWarning,
              borderRadius: 999,
              paddingHorizontal: 6,
              paddingVertical: 1,
            }}
          >
            <Text
              style={{
                color: c.accentForeground,
                fontSize: 11,
                fontWeight: "700",
              }}
            >
              {String(inbox.badgeCount)}
            </Text>
          </View>
        )}
      </View>
    ) : undefined;

  return (
    <SidebarRow
      id="hub"
      icon="Crown"
      label={label}
      active={currentScreen?.screenId === "hub"}
      trailing={trailing}
      onPress={() => openScreen({ screenId: "hub" })}
    />
  );
}

function HubProjectNavRow({
  project,
  active,
  colors,
  onSelect,
  onOpenChief,
}: {
  project: ProjectSummary;
  active: boolean;
  colors: Colors;
  onSelect: () => void;
  onOpenChief?: (agentId: string) => void;
}) {
  const ws = useWorkspace(project.targetWorkspaceId);
  const agent = useAgent(project.state.chief?.agentId ?? "");
  const displayName = ws?.projectDisplayName || project.name;
  const isOverdue = Boolean(project.state.chief?.handoffRequired);
  const isRunning = Boolean(project.state.chief && agent?.status === "running");

  const icon = isOverdue || project.blockerCount > 0
    ? "AlertOctagon"
    : isRunning
      ? "Activity"
      : project.hasChief
        ? "Crown"
        : "Folder";
  const iconColor =
    isOverdue || project.blockerCount > 0
      ? colors.statusDanger
      : isRunning
        ? colors.accent
        : active
          ? colors.foreground
          : colors.foregroundMuted;

  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        borderRadius: 8,
        backgroundColor: active ? colors.surface2 : "transparent",
        borderWidth: 1,
        borderColor: active ? colors.border : "transparent",
      }}
    >
      <Pressable
        accessibilityRole="button"
        onPress={onSelect}
        style={({ pressed }) => ({
          flex: 1,
          flexDirection: "row",
          alignItems: "center",
          gap: 8,
          paddingVertical: 8,
          paddingLeft: 10,
          paddingRight: 6,
          opacity: pressed ? 0.75 : 1,
        })}
      >
        <Icon name={icon} size={14} color={iconColor} />
        <Text
          numberOfLines={1}
          style={{
            flex: 1,
            color: active ? colors.foreground : colors.foregroundMuted,
            fontSize: 13,
            fontWeight: active ? "700" : "500",
          }}
        >
          {displayName}
        </Text>
        {project.activeWorkers > 0 && (
          <View
            style={{
              backgroundColor: colors.surface0,
              borderColor: colors.border,
              borderWidth: 1,
              borderRadius: 999,
              paddingHorizontal: 5,
              paddingVertical: 1,
            }}
          >
            <Text
              style={{
                color: colors.foregroundMuted,
                fontSize: 10,
                fontWeight: "600",
              }}
            >
              {`W${project.activeWorkers}`}
            </Text>
          </View>
        )}
        {project.badgeCount > 0 && (
          <View
            style={{
              backgroundColor:
                project.blockerCount > 0
                  ? colors.statusDanger
                  : colors.statusWarning,
              borderRadius: 999,
              paddingHorizontal: 5,
              paddingVertical: 1,
            }}
          >
            <Text
              style={{
                color: colors.accentForeground,
                fontSize: 10,
                fontWeight: "700",
              }}
            >
              {String(project.badgeCount)}
            </Text>
          </View>
        )}
      </Pressable>
      {project.state.chief && onOpenChief && (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`打开 ${displayName} 大管家对话`}
          hitSlop={4}
          onPress={() => onOpenChief(project.state.chief!.agentId)}
          style={({ pressed }) => ({
            padding: 7,
            opacity: pressed ? 0.6 : 0.8,
          })}
        >
          <Icon name="MessageSquare" size={13} color={colors.foregroundMuted} />
        </Pressable>
      )}
    </View>
  );
}

function RemoteProjectRow({
  projectRef,
  hostId,
  colors,
  onOpenWorkspace,
}: {
  projectRef: ProjectRef;
  hostId: string;
  colors: Colors;
  onOpenWorkspace?: (workspaceId: string, serverId: string) => void;
}) {
  const project = useProject(projectRef);
  const hostFilter = useMemo(() => [hostId], [hostId]);
  const wsRefs = useWorkspaces({
    hosts: hostFilter,
    where: (w) => !w.background && w.projectId === projectRef.id,
  });
  const firstWs = useWorkspace(wsRefs[0] ?? "");
  if (!project) return null;

  return (
    <Pressable
      accessibilityRole="button"
      onPress={() => {
        if (firstWs && onOpenWorkspace) onOpenWorkspace(firstWs.id, hostId);
      }}
      style={({ pressed }) => ({
        flexDirection: "row",
        alignItems: "center",
        gap: 8,
        paddingVertical: 7,
        paddingHorizontal: 10,
        borderRadius: 8,
        opacity: pressed ? 0.7 : 1,
      })}
    >
      <Icon name="Folder" size={13} color={colors.foregroundMuted} />
      <Text
        numberOfLines={1}
        style={{ flex: 1, color: colors.foregroundMuted, fontSize: 13 }}
      >
        {project.displayName}
      </Text>
      {wsRefs.length > 0 && (
        <Text style={{ color: colors.foregroundMuted, fontSize: 11 }}>
          {`${wsRefs.length}`}
        </Text>
      )}
    </Pressable>
  );
}

function RemoteAgentCard({
  agentRef,
  hostLabel,
  colors,
  onOpenAgent,
}: {
  agentRef: AgentRef;
  hostLabel: string;
  colors: Colors;
  onOpenAgent?: (agentId: string, serverId: string) => void;
}) {
  const agent = useAgent(agentRef);
  const ws = useWorkspace(agent?.workspace ?? "");
  if (!agent) return null;
  const urgent = agent.status === "error" || agent.attentionReason === "permission";
  const running = agent.status === "running";
  const tone = urgent
    ? colors.statusDanger
    : running
      ? colors.accent
      : colors.statusWarning;
  const statusLabel = running
    ? "运行中"
    : agent.attentionReason === "permission"
      ? "等待授权"
      : agent.attentionReason === "error" || agent.status === "error"
        ? "出错"
        : "待查看";

  return (
    <ItemCard colors={colors} accentColor={tone}>
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
          flexWrap: "wrap",
        }}
      >
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: 6,
            flexWrap: "wrap",
            flex: 1,
          }}
        >
          <Pill
            label={ws?.projectDisplayName || hostLabel}
            color={colors.foregroundMuted}
            backgroundColor={colors.surface1}
            borderColor={colors.border}
          />
          <Pill
            label={statusLabel}
            color={tone}
            backgroundColor={colors.surface1}
            borderColor={tone}
          />
          <Text
            style={{
              color: colors.foreground,
              fontSize: 13,
              fontWeight: "600",
              flexShrink: 1,
            }}
          >
            {agent.title || agent.id.slice(0, 8)}
          </Text>
        </View>
        {onOpenAgent && (
          <ActionButton
            compact
            icon="MessageSquare"
            label="进入对话"
            variant="secondary"
            colors={colors}
            onPress={() => onOpenAgent(agent.id, agent.hostId)}
          />
        )}
      </View>
    </ItemCard>
  );
}

function RemoteWorkspaceCard({
  wsRef,
  colors,
  onOpenWorkspace,
}: {
  wsRef: WorkspaceRef;
  colors: Colors;
  onOpenWorkspace?: (workspaceId: string, serverId: string) => void;
}) {
  const ws = useWorkspace(wsRef);
  if (!ws) return null;
  return (
    <ItemCard colors={colors}>
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
          flexWrap: "wrap",
        }}
      >
        <View style={{ flex: 1, minWidth: 160, gap: 2 }}>
          <Text style={{ color: colors.foreground, fontSize: 13, fontWeight: "700" }}>
            {ws.projectDisplayName || ws.name}
          </Text>
          <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>
            {[ws.name, ws.branch ? `分支 ${ws.branch}` : "", ws.indicatorLabel ?? ""]
              .filter(Boolean)
              .join(" · ")}
          </Text>
        </View>
        {onOpenWorkspace && (
          <ActionButton
            compact
            icon="ExternalLink"
            label="打开工作区"
            variant="secondary"
            colors={colors}
            onPress={() => onOpenWorkspace(ws.id, ws.hostId)}
          />
        )}
      </View>
    </ItemCard>
  );
}

function RemoteHostPane({
  remoteHost,
  colors,
  layout,
  onOpenAgent,
  onOpenWorkspace,
}: {
  remoteHost: PluginHostSummary;
  colors: Colors;
  layout: PluginScreenProps["layout"];
  onOpenAgent?: (agentId: string, serverId: string) => void;
  onOpenWorkspace?: (workspaceId: string, serverId: string) => void;
}) {
  const hostFilter = useMemo(() => [remoteHost.serverId], [remoteHost.serverId]);
  const activeAgents = useAgents({
    hosts: hostFilter,
    where: (a) => !a.background && (a.status === "running" || a.requiresAttention),
  });
  const workspaces = useWorkspaces({
    hosts: hostFilter,
    where: (w) => !w.background,
  });

  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: colors.surface0 }}
      contentContainerStyle={{
        padding: layout.compact ? 12 : 24,
        alignItems: "center",
      }}
    >
      <View style={{ width: "100%", maxWidth: 960, gap: 16 }}>
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 10,
            flexWrap: "wrap",
          }}
        >
          <View style={{ gap: 2 }}>
            <Text style={{ color: colors.foreground, fontSize: 18, fontWeight: "700" }}>
              {remoteHost.label}
            </Text>
            <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>
              跨机实时状态视图；若该设备也安装了总控台插件，完整大管家控制面板位于该设备对应的大管家入口。
            </Text>
          </View>
          <Pill
            icon="Server"
            label={remoteHost.status === "online" ? "在线" : remoteHost.status}
            color={
              remoteHost.status === "online"
                ? colors.statusSuccess
                : colors.foregroundMuted
            }
            backgroundColor={colors.surface1}
            borderColor={colors.border}
          />
        </View>

        <SectionCard
          icon="Activity"
          title="运行中或待查看的会话"
          count={activeAgents.length}
          colors={colors}
        >
          {activeAgents.length === 0 ? (
            <EmptyBox
              colors={colors}
              text="该设备当前没有运行中或待关注的会话。"
            />
          ) : (
            activeAgents.slice(0, 20).map((ref) => (
              <RemoteAgentCard
                key={`${ref.hostId}:${ref.id}`}
                agentRef={ref}
                hostLabel={remoteHost.label}
                colors={colors}
                onOpenAgent={onOpenAgent}
              />
            ))
          )}
        </SectionCard>

        <SectionCard
          icon="Folder"
          title="工作区列表"
          count={workspaces.length}
          colors={colors}
        >
          {workspaces.length === 0 ? (
            <EmptyBox
              colors={colors}
              text={
                remoteHost.status === "online"
                  ? "该设备暂无活跃工作区。"
                  : "该设备当前离线，连接恢复后将自动显示工作区。"
              }
            />
          ) : (
            workspaces.slice(0, 30).map((ref) => (
              <RemoteWorkspaceCard
                key={`${ref.hostId}:${ref.id}`}
                wsRef={ref}
                colors={colors}
                onOpenWorkspace={onOpenWorkspace}
              />
            ))
          )}
        </SectionCard>
      </View>
    </ScrollView>
  );
}

function RemoteSidebarGroup({
  remoteHost,
  colors,
  onSelectHost,
  onOpenWorkspace,
}: {
  remoteHost: PluginHostSummary;
  colors: Colors;
  onSelectHost: () => void;
  onOpenWorkspace?: (workspaceId: string, serverId: string) => void;
}) {
  const hostFilter = useMemo(() => [remoteHost.serverId], [remoteHost.serverId]);
  const projectRefs = useProjects({ hosts: hostFilter });
  const online = remoteHost.status === "online";

  return (
    <View style={{ gap: 2, marginTop: 8 }}>
      <Pressable
        accessibilityRole="button"
        onPress={onSelectHost}
        style={({ pressed }) => ({
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          paddingHorizontal: 10,
          paddingVertical: 4,
          opacity: pressed ? 0.7 : 1,
        })}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          <View
            style={{
              width: 6,
              height: 6,
              borderRadius: 999,
              backgroundColor: online
                ? colors.statusSuccess
                : colors.foregroundMuted,
            }}
          />
          <Text
            style={{
              color: colors.foregroundMuted,
              fontSize: 11,
              fontWeight: "700",
            }}
          >
            {remoteHost.label}
          </Text>
        </View>
        <Text style={{ color: colors.foregroundMuted, fontSize: 11 }}>
          {`${projectRefs.length}`}
        </Text>
      </Pressable>
      {projectRefs.map((ref) => (
        <RemoteProjectRow
          key={`${ref.hostId}:${ref.id}`}
          projectRef={ref}
          hostId={remoteHost.serverId}
          colors={colors}
          onOpenWorkspace={onOpenWorkspace}
        />
      ))}
    </View>
  );
}

function InboxItemCard({
  item,
  colors,
  busy,
  run,
  onSelectProject,
  onOpenAgent,
}: {
  item: InboxItem;
  colors: Colors;
  busy: boolean;
  run: RunAction;
  onSelectProject: (workspaceId: string) => void;
  onOpenAgent?: (agentId: string) => void;
}) {
  const chiefId = item.state.chief?.agentId;
  const projectPill = (
    <Pill
      icon="Folder"
      label={item.projectName}
      color={colors.foreground}
      backgroundColor={colors.surface1}
      borderColor={colors.border}
    />
  );
  const openPanelBtn = (
    <ActionButton
      compact
      icon="LayoutDashboard"
      label="打开面板"
      variant="ghost"
      colors={colors}
      onPress={() => onSelectProject(item.workspaceId)}
    />
  );
  const openChiefBtn =
    chiefId && onOpenAgent ? (
      <ActionButton
        compact
        icon="MessageSquare"
        label="进大管家对话"
        variant="ghost"
        colors={colors}
        onPress={() => onOpenAgent(chiefId)}
      />
    ) : null;

  switch (item.kind) {
    case "sentinel": {
      const t = item.sentinel;
      const tone =
        t.severity === "critical" ? colors.statusDanger : colors.statusWarning;
      const errLine = lastLine(t.lastOutput) || "检查命令以非零状态退出";
      return (
        <ItemCard colors={colors} accentColor={tone}>
          <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
            {projectPill}
            <Pill
              icon="ShieldAlert"
              label={t.severity === "critical" ? "严重哨兵失败" : "警告哨兵失败"}
              color={tone}
              backgroundColor={colors.surface1}
              borderColor={tone}
            />
            <Text style={{ color: colors.foreground, fontSize: 14, fontWeight: "700", flexShrink: 1 }}>
              {t.name}
            </Text>
          </View>
          <Text style={{ color: colors.foregroundMuted, fontSize: 12, lineHeight: 18 }}>
            {errLine}
            {t.failingSinceUtc ? `（持续 ${formatAge(t.failingSinceUtc)}）` : ""}
          </Text>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
            <ActionButton
              compact
              icon="Play"
              label="立即重跑"
              variant="secondary"
              colors={colors}
              disabled={busy}
              onPress={() =>
                void run(
                  item.workspaceId,
                  { op: "manage_sentinel", data: { action: "run", sentinelId: t.sentinelId } },
                  `已重新运行哨兵「${t.name}」`,
                )
              }
            />
            {openChiefBtn}
            {openPanelBtn}
          </View>
        </ItemCard>
      );
    }

    case "contract_halted": {
      const c = item.contract;
      return (
        <ItemCard colors={colors} accentColor={colors.statusDanger}>
          <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
            {projectPill}
            <Pill
              icon="AlertOctagon"
              label={`连续 ${c.failStreak} 次未过 · 已暂停`}
              color={colors.statusDanger}
              backgroundColor={colors.surface1}
              borderColor={colors.statusDanger}
            />
            <Text style={{ color: colors.foreground, fontSize: 14, fontWeight: "700", flexShrink: 1 }}>
              {`轨道「${c.track}」`}
            </Text>
          </View>
          {Boolean(c.locked?.goal) && (
            <Text style={{ color: colors.foregroundMuted, fontSize: 12, lineHeight: 18 }}>
              {`目标：${c.locked!.goal.slice(0, 180)}`}
            </Text>
          )}
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
            <ActionButton
              compact
              icon="Play"
              label="原契约继续"
              variant="primary"
              colors={colors}
              disabled={busy}
              onPress={() =>
                void run(
                  item.workspaceId,
                  { op: "resume_contract", track: c.track },
                  `轨道「${c.track}」已恢复派单`,
                )
              }
            />
            <ActionButton
              compact
              icon="Archive"
              label="归档此轨道"
              variant="secondary"
              colors={colors}
              disabled={busy}
              onPress={() =>
                void run(
                  item.workspaceId,
                  { op: "archive_contract", track: c.track },
                  `轨道「${c.track}」已归档`,
                )
              }
            />
            {openChiefBtn}
            {openPanelBtn}
          </View>
        </ItemCard>
      );
    }

    case "schedule_failed": {
      const sc = item.schedule;
      return (
        <ItemCard colors={colors} accentColor={colors.statusDanger}>
          <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
            {projectPill}
            <Pill
              icon="XCircle"
              label="定时任务失败"
              color={colors.statusDanger}
              backgroundColor={colors.surface1}
              borderColor={colors.statusDanger}
            />
            <Text style={{ color: colors.foreground, fontSize: 14, fontWeight: "700", flexShrink: 1 }}>
              {sc.name || sc.scheduleId}
            </Text>
          </View>
          <Text style={{ color: colors.foregroundMuted, fontSize: 12, lineHeight: 18 }}>
            {sc.lastReport?.error || sc.lastReport?.summary || "定时任务执行失败"}
          </Text>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
            {Boolean(sc.cron) && (
              <ActionButton
                compact
                icon="Play"
                label="立即重试"
                variant="secondary"
                colors={colors}
                disabled={busy}
                onPress={() =>
                  void run(
                    item.workspaceId,
                    { op: "manage_schedule", data: { action: "run_once", scheduleId: sc.scheduleId } },
                    `已触发重试：${sc.name || sc.scheduleId}`,
                  )
                }
              />
            )}
            <ActionButton
              compact
              icon="CheckCheck"
              label="确认已阅"
              variant="ghost"
              colors={colors}
              disabled={busy}
              onPress={() =>
                void run(
                  item.workspaceId,
                  { op: "manage_schedule", data: { action: "ack_report", scheduleId: sc.scheduleId } },
                  "已确认",
                )
              }
            />
            {openPanelBtn}
          </View>
        </ItemCard>
      );
    }

    case "chief_overdue": {
      const chief = item.state.chief!;
      return (
        <ItemCard colors={colors} accentColor={colors.statusDanger}>
          <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
            {projectPill}
            <Pill
              icon="RefreshCw"
              label="大管家需换班"
              color={colors.statusDanger}
              backgroundColor={colors.surface1}
              borderColor={colors.statusDanger}
            />
            <Text style={{ color: colors.foreground, fontSize: 13, fontWeight: "600" }}>
              {`上下文已压缩 ${chief.compactCount}/${chief.maxCompacts} 次，新派单已锁定`}
            </Text>
          </View>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
            <ActionButton
              compact
              icon="RefreshCw"
              label="去面板换班"
              variant="primary"
              colors={colors}
              onPress={() => onSelectProject(item.workspaceId)}
            />
            {openChiefBtn}
          </View>
        </ItemCard>
      );
    }

    case "repo_error":
      return (
        <ItemCard colors={colors} accentColor={colors.statusDanger}>
          <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
            {projectPill}
            <Pill
              icon="GitBranch"
              label="主目录仓库异常"
              color={colors.statusDanger}
              backgroundColor={colors.surface1}
              borderColor={colors.statusDanger}
            />
          </View>
          <Text style={{ color: colors.foregroundMuted, fontSize: 12, lineHeight: 18 }}>
            {item.message.slice(0, 220)}
          </Text>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
            {openChiefBtn}
            {openPanelBtn}
          </View>
        </ItemCard>
      );

    case "contract_draft": {
      const c = item.contract;
      const d = c.draft!;
      const deliv = d.evidence.filter((e) => e.kind === "deliverable").length;
      const meas = d.evidence.length - deliv;
      return (
        <ItemCard colors={colors} accentColor={colors.accent}>
          <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
            {projectPill}
            <Pill
              icon="FileText"
              label={c.locked ? `契约修订稿（拟替换第 ${c.revision} 版）` : "新契约草稿待锁定"}
              color={colors.accent}
              backgroundColor={colors.surface1}
              borderColor={colors.accent}
            />
            <Text style={{ color: colors.foreground, fontSize: 14, fontWeight: "700", flexShrink: 1 }}>
              {c.track}
            </Text>
          </View>
          <Text style={{ color: colors.foreground, fontSize: 13, lineHeight: 19 }}>
            {`目标：${d.goal}`}
          </Text>
          {Boolean(d.boundary) && (
            <Text style={{ color: colors.foregroundMuted, fontSize: 12, lineHeight: 18 }}>
              {`边界：${d.boundary.slice(0, 180)}`}
            </Text>
          )}
          <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>
            {`产出要求 ${deliv} 项 · 验收度量 ${meas} 项 · 红线 ${d.redLines.length} 条`}
          </Text>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
            <ActionButton
              compact
              icon="Lock"
              label="锁定生效"
              variant="primary"
              colors={colors}
              disabled={busy}
              onPress={() =>
                void run(
                  item.workspaceId,
                  { op: "lock_contract", track: c.track },
                  `已锁定契约「${c.track}」`,
                )
              }
            />
            <ActionButton
              compact
              icon="Pencil"
              label="打开面板查看/编辑"
              variant="secondary"
              colors={colors}
              onPress={() => onSelectProject(item.workspaceId)}
            />
            <ActionButton
              compact
              label="丢弃草稿"
              variant="ghost"
              colors={colors}
              disabled={busy}
              onPress={() =>
                void run(
                  item.workspaceId,
                  { op: "discard_draft", track: c.track },
                  `已丢弃草稿「${c.track}」`,
                )
              }
            />
          </View>
        </ItemCard>
      );
    }

    case "decision_proposed": {
      const d = item.decision;
      return (
        <ItemCard colors={colors} accentColor={colors.statusWarning}>
          <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
            {projectPill}
            <Pill
              icon="Lock"
              label={`待确认墓碑 · ${d.decisionId}`}
              color={colors.statusWarning}
              backgroundColor={colors.surface1}
              borderColor={colors.statusWarning}
            />
            <Text style={{ color: colors.foreground, fontSize: 14, fontWeight: "700", flexShrink: 1 }}>
              {d.verdict}
            </Text>
          </View>
          <Text style={{ color: colors.foregroundMuted, fontSize: 12, lineHeight: 18 }}>
            {`依据：${d.evidence}`}
          </Text>
          <Text style={{ color: colors.foreground, fontSize: 12, lineHeight: 18 }}>
            {`禁令：${d.ban}`}
          </Text>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
            <ActionButton
              compact
              icon="Check"
              label="确认生效"
              variant="primary"
              colors={colors}
              disabled={busy}
              onPress={() =>
                void run(
                  item.workspaceId,
                  { op: "confirm_decision", decisionId: d.decisionId },
                  `墓碑 ${d.decisionId} 已生效`,
                )
              }
            />
            <ActionButton
              compact
              label="驳回"
              variant="ghost"
              colors={colors}
              disabled={busy}
              onPress={() =>
                void run(
                  item.workspaceId,
                  { op: "reject_decision", decisionId: d.decisionId },
                  `已驳回 ${d.decisionId}`,
                )
              }
            />
            {openPanelBtn}
          </View>
        </ItemCard>
      );
    }

    case "sentinel_proposed": {
      const t = item.sentinel;
      return (
        <ItemCard colors={colors} accentColor={colors.accent}>
          <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
            {projectPill}
            <Pill
              icon="ShieldCheck"
              label="待批准哨兵命令更新"
              color={colors.accent}
              backgroundColor={colors.surface1}
              borderColor={colors.accent}
            />
            <Text style={{ color: colors.foreground, fontSize: 14, fontWeight: "700", flexShrink: 1 }}>
              {t.name}
            </Text>
          </View>
          {Boolean(t.proposedReason) && (
            <Text style={{ color: colors.foreground, fontSize: 12, lineHeight: 18 }}>
              {`修改原因：${t.proposedReason}`}
            </Text>
          )}
          <Text style={{ color: colors.foregroundMuted, fontSize: 12, lineHeight: 18 }}>
            {`当前命令：${t.command}`}
          </Text>
          <Text style={{ color: colors.accent, fontSize: 12, lineHeight: 18 }}>
            {`提议新命令：${t.proposedCommand}`}
          </Text>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
            <ActionButton
              compact
              icon="Check"
              label="批准并立即重跑"
              variant="primary"
              colors={colors}
              disabled={busy}
              onPress={() =>
                void run(
                  item.workspaceId,
                  {
                    op: "manage_sentinel",
                    data: { action: "approve_proposal", sentinelId: t.sentinelId },
                  },
                  `已更新哨兵「${t.name}」命令并重跑`,
                )
              }
            />
            <ActionButton
              compact
              label="驳回"
              variant="ghost"
              colors={colors}
              disabled={busy}
              onPress={() =>
                void run(
                  item.workspaceId,
                  {
                    op: "manage_sentinel",
                    data: { action: "reject_proposal", sentinelId: t.sentinelId },
                  },
                  `已驳回哨兵「${t.name}」的修改提议`,
                )
              }
            />
            {openPanelBtn}
          </View>
        </ItemCard>
      );
    }

    case "insight": {
      const i = item.insight;
      return (
        <InsightView i={i} colors={colors}>
          <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8, marginTop: 4 }}>
            {projectPill}
            {i.status === "kept" && (
              <Pill
                label="已留存"
                color={colors.foregroundMuted}
                backgroundColor={colors.surface0}
                borderColor={colors.border}
              />
            )}
            <ActionButton
              compact
              icon="ArrowRight"
              label="采纳，交给大管家"
              variant="primary"
              colors={colors}
              disabled={busy || !item.state.chief}
              onPress={() =>
                void run(
                  item.workspaceId,
                  { op: "decide_insight", insightId: i.insightId, decision: "adopt" },
                  "已转给大管家推进",
                )
              }
            />
            {i.status === "new" && (
              <ActionButton
                compact
                label="留着"
                colors={colors}
                disabled={busy}
                onPress={() =>
                  void run(
                    item.workspaceId,
                    { op: "decide_insight", insightId: i.insightId, decision: "keep" },
                    "已留存",
                  )
                }
              />
            )}
            <ActionButton
              compact
              label="没用"
              variant="ghost"
              colors={colors}
              disabled={busy}
              onPress={() =>
                void run(
                  item.workspaceId,
                  { op: "decide_insight", insightId: i.insightId, decision: "dismiss" },
                  "已归档，后续巡检会避开同类",
                )
              }
            />
            {i.agentId && onOpenAgent && (
              <ActionButton
                compact
                icon="MessageSquare"
                label="去追问"
                variant="ghost"
                colors={colors}
                onPress={() => onOpenAgent(i.agentId!)}
              />
            )}
          </View>
        </InsightView>
      );
    }

    case "alert": {
      const a = item.alert;
      const tone =
        a.severity === "critical" ? colors.statusDanger : colors.statusWarning;
      return (
        <ItemCard colors={colors} accentColor={tone}>
          <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
            {projectPill}
            <Pill
              icon="ShieldAlert"
              label={`${a.severity === "critical" ? "严重红牌" : "警告红牌"} · ${a.source}`}
              color={tone}
              backgroundColor={colors.surface1}
              borderColor={tone}
            />
            <Text style={{ color: colors.foregroundMuted, fontSize: 11 }}>
              {`${formatAge(a.openedAtUtc)}前`}
            </Text>
          </View>
          <Text style={{ color: colors.foreground, fontSize: 13, lineHeight: 19 }}>
            {a.summary}
          </Text>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
            <ActionButton
              compact
              icon="Check"
              label="标记已解决"
              variant="secondary"
              colors={colors}
              disabled={busy}
              onPress={() =>
                void run(
                  item.workspaceId,
                  { op: "manage_alert", data: { action: "resolve", alertId: a.alertId } },
                  "红牌已解决",
                )
              }
            />
            {openPanelBtn}
          </View>
        </ItemCard>
      );
    }

    case "schedule_issue": {
      const sc = item.schedule;
      const rep = sc.lastReport!;
      const openCount = rep.findings.filter((f) => f.status === "open").length;
      return (
        <ItemCard colors={colors} accentColor={colors.statusWarning}>
          <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
            {projectPill}
            <Pill
              icon="Clock"
              label={`${rep.verdict} · ${sc.name || sc.scheduleId}`}
              color={colors.statusWarning}
              backgroundColor={colors.surface1}
              borderColor={colors.statusWarning}
            />
            {openCount > 0 && (
              <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>
                {`${openCount} 条待处理发现`}
              </Text>
            )}
          </View>
          {Boolean(rep.summary) && (
            <Text style={{ color: colors.foregroundMuted, fontSize: 12, lineHeight: 18 }}>
              {rep.summary.slice(0, 220)}
            </Text>
          )}
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
            <ActionButton
              compact
              icon="CheckCheck"
              label="确认已阅"
              variant="secondary"
              colors={colors}
              disabled={busy}
              onPress={() =>
                void run(
                  item.workspaceId,
                  { op: "manage_schedule", data: { action: "ack_report", scheduleId: sc.scheduleId } },
                  "已确认该巡检报告",
                )
              }
            />
            {openPanelBtn}
          </View>
        </ItemCard>
      );
    }

    case "audit_unacked": {
      const a = item.audit;
      return (
        <ItemCard colors={colors} accentColor={colors.statusWarning}>
          <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
            {projectPill}
            <Pill
              icon="ClipboardCheck"
              label={`未确认审计 · ${a.verdict}`}
              color={colors.statusWarning}
              backgroundColor={colors.surface1}
              borderColor={colors.statusWarning}
            />
            <Text style={{ color: colors.foreground, fontSize: 13, fontWeight: "600" }}>
              {a.path}
            </Text>
          </View>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
            <ActionButton
              compact
              icon="CheckCheck"
              label="确认已读"
              variant="secondary"
              colors={colors}
              disabled={busy}
              onPress={() =>
                void run(
                  item.workspaceId,
                  { op: "ack_audit", data: { path: a.path, sha256: a.sha256 } },
                  "审计报告已确认",
                )
              }
            />
            {openPanelBtn}
          </View>
        </ItemCard>
      );
    }
  }
}

function DecisionInboxPane({
  inbox,
  hostLabel,
  remoteHosts,
  showRemoteSummary,
  colors,
  layout,
  busy,
  run,
  onSelectProject,
  onSelectHost,
  onOpenAgent,
  onOpenWorkspace,
}: {
  inbox: InboxModel;
  hostLabel: string;
  remoteHosts: readonly PluginHostSummary[];
  showRemoteSummary: boolean;
  colors: Colors;
  layout: PluginScreenProps["layout"];
  busy: boolean;
  run: RunAction;
  onSelectProject: (workspaceId: string) => void;
  onSelectHost: (hostId: string) => void;
  onOpenAgent?: (agentId: string, serverId?: string) => void;
  onOpenWorkspace?: (workspaceId: string, serverId: string) => void;
}) {
  const [projectFilter, setProjectFilter] = useState<string>("all");
  const filterItems = (arr: InboxItem[]) =>
    projectFilter === "all"
      ? arr
      : arr.filter((x) => x.workspaceId === projectFilter);

  const blockers = filterItems(inbox.byGroup.blocker);
  const approvals = filterItems(inbox.byGroup.approval);
  const insights = filterItems(inbox.byGroup.insight);
  const attention = filterItems(inbox.byGroup.attention);
  const totalFiltered =
    blockers.length + approvals.length + insights.length + attention.length;

  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: colors.surface0 }}
      contentContainerStyle={{
        padding: layout.compact ? 12 : 24,
        alignItems: "center",
      }}
    >
      <View style={{ width: "100%", maxWidth: 960, gap: 16 }}>
        {/* Header + Summary Pills */}
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 10,
            flexWrap: "wrap",
          }}
        >
          <View style={{ gap: 2 }}>
            <Text style={{ color: colors.foreground, fontSize: 19, fontWeight: "700" }}>
              待我拍板
            </Text>
            <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>
              {`${hostLabel} · 跨项目决策收件箱（原地处理，不用逐个项目翻找）`}
            </Text>
          </View>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
            {inbox.blockerCount > 0 && (
              <Pill
                icon="AlertOctagon"
                label={`阻断 ${inbox.blockerCount}`}
                color={colors.statusDanger}
                backgroundColor={colors.surface1}
                borderColor={colors.statusDanger}
              />
            )}
            {inbox.approvalCount > 0 && (
              <Pill
                icon="Lock"
                label={`待拍板 ${inbox.approvalCount}`}
                color={colors.accent}
                backgroundColor={colors.surface1}
                borderColor={colors.accent}
              />
            )}
            {inbox.newInsightCount > 0 && (
              <Pill
                icon="Lightbulb"
                label={`新洞见 ${inbox.newInsightCount}`}
                color={colors.accent}
                backgroundColor={colors.surface1}
                borderColor={colors.border}
              />
            )}
            {inbox.attentionCount > 0 && (
              <Pill
                icon="Clock"
                label={`待阅 ${inbox.attentionCount}`}
                color={colors.statusWarning}
                backgroundColor={colors.surface1}
                borderColor={colors.border}
              />
            )}
          </View>
        </View>

        {/* Project Filter Chips inside Inbox */}
        {inbox.projects.length > 1 && inbox.items.length > 0 && (
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
            <ActionButton
              compact
              label={`全部项目 (${inbox.items.length})`}
              variant={projectFilter === "all" ? "primary" : "secondary"}
              colors={colors}
              onPress={() => setProjectFilter("all")}
            />
            {inbox.projects
              .filter((p) => p.itemsCount > 0)
              .map((p) => (
                <ActionButton
                  key={p.scopeId}
                  compact
                  label={`${p.name} (${p.itemsCount})`}
                  variant={
                    projectFilter === p.targetWorkspaceId ? "primary" : "secondary"
                  }
                  colors={colors}
                  onPress={() => setProjectFilter(p.targetWorkspaceId)}
                />
              ))}
          </View>
        )}

        {/* Inbox Zero */}
        {totalFiltered === 0 && (
          <ItemCard colors={colors} accentColor={colors.statusSuccess}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
              <Icon name="CheckCircle2" size={18} color={colors.statusSuccess} />
              <Text style={{ color: colors.foreground, fontSize: 15, fontWeight: "700" }}>
                当前全部清空，没有需要你拍板的事项
              </Text>
            </View>
            <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>
              点击左侧任意项目可进入该项目的完整总控台面板；有新阻断、契约草稿或巡检洞见时会自动汇入这里。
            </Text>
          </ItemCard>
        )}

        {blockers.length > 0 && (
          <SectionCard
            icon="AlertOctagon"
            title="紧急阻断"
            count={blockers.length}
            colors={colors}
          >
            {blockers.map((it) => (
              <InboxItemCard
                key={it.id}
                item={it}
                colors={colors}
                busy={busy}
                run={run}
                onSelectProject={onSelectProject}
                onOpenAgent={(id) => onOpenAgent?.(id)}
              />
            ))}
          </SectionCard>
        )}

        {approvals.length > 0 && (
          <SectionCard
            icon="Lock"
            title="待你审批"
            count={approvals.length}
            colors={colors}
          >
            {approvals.map((it) => (
              <InboxItemCard
                key={it.id}
                item={it}
                colors={colors}
                busy={busy}
                run={run}
                onSelectProject={onSelectProject}
                onOpenAgent={(id) => onOpenAgent?.(id)}
              />
            ))}
          </SectionCard>
        )}

        {insights.length > 0 && (
          <SectionCard
            icon="Lightbulb"
            title="巡检洞见"
            count={insights.length}
            colors={colors}
          >
            {insights.map((it) => (
              <InboxItemCard
                key={it.id}
                item={it}
                colors={colors}
                busy={busy}
                run={run}
                onSelectProject={onSelectProject}
                onOpenAgent={(id) => onOpenAgent?.(id)}
              />
            ))}
          </SectionCard>
        )}

        {attention.length > 0 && (
          <SectionCard
            icon="Clock"
            title="待阅巡检与普通告警"
            count={attention.length}
            colors={colors}
          >
            {attention.map((it) => (
              <InboxItemCard
                key={it.id}
                item={it}
                colors={colors}
                busy={busy}
                run={run}
                onSelectProject={onSelectProject}
                onOpenAgent={(id) => onOpenAgent?.(id)}
              />
            ))}
          </SectionCard>
        )}

        {/* Compact All-Projects Strip */}
        <SectionCard
          icon="Crown"
          title={`项目总览 · ${hostLabel}`}
          count={inbox.projects.length}
          colors={colors}
        >
          {inbox.projects.length === 0 ? (
            <EmptyBox
              colors={colors}
              text="当前没有启用总控台的项目"
              hint="在任意会话输入 /chief 即可启用项目级大管家与总控台。"
            />
          ) : (
            inbox.projects.map((p) => {
              const lastVerdict = p.state.verdicts.at(-1);
              const accent =
                p.blockerCount > 0
                  ? colors.statusDanger
                  : p.badgeCount > 0
                    ? colors.statusWarning
                    : colors.statusSuccess;
              return (
                <ItemCard key={p.scopeId} colors={colors} accentColor={accent}>
                  <View
                    style={{
                      flexDirection: "row",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 10,
                      flexWrap: "wrap",
                    }}
                  >
                    <View style={{ flex: 1, minWidth: 180, gap: 3 }}>
                      <Text
                        style={{
                          color: colors.foreground,
                          fontSize: 14,
                          fontWeight: "700",
                        }}
                      >
                        {p.name}
                      </Text>
                      <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>
                        {[
                          p.hasChief ? "大管家在值" : "无大管家",
                          `进行中 ${p.activeWorkers} 单`,
                          `契约 ${p.liveContracts} 份`,
                          p.enabledSentinels > 0
                            ? p.failingSentinels > 0
                              ? `哨兵 ${p.failingSentinels}/${p.enabledSentinels} 异常`
                              : `哨兵 ${p.enabledSentinels} 全绿`
                            : "",
                          lastVerdict
                            ? `最近判决 ${lastVerdict.overall}（${lastVerdict.track}）`
                            : "",
                        ]
                          .filter(Boolean)
                          .join(" · ")}
                      </Text>
                    </View>
                    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
                      <ActionButton
                        icon="LayoutDashboard"
                        label="控制面板"
                        compact
                        variant="primary"
                        onPress={() => onSelectProject(p.targetWorkspaceId)}
                        colors={colors}
                      />
                      {p.state.chief && onOpenAgent && (
                        <ActionButton
                          icon="MessageSquare"
                          label="进入对话"
                          compact
                          variant="secondary"
                          onPress={() => onOpenAgent(p.state.chief!.agentId)}
                          colors={colors}
                        />
                      )}
                    </View>
                  </View>
                </ItemCard>
              );
            })
          )}
        </SectionCard>

        {/* Cross-host summary cards when viewing All Hosts */}
        {showRemoteSummary && remoteHosts.length > 0 && (
          <SectionCard
            icon="Server"
            title="其他已连接设备"
            count={remoteHosts.length}
            colors={colors}
          >
            {remoteHosts.map((rh) => (
              <RemoteHostSummaryCard
                key={rh.serverId}
                remoteHost={rh}
                colors={colors}
                onSelectHost={() => onSelectHost(rh.serverId)}
                onOpenWorkspace={onOpenWorkspace}
              />
            ))}
          </SectionCard>
        )}
      </View>
    </ScrollView>
  );
}

function RemoteHostSummaryCard({
  remoteHost,
  colors,
  onSelectHost,
  onOpenWorkspace,
}: {
  remoteHost: PluginHostSummary;
  colors: Colors;
  onSelectHost: () => void;
  onOpenWorkspace?: (workspaceId: string, serverId: string) => void;
}) {
  const hostFilter = useMemo(() => [remoteHost.serverId], [remoteHost.serverId]);
  const projects = useProjects({ hosts: hostFilter });
  const activeAgents = useAgents({
    hosts: hostFilter,
    where: (a) => !a.background && (a.status === "running" || a.requiresAttention),
  });
  const workspaces = useWorkspaces({
    hosts: hostFilter,
    where: (w) => !w.background,
  });
  const firstWs = useWorkspace(workspaces[0] ?? "");
  const online = remoteHost.status === "online";

  return (
    <ItemCard
      colors={colors}
      accentColor={online ? colors.accent : colors.border}
    >
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 10,
          flexWrap: "wrap",
        }}
      >
        <View style={{ flex: 1, minWidth: 180, gap: 2 }}>
          <Text style={{ color: colors.foreground, fontSize: 14, fontWeight: "700" }}>
            {remoteHost.label}
          </Text>
          <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>
            {`${online ? "在线" : remoteHost.status} · ${projects.length} 个项目 · ${activeAgents.length} 个运行中/待关注会话`}
          </Text>
        </View>
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
          <ActionButton
            compact
            icon="Server"
            label="查看设备会话"
            variant="secondary"
            colors={colors}
            onPress={onSelectHost}
          />
          {firstWs && onOpenWorkspace && (
            <ActionButton
              compact
              icon="ExternalLink"
              label="切到该设备"
              variant="ghost"
              colors={colors}
              onPress={() => onOpenWorkspace(firstWs.id, remoteHost.serverId)}
            />
          )}
        </View>
      </View>
    </ItemCard>
  );
}

export function ChiefHubScreen({
  params,
  theme,
  host,
  layout,
  navigation,
}: PluginScreenProps) {
  const { list, error } = useOverviewStream();
  const hosts = useHosts();
  const call = useRpc(control);
  const toast = useToast();
  const [selectedWorkspaceId, setSelectedWorkspaceId] = useState<string>(
    params.workspaceId ?? "",
  );
  const [selectedHostId, setSelectedHostId] = useState<string>(host.id);
  const [busy, setBusy] = useState(false);
  const c = theme.colors;

  useEffect(() => {
    setSelectedWorkspaceId(params.workspaceId ?? "");
    if (params.workspaceId) setSelectedHostId(host.id);
  }, [params.workspaceId, host.id]);

  useEffect(() => {
    const jumpAgentId = params.jumpAgentId;
    if (!jumpAgentId || !navigation) return;
    const jumpKey = `${host.id}:${jumpAgentId}:${params.ts ?? ""}`;
    if (handledJumpKeys.has(jumpKey)) return;
    const tsNum = params.ts ? Number(params.ts) : NaN;
    if (Number.isFinite(tsNum) && Date.now() - tsNum > 10000) return;
    rememberJumpKey(jumpKey);
    navigation.openAgent({
      agentId: jumpAgentId,
      serverId: host.id,
      focusHost: true,
    });
  }, [params.jumpAgentId, params.ts, host.id, navigation]);

  const inbox = useMemo(() => buildInbox(list ?? []), [list]);
  const remoteHosts = useMemo(
    () => hosts.filter((h) => h.serverId !== host.id),
    [hosts, host.id],
  );
  const showLocalHost = selectedHostId === "all" || selectedHostId === host.id;
  const activeRemoteHost =
    selectedHostId !== "all" && selectedHostId !== host.id
      ? remoteHosts.find((h) => h.serverId === selectedHostId) ?? null
      : null;

  const run: RunAction = async (workspaceId, action, successMsg = "已保存") => {
    setBusy(true);
    try {
      await call({ workspaceId, action });
      toast.show(successMsg, { variant: "success" });
      return true;
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
      return false;
    } finally {
      setBusy(false);
    }
  };

  const openAgent = navigation
    ? (agentId: string, serverId = host.id) =>
        navigation.openAgent({ agentId, serverId, focusHost: true })
    : undefined;
  const openWorkspace = navigation
    ? (workspaceId: string, serverId = host.id) =>
        navigation.openWorkspace({ workspaceId, serverId, focusHost: true })
    : undefined;

  if (!list) {
    if (error) {
      return (
        <View style={{ flex: 1, backgroundColor: c.surface0, padding: 24 }}>
          <EmptyBox text={error} colors={c} />
        </View>
      );
    }
    return <Loading />;
  }

  const matchedProject = selectedWorkspaceId
    ? inbox.projects.find(
        (p) =>
          p.targetWorkspaceId === selectedWorkspaceId ||
          p.scopeId === selectedWorkspaceId,
      )
    : undefined;
  const matchedChiefId = matchedProject?.state.chief?.agentId;

  const hostFilterChips =
    hosts.length > 1 ? (
      <View style={{ gap: 6 }}>
        <Text
          style={{
            color: c.foregroundMuted,
            fontSize: 11,
            fontWeight: "700",
            paddingHorizontal: 2,
          }}
        >
          机器设备
        </Text>
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
          {[
            { id: host.id, label: host.label, online: true },
            ...remoteHosts.map((h) => ({
              id: h.serverId,
              label: h.label,
              online: h.status === "online",
            })),
            { id: "all", label: "全部", online: true },
          ].map((opt) => {
            const active = selectedHostId === opt.id;
            return (
              <Pressable
                key={opt.id}
                accessibilityRole="button"
                onPress={() => {
                  setSelectedHostId(opt.id);
                  if (opt.id !== host.id && opt.id !== "all") {
                    setSelectedWorkspaceId("");
                  }
                }}
                style={({ pressed }) => ({
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 5,
                  paddingHorizontal: 8,
                  paddingVertical: 4,
                  borderRadius: 999,
                  borderWidth: 1,
                  borderColor: active ? c.accent : c.border,
                  backgroundColor: active ? c.surface2 : c.surface0,
                  opacity: pressed ? 0.75 : 1,
                })}
              >
                {opt.id !== "all" && (
                  <View
                    style={{
                      width: 6,
                      height: 6,
                      borderRadius: 999,
                      backgroundColor: opt.online
                        ? c.statusSuccess
                        : c.foregroundMuted,
                    }}
                  />
                )}
                <Text
                  style={{
                    color: active ? c.accent : c.foregroundMuted,
                    fontSize: 11,
                    fontWeight: active ? "700" : "500",
                  }}
                >
                  {opt.label}
                </Text>
              </Pressable>
            );
          })}
        </View>
      </View>
    ) : null;

  const rightPane = activeRemoteHost ? (
    <RemoteHostPane
      remoteHost={activeRemoteHost}
      colors={c}
      layout={layout}
      onOpenAgent={openAgent}
      onOpenWorkspace={openWorkspace}
    />
  ) : selectedWorkspaceId ? (
    <TowerBoard
      key={selectedWorkspaceId}
      workspaceId={selectedWorkspaceId}
      theme={theme}
      layout={layout}
      navigation={navigation}
      headerSlot={
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 8,
            flexWrap: "wrap",
            backgroundColor: c.surface1,
            borderColor: c.border,
            borderWidth: 1,
            borderRadius: 12,
            paddingHorizontal: 12,
            paddingVertical: 8,
          }}
        >
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: 8,
              flexWrap: "wrap",
            }}
          >
            {layout.compact && (
              <ActionButton
                icon="ArrowLeft"
                label="收件箱"
                compact
                variant="secondary"
                onPress={() => setSelectedWorkspaceId("")}
                colors={c}
              />
            )}
            <Text style={{ color: c.foreground, fontSize: 14, fontWeight: "700" }}>
              {matchedProject?.name || selectedWorkspaceId}
            </Text>
            {matchedChiefId && openAgent && (
              <ActionButton
                icon="MessageSquare"
                label="进入大管家对话"
                compact
                variant="primary"
                onPress={() => openAgent(matchedChiefId, host.id)}
                colors={c}
              />
            )}
            {openAgent && (
              <ActionButton
                icon="Lightbulb"
                label="新开参谋窗"
                compact
                variant="secondary"
                disabled={busy}
                onPress={() => {
                  setBusy(true);
                  void call({
                    workspaceId: selectedWorkspaceId,
                    action: { op: "open_advisor", preset: "progress" },
                  })
                    .then((res) => {
                      toast.show("已开启只读参谋窗", { variant: "success" });
                      if (res.agentId) openAgent(res.agentId, host.id);
                    })
                    .catch((e) =>
                      toast.error(e instanceof Error ? e.message : String(e)),
                    )
                    .finally(() => setBusy(false));
                }}
                colors={c}
              />
            )}
          </View>
          <Pill
            icon="Server"
            label={host.label}
            color={c.foregroundMuted}
            backgroundColor={c.surface2}
            borderColor={c.border}
          />
        </View>
      }
    />
  ) : (
    <DecisionInboxPane
      inbox={inbox}
      hostLabel={host.label}
      remoteHosts={remoteHosts}
      showRemoteSummary={selectedHostId === "all"}
      colors={c}
      layout={layout}
      busy={busy}
      run={run}
      onSelectProject={(wsId) => {
        setSelectedHostId(host.id);
        setSelectedWorkspaceId(wsId);
      }}
      onSelectHost={(hId) => {
        setSelectedHostId(hId);
        setSelectedWorkspaceId("");
      }}
      onOpenAgent={openAgent}
      onOpenWorkspace={openWorkspace}
    />
  );

  // Compact / Mobile Layout: top switcher bar + full-width active view
  if (layout.compact) {
    return (
      <View style={{ flex: 1, backgroundColor: c.surface0 }}>
        <View
          style={{
            backgroundColor: c.surface1,
            borderBottomColor: c.border,
            borderBottomWidth: 1,
            paddingHorizontal: 12,
            paddingVertical: 10,
            gap: 8,
          }}
        >
          {hostFilterChips}
          {showLocalHost && (
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
              <ActionButton
                compact
                icon="Inbox"
                label={
                  inbox.badgeCount > 0
                    ? `待我拍板 (${inbox.badgeCount})`
                    : "待我拍板"
                }
                variant={!selectedWorkspaceId ? "primary" : "secondary"}
                colors={c}
                onPress={() => setSelectedWorkspaceId("")}
              />
              {inbox.projects.map((p) => (
                <ActionButton
                  key={p.scopeId}
                  compact
                  label={
                    p.badgeCount > 0 ? `${p.name} (${p.badgeCount})` : p.name
                  }
                  variant={
                    selectedWorkspaceId === p.targetWorkspaceId
                      ? "primary"
                      : "secondary"
                  }
                  colors={c}
                  onPress={() => setSelectedWorkspaceId(p.targetWorkspaceId)}
                />
              ))}
            </View>
          )}
        </View>
        {rightPane}
      </View>
    );
  }

  // Wide / Desktop Layout: unified Hub sidebar (Inbox + host filter + per-project panels) + right main pane
  return (
    <View style={{ flex: 1, flexDirection: "row", backgroundColor: c.surface0 }}>
      <View
        style={{
          width: 248,
          backgroundColor: c.surface1,
          borderRightColor: c.border,
          borderRightWidth: 1,
        }}
      >
        <ScrollView
          style={{ flex: 1 }}
          contentContainerStyle={{ padding: 12, gap: 12 }}
        >
          {/* Host Filter or Host Badge */}
          {hostFilterChips ?? (
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                gap: 6,
                paddingHorizontal: 6,
              }}
            >
              <Icon name="Server" size={13} color={c.foregroundMuted} />
              <Text
                numberOfLines={1}
                style={{
                  color: c.foregroundMuted,
                  fontSize: 12,
                  fontWeight: "600",
                }}
              >
                {host.label}
              </Text>
            </View>
          )}

          {/* Decision Inbox Entry */}
          {showLocalHost && (
            <Pressable
              accessibilityRole="button"
              onPress={() => setSelectedWorkspaceId("")}
              style={({ pressed }) => ({
                flexDirection: "row",
                alignItems: "center",
                gap: 8,
                paddingVertical: 9,
                paddingHorizontal: 10,
                borderRadius: 8,
                backgroundColor: !selectedWorkspaceId ? c.surface2 : "transparent",
                borderWidth: 1,
                borderColor: !selectedWorkspaceId ? c.border : "transparent",
                opacity: pressed ? 0.75 : 1,
              })}
            >
              <Icon
                name="Inbox"
                size={15}
                color={!selectedWorkspaceId ? c.accent : c.foregroundMuted}
              />
              <Text
                style={{
                  flex: 1,
                  color: !selectedWorkspaceId ? c.foreground : c.foregroundMuted,
                  fontSize: 13,
                  fontWeight: !selectedWorkspaceId ? "700" : "600",
                }}
              >
                待我拍板
              </Text>
              {inbox.badgeCount > 0 && (
                <View
                  style={{
                    backgroundColor:
                      inbox.blockerCount > 0 ? c.statusDanger : c.statusWarning,
                    borderRadius: 999,
                    paddingHorizontal: 6,
                    paddingVertical: 1,
                  }}
                >
                  <Text
                    style={{
                      color: c.accentForeground,
                      fontSize: 11,
                      fontWeight: "700",
                    }}
                  >
                    {String(inbox.badgeCount)}
                  </Text>
                </View>
              )}
            </Pressable>
          )}

          {/* Local Host Projects */}
          {showLocalHost && (
            <View style={{ gap: 2 }}>
              <View
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "space-between",
                  paddingHorizontal: 10,
                  paddingVertical: 4,
                }}
              >
                <Text
                  style={{
                    color: c.foregroundMuted,
                    fontSize: 11,
                    fontWeight: "700",
                  }}
                >
                  {hosts.length > 1 ? `${host.label} · 项目面板` : "项目面板"}
                </Text>
                <Text style={{ color: c.foregroundMuted, fontSize: 11 }}>
                  {`${inbox.projects.length}`}
                </Text>
              </View>
              {inbox.projects.length === 0 ? (
                <Text
                  style={{
                    color: c.foregroundMuted,
                    fontSize: 12,
                    paddingHorizontal: 10,
                    paddingVertical: 6,
                  }}
                >
                  暂无总控台项目
                </Text>
              ) : (
                inbox.projects.map((p) => (
                  <HubProjectNavRow
                    key={p.scopeId}
                    project={p}
                    active={
                      selectedWorkspaceId === p.targetWorkspaceId ||
                      selectedWorkspaceId === p.scopeId
                    }
                    colors={c}
                    onSelect={() => setSelectedWorkspaceId(p.targetWorkspaceId)}
                    onOpenChief={
                      openAgent
                        ? (agentId) => openAgent(agentId, host.id)
                        : undefined
                    }
                  />
                ))
              )}
            </View>
          )}

          {/* Remote Hosts Projects */}
          {remoteHosts
            .filter(
              (rh) =>
                selectedHostId === "all" || selectedHostId === rh.serverId,
            )
            .map((rh) => (
              <RemoteSidebarGroup
                key={rh.serverId}
                remoteHost={rh}
                colors={c}
                onSelectHost={() => {
                  setSelectedHostId(rh.serverId);
                  setSelectedWorkspaceId("");
                }}
                onOpenWorkspace={openWorkspace}
              />
            ))}
        </ScrollView>
      </View>

      <View style={{ flex: 1 }}>{rightPane}</View>
    </View>
  );
}
