import { useEffect, useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  useAgent,
  useHosts,
  useSubscription,
  useWorkspace,
  type PluginScreenProps,
  type PluginSidebarItemProps,
} from "@getpaseo/plugin/client";
import {
  Icon,
  Loading,
  ScrollView,
  SidebarRow,
} from "@getpaseo/plugin/client/ui";
import {
  overview,
  type ScheduleVerdict,
  type State,
} from "../shared/contracts";
import { TowerBoard } from "./panel";
import {
  ActionButton,
  EmptyBox,
  ItemCard,
  Pill,
  SectionCard,
  type Colors,
} from "./ui";

function isIssue(v?: ScheduleVerdict | null) {
  return v === "CRITICAL" || v === "WARNING" || v === "WATCH" || v === "FAILED";
}

function shortId(id: string) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(id) ? id.slice(0, 8) : id;
}

function baseName(root: string) {
  const parts = root.replace(/\\/g, "/").replace(/\/+$/, "").split("/");
  return parts[parts.length - 1] || root;
}

function formatAge(iso: string) {
  const mins = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 60000));
  if (mins < 60) return `${mins} 分钟`;
  const hours = mins / 60;
  return hours < 48
    ? `${hours.toFixed(1)} 小时`
    : `${(hours / 24).toFixed(1)} 天`;
}

function useOverviewStream() {
  const [list, setList] = useState<State[] | null>(null);
  const sub = useSubscription(overview, {}, setList);
  return {
    list,
    error: sub.status === "error" ? sub.error.message : "",
  };
}

function countStateAlerts(s: State) {
  const openAlerts = s.redAlerts.filter((a) => a.status === "open").length;
  const unackedAudits = s.auditFiles.filter((a) => a.unacked).length;
  const scheduleIssues = s.schedules.filter(
    (sc) => sc.lastReport && !sc.lastReport.acked && isIssue(sc.lastReport.verdict),
  ).length;
  return {
    openAlerts,
    unackedAudits,
    scheduleIssues,
    total: openAlerts + unackedAudits + scheduleIssues,
  };
}

function sortStatesByProject(states: State[]) {
  return [...states].sort((a, b) => {
    const na = a.root ? baseName(a.root) : a.workspaceId;
    const nb = b.root ? baseName(b.root) : b.workspaceId;
    return na.localeCompare(nb);
  });
}

const handledJumpKeys = new Set<string>();

function rememberJumpKey(key: string) {
  handledJumpKeys.add(key);
  if (handledJumpKeys.size > 60) {
    const oldest = handledJumpKeys.values().next().value;
    if (oldest) handledJumpKeys.delete(oldest);
  }
}

