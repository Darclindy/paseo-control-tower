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

  // One line per project: where the Chief is and what the last verdict said.
  const withChief = sortStatesByProject(list.filter((s) => Boolean(s.chief)));

  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: c.surface0 }}
      contentContainerStyle={{
        padding: layout.compact ? 12 : 24,
        alignItems: "center",
      }}
    >
      <View style={{ width: "100%", maxWidth: 980, gap: 16 }}>
        <SectionCard
          icon="Crown"
          title="在值大管家"
          count={withChief.length}
          colors={c}
        >
          {!withChief.length && (
            <EmptyBox
              text="当前没有在值的大管家"
              hint="在任意会话输入 /chief 启用项目级总控台。"
              colors={c}
            />
          )}
          {withChief.map((s) => {
            const chief = s.chief!;
            const target = chief.workspaceId || s.workspaceId;
            const lastVerdict = s.verdicts.at(-1);
            const halted = s.contracts.filter((x) => x.halted).length;
            return (
              <ItemCard
                key={s.workspaceId}
                colors={c}
                accentColor={halted ? c.statusDanger : undefined}
              >
                <Text
                  style={{ color: c.foreground, fontSize: 14, fontWeight: "700" }}
                >
                  {s.root ? baseName(s.root) : s.workspaceId}
                </Text>
                <Text style={{ color: c.foregroundMuted, fontSize: 12 }}>
                  {[
                    `契约 ${s.contracts.filter((x) => x.locked && !x.archivedAtUtc).length} 份`,
                    `进行中 ${s.workers.filter((w) => w.status === "active").length} 单`,
                    lastVerdict
                      ? `最近判决 ${lastVerdict.overall}（${lastVerdict.track}）`
                      : "尚无判决",
                    halted ? `${halted} 条轨道已暂停` : "",
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                </Text>
                <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
                  <ActionButton
                    icon="Crown"
                    label="打开总控台"
                    compact
                    variant="primary"
                    onPress={() => setSelectedWorkspaceId(target)}
                    colors={c}
                  />
                  {navigation && (
                    <ActionButton
                      icon="MessageSquare"
                      label="进入对话"
                      compact
                      variant="secondary"
                      onPress={() =>
                        navigation.openAgent({
                          agentId: chief.agentId,
                          serverId: host.id,
                          focusHost: true,
                        })
                      }
                      colors={c}
                    />
                  )}
                </View>
              </ItemCard>
            );
          })}
        </SectionCard>
      </View>
    </ScrollView>
  );
}