function PinnedChiefSidebarRow({
  state,
  theme,
  currentScreen,
  openScreen,
}: {
  state: State;
  theme: PluginSidebarItemProps["theme"];
  currentScreen: PluginSidebarItemProps["currentScreen"];
  openScreen: PluginSidebarItemProps["openScreen"];
}) {
  const chief = state.chief!;
  const targetWsId = chief.workspaceId || state.workspaceId;
  const ws = useWorkspace(targetWsId);
  const agent = useAgent(chief.agentId);
  const c = theme.colors;

  const projectName =
    ws?.projectDisplayName ||
    (state.root ? baseName(state.root) : state.workspaceId);
  const alerts = countStateAlerts(state);
  const activeWorkers = state.workers.filter((w) => w.status === "active").length;
  const isOverdue = chief.handoffRequired;
  const isRunning = agent?.status === "running";

  const icon = isOverdue
    ? "AlertOctagon"
    : isRunning
      ? "Activity"
      : "MessageSquare";

  const isTowerActive =
    currentScreen?.screenId === "hub" &&
    currentScreen.params.workspaceId === targetWsId &&
    !currentScreen.params.jumpAgentId;

  const trailing = (
    <Pressable
      onPress={() =>
        openScreen({ screenId: "hub", params: { workspaceId: targetWsId } })
      }
      hitSlop={6}
      accessibilityRole="button"
      accessibilityLabel={`打开 ${projectName} 总控台`}
      style={({ pressed }) => ({
        flexDirection: "row",
        alignItems: "center",
        gap: 4,
        opacity: pressed ? 0.65 : 1,
        paddingVertical: 2,
        paddingHorizontal: 2,
      })}
    >
      {activeWorkers > 0 && (
        <View
          style={{
            backgroundColor: c.surface2,
            borderColor: c.border,
            borderWidth: 1,
            borderRadius: 999,
            paddingHorizontal: 5,
            paddingVertical: 1,
          }}
        >
          <Text
            style={{
              color: c.foregroundMuted,
              fontSize: 10,
              fontWeight: "600",
            }}
          >
            {`W${activeWorkers}`}
          </Text>
        </View>
      )}
      {alerts.total > 0 || isOverdue ? (
        <View
          style={{
            backgroundColor: c.statusDanger,
            borderRadius: 999,
            paddingHorizontal: 5,
            paddingVertical: 1,
          }}
        >
          <Text
            style={{
              color: c.accentForeground,
              fontSize: 10,
              fontWeight: "700",
            }}
          >
            {alerts.total > 0 ? String(alerts.total) : "!"}
          </Text>
        </View>
      ) : (
        <View
          style={{
            backgroundColor: c.surface2,
            borderColor: c.border,
            borderWidth: 1,
            borderRadius: 6,
            padding: 3,
          }}
        >
          <Icon name="LayoutDashboard" size={11} color={c.foregroundMuted} />
        </View>
      )}
    </Pressable>
  );

  return (
    <SidebarRow
      id={`chief-${chief.agentId}`}
      icon={icon}
      label={projectName}
      active={isTowerActive}
      trailing={trailing}
      onPress={() =>
        openScreen({
          screenId: "hub",
          params: {
            workspaceId: targetWsId,
            jumpAgentId: chief.agentId,
            ts: String(Date.now()),
          },
        })
      }
    />
  );
}

export function ChiefSidebarItem({
  theme,
  host,
  currentScreen,
  openScreen,
}: PluginSidebarItemProps) {
  const { list } = useOverviewStream();
  const hosts = useHosts();
  const c = theme.colors;
  const chiefs = sortStatesByProject((list ?? []).filter((s) => Boolean(s.chief)));
  const totalAlerts = chiefs.reduce(
    (sum, s) => sum + countStateAlerts(s).total,
    0,
  );
  const anyOverdue = chiefs.some((s) => Boolean(s.chief?.handoffRequired));
  const label = hosts.length > 1 ? `大管家 · ${host.label}` : "大管家";

  const trailing =
    chiefs.length > 0 || totalAlerts > 0 ? (
      <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
        {chiefs.length > 0 && (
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
              {String(chiefs.length)}
            </Text>
          </View>
        )}
        {(totalAlerts > 0 || anyOverdue) && (
          <View
            style={{
              backgroundColor: c.statusDanger,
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
              {totalAlerts > 0 ? String(totalAlerts) : "!"}
            </Text>
          </View>
        )}
      </View>
    ) : undefined;

  return (
    <>
      <SidebarRow
        id="hub"
        icon="Crown"
        label={label}
        active={
          currentScreen?.screenId === "hub" && !currentScreen.params.workspaceId
        }
        trailing={trailing}
        onPress={() => openScreen({ screenId: "hub" })}
      />
      {chiefs.map((s) => (
        <PinnedChiefSidebarRow
          key={s.chief!.agentId}
          state={s}
          theme={theme}
          currentScreen={currentScreen}
          openScreen={openScreen}
        />
      ))}
    </>
  );
}

function ChiefSessionCard({
  state,
  hostId,
  colors,
  onOpenChat,
  onOpenTower,
  onOpenWorker,
}: {
  state: State;
  hostId: string;
  colors: Colors;
  onOpenChat?: (agentId: string) => void;
  onOpenTower: (workspaceId: string) => void;
  onOpenWorker?: (agentId: string) => void;
}) {
  const chief = state.chief!;
  const targetWorkspaceId = chief.workspaceId || state.workspaceId;
  const ws = useWorkspace(targetWorkspaceId);
  const agent = useAgent(chief.agentId);

  const projectName =
    ws?.projectDisplayName || (state.root ? baseName(state.root) : state.workspaceId);
  const chiefName =
    agent?.title?.trim() ||
    (chief.label && chief.label !== chief.agentId
      ? chief.label
      : shortId(chief.agentId));

  const activeWorkers = state.workers.filter((w) => w.status === "active");
  const alerts = countStateAlerts(state);
  const isOverdue = chief.handoffRequired;
  const isWarn = !isOverdue && chief.turns >= chief.warnTurns;
  const statusColor = isOverdue
    ? colors.statusDanger
    : isWarn
      ? colors.statusWarning
      : colors.statusSuccess;
  const statusLabel = isOverdue
    ? "需换班"
    : isWarn
      ? "接近上限"
      : agent?.status === "running"
        ? "思考执行中"
        : "值班中";

  const accent =
    isOverdue || alerts.openAlerts > 0
      ? colors.statusDanger
      : alerts.total > 0 || isWarn
        ? colors.statusWarning
        : colors.statusSuccess;

  return (
    <ItemCard colors={colors} accentColor={accent}>
      {/* Top Row: Project + Chief Title + Status */}
      <View
        style={{
          flexDirection: "row",
          alignItems: "flex-start",
          justifyContent: "space-between",
          gap: 10,
          flexWrap: "wrap",
        }}
      >
        <View style={{ flex: 1, minWidth: 180, gap: 4 }}>
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: 6,
              flexWrap: "wrap",
            }}
          >
            <Icon name="Crown" size={15} color={colors.accent} />
            <Text
              style={{
                color: colors.foreground,
                fontSize: 15,
                fontWeight: "700",
              }}
            >
              {projectName}
            </Text>
            <Pill
              label={`第 ${state.generation || 1} 任`}
              color={colors.foregroundMuted}
              backgroundColor={colors.surface1}
              borderColor={colors.border}
            />
          </View>
          <Text
            style={{ color: colors.foregroundMuted, fontSize: 12 }}
            numberOfLines={1}
          >
            {`会话：${chiefName}（${shortId(chief.agentId)}）· 已值班 ${formatAge(chief.boundAtUtc)}`}
          </Text>
        </View>

        <Pill
          icon={isOverdue ? "AlertOctagon" : "Activity"}
          label={statusLabel}
          color={statusColor}
          backgroundColor={colors.surface1}
          borderColor={statusColor}
        />
      </View>

      {/* Compact Status Pills */}
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
        <Pill
          label={`轮次 ${chief.turns}/${chief.hardTurns}`}
          color={isOverdue ? colors.statusDanger : colors.foregroundMuted}
          backgroundColor={colors.surface1}
          borderColor={colors.border}
        />
        <Pill
          icon="Wrench"
          label={`Worker ${activeWorkers.length}`}
          color={
            activeWorkers.length ? colors.accent : colors.foregroundMuted
          }
          backgroundColor={colors.surface1}
          borderColor={colors.border}
        />
        <Pill
          icon="ShieldAlert"
          label={`红牌 ${alerts.openAlerts}`}
          color={
            alerts.openAlerts ? colors.statusDanger : colors.foregroundMuted
          }
          backgroundColor={colors.surface1}
          borderColor={
            alerts.openAlerts ? colors.statusDanger : colors.border
          }
        />
        {alerts.scheduleIssues > 0 && (
          <Pill
            icon="Clock"
            label={`巡检异常 ${alerts.scheduleIssues}`}
            color={colors.statusWarning}
            backgroundColor={colors.surface1}
            borderColor={colors.statusWarning}
          />
        )}
        <Pill
          icon="Compass"
          label={`主假设 ${state.hypotheses.length}`}
          color={colors.foregroundMuted}
          backgroundColor={colors.surface1}
          borderColor={colors.border}
        />
      </View>

      {/* Active Worker Quick Preview */}
      {activeWorkers.length > 0 && (
        <View
          style={{
            backgroundColor: colors.surface1,
            borderColor: colors.border,
            borderWidth: 1,
            borderRadius: 8,
            padding: 8,
            gap: 6,
          }}
        >
          <Text
            style={{
              color: colors.foregroundMuted,
              fontSize: 11,
              fontWeight: "600",
            }}
          >
            在跑 Worker
          </Text>
          {activeWorkers.map((w) => (
            <View
              key={w.workerId}
              style={{
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 8,
              }}
            >
              <Text
                style={{ color: colors.foreground, fontSize: 12, flex: 1 }}
                numberOfLines={1}
              >
                {`[${w.track}] ${w.goal}`}
              </Text>
              {onOpenWorker && (
                <ActionButton
                  icon="ExternalLink"
                  label="查看"
                  compact
                  variant="ghost"
                  onPress={() => onOpenWorker(w.agentId)}
                  colors={colors}
                />
              )}
            </View>
          ))}
        </View>
      )}

      {/* Actions */}
      <View
        style={{
          flexDirection: "row",
          flexWrap: "wrap",
          gap: 8,
          justifyContent: "flex-end",
          paddingTop: 2,
        }}
      >
        <ActionButton
          icon="LayoutDashboard"
          label="打开总控台"
          variant="secondary"
          onPress={() => onOpenTower(targetWorkspaceId)}
          colors={colors}
        />
        {onOpenChat && (
          <ActionButton
            icon="MessageSquare"
            label="进入大管家对话"
            variant="primary"
            onPress={() => onOpenChat(chief.agentId)}
            colors={colors}
          />
        )}
      </View>
      {/* Keep hostId referenced for future multi-host badges */}
      {!hostId && null}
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
  const [selectedWorkspaceId, setSelectedWorkspaceId] = useState<string>(
    params.workspaceId ?? "",
  );
  const c = theme.colors;

  useEffect(() => {
    setSelectedWorkspaceId(params.workspaceId ?? "");
  }, [params.workspaceId]);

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

  // Direct Control Tower view inside the cross-platform Screen (works on iOS/Android/Web/Desktop!)
  if (selectedWorkspaceId) {
    const matchedState = (list ?? []).find(
      (s) =>
        s.workspaceId === selectedWorkspaceId ||
        s.chief?.workspaceId === selectedWorkspaceId,
    );
    const matchedChiefId = matchedState?.chief?.agentId;
    return (
      <TowerBoard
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
            <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
              <ActionButton
                icon="ArrowLeft"
                label="返回大管家总览"
                compact
                variant="secondary"
                onPress={() => setSelectedWorkspaceId("")}
                colors={c}
              />
              {matchedChiefId && navigation && (
                <ActionButton
                  icon="MessageSquare"
                  label="进入大管家对话"
                  compact
                  variant="primary"
                  onPress={() =>
                    navigation.openAgent({
                      agentId: matchedChiefId,
                      serverId: host.id,
                      focusHost: true,
                    })
                  }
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
    );
  }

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

  const withChief = sortStatesByProject(list.filter((s) => Boolean(s.chief)));
  const withoutChief = list.filter(
    (s) =>
      !s.chief &&
      (s.hypotheses.length > 0 ||
        s.redAlerts.some((a) => a.status === "open") ||
        s.decisions.length > 0 ||
        s.schedules.length > 0),
  );
  const totalWorkers = withChief.reduce(
    (sum, s) => sum + s.workers.filter((w) => w.status === "active").length,
    0,
  );
  const totalOpenAlerts = withChief.reduce(
    (sum, s) => sum + countStateAlerts(s).openAlerts,
    0,
  );

  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: c.surface0 }}
      contentContainerStyle={{
        padding: layout.compact ? 12 : 24,
        alignItems: "center",
      }}
    >
      <View style={{ width: "100%", maxWidth: 980, gap: 16 }}>
        {/* Header Summary Card */}
        <View
          style={{
            backgroundColor: c.surface1,
            borderColor: c.border,
            borderWidth: 1,
            borderRadius: 14,
            padding: 18,
            gap: 12,
          }}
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
            <View style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
              <View
                style={{
                  width: 38,
                  height: 38,
                  borderRadius: 10,
                  backgroundColor: c.surface2,
                  borderColor: c.border,
                  borderWidth: 1,
                  alignItems: "center",
                  justifyContent: "center",
                }}
              >
                <Icon name="Crown" size={20} color={c.accent} />
              </View>
              <View style={{ gap: 2 }}>
                <Text
                  style={{
                    color: c.foreground,
                    fontSize: 18,
                    fontWeight: "700",
                  }}
                >
                  大管家指挥中心
                </Text>
                <Text style={{ color: c.foregroundMuted, fontSize: 12 }}>
                  集中查看与进入所有项目的大管家会话及总控台
                </Text>
              </View>
            </View>
            <Pill
              icon="Server"
              label={host.label}
              color={c.foreground}
              backgroundColor={c.surface2}
              borderColor={c.border}
            />
          </View>

          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
            <Pill
              icon="Crown"
              label={`在值大管家 ${withChief.length}`}
              color={c.accent}
              backgroundColor={c.surface0}
              borderColor={c.border}
            />
            <Pill
              icon="Wrench"
              label={`在跑 Worker ${totalWorkers}`}
              color={c.foregroundMuted}
              backgroundColor={c.surface0}
              borderColor={c.border}
            />
            <Pill
              icon="ShieldAlert"
              label={`未闭环红牌 ${totalOpenAlerts}`}
              color={totalOpenAlerts ? c.statusDanger : c.foregroundMuted}
              backgroundColor={c.surface0}
              borderColor={totalOpenAlerts ? c.statusDanger : c.border}
            />
          </View>
        </View>

        {/* Active Chief Sessions */}
        <SectionCard
          icon="Crown"
          title="在值大管家会话"
          count={withChief.length}
          colors={c}
        >
          {!withChief.length && (
            <EmptyBox
              text="当前主机暂无在值大管家"
              hint="在任意项目的会话输入框下方点击「设为大管家」，或输入 /chief 启用后，该会话会自动出现在这里。"
              colors={c}
            />
          )}
          {withChief.map((s) => (
            <ChiefSessionCard
              key={s.workspaceId}
              state={s}
              hostId={host.id}
              colors={c}
              onOpenChat={
                navigation
                  ? (agentId) =>
                      navigation.openAgent({
                        agentId,
                        serverId: host.id,
                        focusHost: true,
                      })
                  : undefined
              }
              onOpenWorker={
                navigation
                  ? (agentId) =>
                      navigation.openAgent({
                        agentId,
                        serverId: host.id,
                        focusHost: true,
                      })
                  : undefined
              }
              onOpenTower={(wsId) => setSelectedWorkspaceId(wsId)}
            />
          ))}
        </SectionCard>

        {/* Inactive projects that still have governance records */}
        {withoutChief.length > 0 && (
          <SectionCard
            icon="FolderKanban"
            title="其他有台账的项目（未设大管家）"
            count={withoutChief.length}
            colors={c}
          >
            {withoutChief.map((s) => {
              const alerts = countStateAlerts(s);
              return (
                <ItemCard key={s.workspaceId} colors={c}>
                  <View
                    style={{
                      flexDirection: "row",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 8,
                      flexWrap: "wrap",
                    }}
                  >
                    <View style={{ gap: 2, flex: 1 }}>
                      <Text
                        style={{
                          color: c.foreground,
                          fontSize: 14,
                          fontWeight: "700",
                        }}
                      >
                        {s.root ? baseName(s.root) : s.workspaceId}
                      </Text>
                      <Text style={{ color: c.foregroundMuted, fontSize: 12 }}>
                        {`假设 ${s.hypotheses.length} · 红牌 ${alerts.openAlerts} · 计划 ${s.schedules.length} · 墓碑 ${s.decisions.filter((d) => d.status === "active").length}`}
                      </Text>
                    </View>
                    <ActionButton
                      icon="LayoutDashboard"
                      label="查看台账"
                      compact
                      variant="secondary"
                      onPress={() => setSelectedWorkspaceId(s.workspaceId)}
                      colors={c}
                    />
                  </View>
                </ItemCard>
              );
            })}
          </SectionCard>
        )}
      </View>
    </ScrollView>
  );
}
