import { useState, type ReactNode } from "react";
import { Text, View, Pressable } from "react-native";
import {
  useAgent,
  useSettings,
  useSubscription,
  useRpc,
  useWorkspaceLayout,
  type PluginWorkspacePanelProps,
  type PluginWorkspaceRowBadgeItemProps,
} from "@getpaseo/plugin/client";
import {
  Icon,
  Loading,
  Modal,
  ScrollView,
  WorkspaceRowBadge,
  useToast,
} from "@getpaseo/plugin/client/ui";
import {
  changes,
  control,
  settings,
  type State,
  type Action,
  type FindingSeverity,
  type FindingStatus,
  type NotifyPolicy,
  type ScheduleFinding,
  type ScheduleRecord,
  type ScheduleTier,
  type ScheduleVerdict,
} from "../shared/contracts";
import {
  ActionButton,
  EmptyBox,
  FormField,
  ItemCard,
  MetricTile,
  Pill,
  SectionCard,
  type Colors,
} from "./ui";
import { GovernanceSection } from "./contract";

function shortId(id: string) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(id) ? id.slice(0, 8) : id;
}

function formatAge(iso: string) {
  const mins = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 60000));
  if (mins < 60) return `${mins} 分钟`;
  const hours = mins / 60;
  return hours < 48
    ? `${hours.toFixed(1)} 小时`
    : `${(hours / 24).toFixed(1)} 天`;
}

function formatFuture(iso: string) {
  const diffMin = Math.round((Date.parse(iso) - Date.now()) / 60000);
  if (diffMin <= 0) return "即将执行";
  if (diffMin < 60) return `${diffMin} 分钟后`;
  const hours = diffMin / 60;
  return hours < 48
    ? `${hours.toFixed(1)} 小时后`
    : `${(hours / 24).toFixed(1)} 天后`;
}

function isScheduleIssue(v?: ScheduleVerdict | null) {
  return v === "CRITICAL" || v === "WARNING" || v === "WATCH" || v === "FAILED";
}

function verdictMeta(v: ScheduleVerdict, colors: Colors) {
  switch (v) {
    case "CRITICAL":
      return { label: "严重告警", color: colors.statusDanger, icon: "AlertOctagon" };
    case "FAILED":
      return { label: "执行失败", color: colors.statusDanger, icon: "XCircle" };
    case "WARNING":
      return { label: "偏移警告", color: colors.statusWarning, icon: "AlertTriangle" };
    case "WATCH":
      return { label: "观察告警", color: colors.statusWarning, icon: "Eye" };
    case "HEALTHY":
      return { label: "健康", color: colors.statusSuccess, icon: "CheckCircle2" };
    case "NO_MATERIAL_CHANGE":
      return { label: "无实质变化", color: colors.foregroundMuted, icon: "MinusCircle" };
    default:
      return { label: "已运行", color: colors.foregroundMuted, icon: "Clock" };
  }
}

function policyLabel(p: NotifyPolicy) {
  return p === "always"
    ? "每次提醒大管家"
    : p === "off"
      ? "静默"
      : "异常提醒大管家";
}

function tierMeta(tier: ScheduleTier | undefined, colors: Colors) {
  if (tier === "meta")
    return { label: "协作体检", color: colors.accent, icon: "Compass" as const };
  if (tier === "quality")
    return {
      label: "产出抽检",
      color: colors.statusWarning,
      icon: "Search" as const,
    };
  return {
    label: "活性巡检",
    color: colors.foregroundMuted,
    icon: "Activity" as const,
  };
}

const SCHEDULE_PRESETS: Record<
  ScheduleTier,
  { name: string; cron: string; notifyPolicy: NotifyPolicy; prompt: string }
> = {
  liveness: {
    name: "liveness-health-2h",
    cron: "0 */2 * * *",
    notifyPolicy: "on_issue",
    prompt:
      "执行本项目只读活性巡检（严禁修改任何代码、配置或线上资源）：核对核心服务存活、错误率/5xx、关键接口延迟与数据新鲜度（请按本项目补充具体检查端点或日志命令）。若因认证过期等观测工具故障导致无法采样，请在 findings 中单独标明工具/凭据异常，避免与业务故障混淆。完成后调用 ct_submit_report。",
  },
  quality: {
    name: "output-quality-spotcheck",
    cron: "0 10,18 * * *",
    notifyPolicy: "on_issue",
    prompt:
      "以挑刺的真实用户与对抗视角，只读抽检本项目最新一批真实产出（【请补充本项目的只读样本拉取命令或接口】）。不要只报平均指标——直接肉眼查看头部与边缘切片，重点排查：头部有没有不该出现的低质/重复/异常垄断项、与近期基线相比有无反常漂移、最容易被用户吐槽或钻空子的点是什么。附上具体样本证据并调用 ct_submit_report。",
  },
  meta: {
    name: "meta-collab-audit-3d",
    cron: "0 11 */3 * *",
    notifyPolicy: "on_issue",
    prompt:
      "以零上下文独立外部监理视角，只读复盘本项目最近 3 天的协作历史与仓库状态：调用 ct_get_status(verbose=true)、list_agents 并抽查近期大管家关键轮次，同时查看 git log、git status 与 git worktree list。若近 3 天无实质提交或协作活动，直接上报 NO_MATERIAL_CHANGE。否则不留情面地指出最值得警惕的 2–4 个问题（重点留意：是否出现连续返工或补丁叠补丁、关键复杂度或测试盲区是否被淡化、现有巡检是否存在盲区、是否存在僵尸 worktree 或长期未同步的脏工作区），最后调用 ct_submit_report。",
  },
};

function findingSeverityMeta(sev: FindingSeverity, colors: Colors) {
  if (sev === "critical")
    return { label: "严重", color: colors.statusDanger, icon: "AlertOctagon" };
  if (sev === "warning")
    return { label: "警告", color: colors.statusWarning, icon: "AlertTriangle" };
  return { label: "提示", color: colors.accent, icon: "Info" };
}

function findingStatusMeta(status: FindingStatus, colors: Colors) {
  if (status === "promoted")
    return { label: "已转红牌", color: colors.statusDanger };
  if (status === "resolved")
    return { label: "已解决", color: colors.statusSuccess };
  if (status === "dismissed")
    return { label: "已忽略", color: colors.foregroundMuted };
  return null;
}

function useStateStream(workspaceId: string) {
  const [record, set] = useState<{
    forWorkspaceId: string;
    state: State;
  } | null>(null);
  const sub = useSubscription(changes, { workspaceId }, (state) =>
    set({ forWorkspaceId: workspaceId, state }),
  );
  return {
    s: record?.forWorkspaceId === workspaceId ? record.state : null,
    error: sub.status === "error" ? sub.error.message : "",
  };
}

export function Badge({ workspaceId }: PluginWorkspaceRowBadgeItemProps) {
  const { s } = useStateStream(workspaceId);
  if (!s) return null;
  const activeWorkers = s.workers.filter((w) => w.status === "active");
  const isChiefWorkspace =
    Boolean(s.chief) &&
    (s.chief?.workspaceId === workspaceId ||
      (!s.chief?.workspaceId && s.workspaceId === workspaceId));
  const workersHere = activeWorkers.filter(
    (w) => w.workspaceId === workspaceId,
  );

  if (isChiefWorkspace && s.chief) {
    const openAlerts = s.redAlerts.filter((a) => a.status === "open");
    const unackedAudits = s.auditFiles.filter((a) => a.unacked).length;
    const unackedScheduleIssues = s.schedules.filter(
      (sc) =>
        sc.lastReport &&
        !sc.lastReport.acked &&
        isScheduleIssue(sc.lastReport.verdict),
    );
    const alertCount =
      openAlerts.length + unackedAudits + unackedScheduleIssues.length;
    const hasCritical =
      s.chief.handoffRequired ||
      unackedAudits > 0 ||
      openAlerts.some((a) => a.severity === "critical") ||
      unackedScheduleIssues.some(
        (sc) =>
          sc.lastReport?.verdict === "CRITICAL" ||
          sc.lastReport?.verdict === "FAILED",
      );
    const chiefTag = s.chief.handoffRequired ? "👑 需换班" : "👑 大管家";
    return (
      <WorkspaceRowBadge
        tone={
          hasCritical ? "danger" : alertCount > 0 ? "warning" : "success"
        }
        label={[
          chiefTag,
          activeWorkers.length ? `${activeWorkers.length} Worker` : "",
          alertCount ? `🔴 ${alertCount}` : "",
        ]
          .filter(Boolean)
          .join(" · ")}
      />
    );
  }

  if (workersHere.length) {
    const hasStale = workersHere.some((w) => Boolean(w.staleReason));
    return (
      <WorkspaceRowBadge
        tone={hasStale ? "warning" : "info"}
        label={[
          workersHere.length > 1
            ? `🔧 ${workersHere.length} Worker`
            : "🔧 Worker",
          hasStale ? "⚠ 已结束" : "",
        ]
          .filter(Boolean)
          .join(" · ")}
      />
    );
  }

  return null;
}

function ChiefHeroCard({
  chief,
  generation,
  summary,
  colors,
  busy,
  onOpen,
  onRotate,
  onResign,
}: {
  chief: NonNullable<State["chief"]>;
  generation: number;
  summary: {
    workers: number;
    hypotheses: number;
    alerts: number;
    schedules: number;
    scheduleIssues: number;
    decisions: number;
  };
  colors: Colors;
  busy: boolean;
  onOpen?: () => void;
  onRotate: () => void;
  onResign: () => void;
}) {
  const agent = useAgent(chief.agentId);
  const displayName =
    agent?.title?.trim() ||
    (chief.label && chief.label !== chief.agentId
      ? chief.label
      : shortId(chief.agentId));
  const hoursNum = Math.max(
    0,
    (Date.now() - Date.parse(chief.boundAtUtc)) / 3600000,
  );
  const hours = hoursNum.toFixed(1);
  const statusTone = chief.handoffRequired
    ? colors.statusDanger
    : chief.turns >= chief.warnTurns
      ? colors.statusWarning
      : colors.statusSuccess;
  const statusLabel = chief.handoffRequired
    ? "已达换班阈值"
    : chief.turns >= chief.warnTurns
      ? "接近轮次上限"
      : "值班中";

  const turnRatio = chief.turns / Math.max(1, chief.hardTurns);
  const ageRatio = hoursNum / Math.max(1, chief.maxAgeHours);
  const compactRatio = chief.compactCount / Math.max(1, chief.maxCompacts);

  const ratioColor = (r: number) =>
    r >= 1
      ? colors.statusDanger
      : r >= 0.7
        ? colors.statusWarning
        : colors.accent;

  return (
    <View
      style={{
        backgroundColor: colors.surface1,
        borderColor: chief.handoffRequired ? colors.statusDanger : colors.border,
        borderWidth: 1,
        borderRadius: 14,
        padding: 18,
        gap: 14,
      }}
    >
      {/* Top Row: Identity + Status */}
      <View
        style={{
          flexDirection: "row",
          alignItems: "flex-start",
          justifyContent: "space-between",
          gap: 12,
          flexWrap: "wrap",
        }}
      >
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: 12,
            flex: 1,
            minWidth: 200,
          }}
        >
          <View
            style={{
              width: 40,
              height: 40,
              borderRadius: 12,
              backgroundColor: colors.surface2,
              borderColor: colors.border,
              borderWidth: 1,
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            <Icon name="Crown" size={20} color={colors.accent} />
          </View>
          <View style={{ flex: 1, gap: 3 }}>
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                gap: 8,
                flexWrap: "wrap",
              }}
            >
              <Text
                style={{
                  color: colors.foreground,
                  fontSize: 18,
                  fontWeight: "700",
                }}
              >
                {displayName}
              </Text>
              <Pill
                label={shortId(chief.agentId)}
                color={colors.foregroundMuted}
                backgroundColor={colors.surface2}
                borderColor={colors.border}
              />
            </View>
            <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>
              {`第 ${generation || 1} 任大管家 · 值班始于 ${formatAge(chief.boundAtUtc)}前`}
            </Text>
          </View>
        </View>

        <Pill
          icon={chief.handoffRequired ? "AlertOctagon" : "Activity"}
          label={statusLabel}
          color={statusTone}
          backgroundColor={colors.surface2}
          borderColor={statusTone}
        />
      </View>

      {/* Metrics Grid */}
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 10 }}>
        <MetricTile
          label="轮次水位"
          value={`${chief.turns} / ${chief.hardTurns}`}
          sub={`预警 ${chief.warnTurns}`}
          ratio={turnRatio}
          barColor={
            chief.turns >= chief.hardTurns
              ? colors.statusDanger
              : chief.turns >= chief.warnTurns
                ? colors.statusWarning
                : colors.accent
          }
          colors={colors}
        />
        <MetricTile
          label="值班时长"
          value={`${hours}h`}
          sub={`上限 ${chief.maxAgeHours}h`}
          ratio={ageRatio}
          barColor={ratioColor(ageRatio)}
          colors={colors}
        />
        <MetricTile
          label="上下文压缩"
          value={`${chief.compactCount} / ${chief.maxCompacts}`}
          sub="次"
          ratio={compactRatio}
          barColor={ratioColor(compactRatio)}
          colors={colors}
        />
      </View>

      {/* Overview Pills + Actions */}
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 10,
          flexWrap: "wrap",
          paddingTop: 2,
        }}
      >
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
          <Pill
            icon="Wrench"
            label={`活跃 Worker ${summary.workers}`}
            color={colors.foregroundMuted}
            backgroundColor={colors.surface0}
            borderColor={colors.border}
          />
          <Pill
            icon="Compass"
            label={`主假设 ${summary.hypotheses}`}
            color={colors.foregroundMuted}
            backgroundColor={colors.surface0}
            borderColor={colors.border}
          />
          <Pill
            icon="ShieldAlert"
            label={`未闭环红牌 ${summary.alerts}`}
            color={summary.alerts ? colors.statusDanger : colors.foregroundMuted}
            backgroundColor={colors.surface0}
            borderColor={summary.alerts ? colors.statusDanger : colors.border}
          />
          <Pill
            icon="Clock"
            label={
              summary.scheduleIssues
                ? `定时计划 ${summary.schedules}（${summary.scheduleIssues} 异常）`
                : `定时计划 ${summary.schedules}`
            }
            color={
              summary.scheduleIssues
                ? colors.statusWarning
                : colors.foregroundMuted
            }
            backgroundColor={colors.surface0}
            borderColor={
              summary.scheduleIssues ? colors.statusWarning : colors.border
            }
          />
          <Pill
            icon="Lock"
            label={`墓碑 ${summary.decisions}`}
            color={colors.foregroundMuted}
            backgroundColor={colors.surface0}
            borderColor={colors.border}
          />
        </View>

        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
          {onOpen && (
            <ActionButton
              icon="MessageSquare"
              label="打开大管家会话"
              variant="primary"
              disabled={busy}
              onPress={onOpen}
              colors={colors}
            />
          )}
          <ActionButton
            icon="RefreshCw"
            label="生成简报并换班"
            variant="secondary"
            disabled={busy}
            onPress={onRotate}
            colors={colors}
          />
          <ActionButton
            icon="LogOut"
            label="卸任"
            variant="danger"
            disabled={busy}
            onPress={onResign}
            colors={colors}
          />
        </View>
      </View>
    </View>
  );
}

function WorkerCard({
  worker,
  colors,
  busy,
  onOpen,
  onClose,
}: {
  worker: State["workers"][number];
  colors: Colors;
  busy: boolean;
  onOpen?: () => void;
  onClose: () => void;
}) {
  const agent = useAgent(worker.agentId);
  const name = agent?.title?.trim() || shortId(worker.agentId);
  const hasStale = Boolean(worker.staleReason);
  return (
    <ItemCard
      colors={colors}
      accentColor={hasStale ? colors.statusWarning : colors.accent}
    >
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
            label={worker.track}
            color={colors.accent}
            backgroundColor={colors.surface1}
            borderColor={colors.border}
          />
          <Text
            style={{
              color: colors.foreground,
              fontSize: 14,
              fontWeight: "700",
            }}
          >
            {name}
          </Text>
          <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>
            {`已运行 ${formatAge(worker.startedAtUtc)}`}
          </Text>
        </View>
        <View style={{ flexDirection: "row", gap: 6 }}>
          {onOpen && (
            <ActionButton
              icon="ExternalLink"
              label="打开会话"
              compact
              variant="secondary"
              disabled={busy}
              onPress={onOpen}
              colors={colors}
            />
          )}
          <ActionButton
            icon="Unlock"
            label="释放租约"
            compact
            variant="danger"
            disabled={busy}
            onPress={onClose}
            colors={colors}
          />
        </View>
      </View>

      <Text
        style={{ color: colors.foreground, fontSize: 13, lineHeight: 20 }}
      >
        {worker.goal}
      </Text>

      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          flexWrap: "wrap",
          gap: 6,
        }}
      >
        {worker.leases.map((lease) => (
          <Pill
            key={lease}
            icon="KeyRound"
            label={lease}
            color={colors.foreground}
            backgroundColor={colors.surface1}
            borderColor={colors.border}
          />
        ))}
        <Text
          style={{ color: colors.foregroundMuted, fontSize: 12 }}
          numberOfLines={1}
        >
          {worker.worktree}
        </Text>
      </View>

      {hasStale && (
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: 6,
            backgroundColor: colors.surface1,
            borderColor: colors.statusWarning,
            borderWidth: 1,
            borderRadius: 8,
            paddingHorizontal: 10,
            paddingVertical: 6,
          }}
        >
          <Icon name="AlertTriangle" size={14} color={colors.statusWarning} />
          <Text style={{ color: colors.statusWarning, fontSize: 12, flex: 1 }}>
            {`${worker.staleReason}，请核实任务是否已停止并释放租约登记`}
          </Text>
        </View>
      )}
    </ItemCard>
  );
}

function ScheduleCard({
  schedule,
  colors,
  busy,
  onRunOnce,
  onTogglePause,
  onEdit,
  onDelete,
  onAck,
  onOpenReport,
  onOpenAgent,
  onAddFinding,
  onEditFinding,
  onPromoteFinding,
  onSetFindingStatus,
  onDeleteFinding,
}: {
  schedule: ScheduleRecord;
  colors: Colors;
  busy: boolean;
  onRunOnce: () => void;
  onTogglePause: () => void;
  onEdit: () => void;
  onDelete: () => void;
  onAck: () => void;
  onOpenReport?: (path: string) => void;
  onOpenAgent?: (agentId: string) => void;
  onAddFinding: () => void;
  onEditFinding: (f: ScheduleFinding) => void;
  onPromoteFinding: (f: ScheduleFinding) => void;
  onSetFindingStatus: (findingId: string, status: FindingStatus) => void;
  onDeleteFinding: (findingId: string) => void;
}) {
  const rep = schedule.lastReport;
  const tm = tierMeta(schedule.tier, colors);
  const vm = rep ? verdictMeta(rep.verdict, colors) : null;
  const hasIssue = Boolean(rep && isScheduleIssue(rep.verdict));
  const needsAck = Boolean(rep && hasIssue && !rep.acked);
  const accentColor =
    rep?.verdict === "CRITICAL" || rep?.verdict === "FAILED"
      ? colors.statusDanger
      : rep?.verdict === "WARNING" || rep?.verdict === "WATCH"
        ? colors.statusWarning
        : rep?.verdict === "HEALTHY"
          ? colors.statusSuccess
          : undefined;

  return (
    <ItemCard colors={colors} accentColor={accentColor}>
      {/* Header Row */}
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
          <Text
            style={{
              color: colors.foreground,
              fontSize: 14,
              fontWeight: "700",
            }}
          >
            {schedule.name || schedule.scheduleId}
          </Text>
          <Pill
            icon={tm.icon}
            label={tm.label}
            color={tm.color}
            backgroundColor={colors.surface1}
            borderColor={colors.border}
          />
          <Pill
            label={schedule.status === "paused" ? "已暂停" : "运行中"}
            color={
              schedule.status === "paused"
                ? colors.foregroundMuted
                : colors.statusSuccess
            }
            backgroundColor={colors.surface1}
            borderColor={colors.border}
          />
          {vm && (
            <Pill
              icon={vm.icon}
              label={vm.label}
              color={vm.color}
              backgroundColor={colors.surface1}
              borderColor={vm.color}
            />
          )}
          <Pill
            icon="Bell"
            label={policyLabel(schedule.notifyPolicy)}
            color={colors.foregroundMuted}
            backgroundColor={colors.surface1}
            borderColor={colors.border}
          />
        </View>

        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
          <ActionButton
            icon="Play"
            label="立即运行"
            compact
            variant="secondary"
            disabled={busy}
            onPress={onRunOnce}
            colors={colors}
          />
          <ActionButton
            icon={schedule.status === "paused" ? "PlayCircle" : "Pause"}
            label={schedule.status === "paused" ? "恢复" : "暂停"}
            compact
            variant="secondary"
            disabled={busy}
            onPress={onTogglePause}
            colors={colors}
          />
          <ActionButton
            icon="Pencil"
            label="编辑"
            compact
            variant="secondary"
            disabled={busy}
            onPress={onEdit}
            colors={colors}
          />
          <ActionButton
            icon="Trash2"
            label="删除"
            compact
            variant="danger"
            disabled={busy}
            onPress={onDelete}
            colors={colors}
          />
        </View>
      </View>

      {/* Meta Line */}
      <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>
        {[
          schedule.cron ? `周期 ${schedule.cron} (${schedule.timezone})` : "",
          schedule.provider || "",
          schedule.lastRunAtUtc
            ? `上次 ${formatAge(schedule.lastRunAtUtc)}前`
            : "尚未运行",
          schedule.nextRunAtUtc && schedule.status === "active"
            ? `下次 ${formatFuture(schedule.nextRunAtUtc)}`
            : "",
        ]
          .filter(Boolean)
          .join(" · ")}
      </Text>

      {/* Latest Run Summary & Findings */}
      {rep && (
        <View
          style={{
            backgroundColor: colors.surface1,
            borderColor: needsAck && accentColor ? accentColor : colors.border,
            borderWidth: 1,
            borderRadius: 8,
            padding: 10,
            gap: 8,
          }}
        >
          {Boolean(rep.error) ? (
            <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 6 }}>
              <Icon name="XCircle" size={14} color={colors.statusDanger} />
              <Text
                style={{
                  color: colors.statusDanger,
                  fontSize: 12,
                  lineHeight: 18,
                  flex: 1,
                }}
              >
                {`运行失败：${rep.error}`}
              </Text>
            </View>
          ) : (
            Boolean(rep.summary) && (
              <Text
                style={{
                  color: colors.foreground,
                  fontSize: 13,
                  lineHeight: 19,
                }}
              >
                {rep.summary}
              </Text>
            )
          )}

          <View style={{ gap: 8 }}>
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 8,
              }}
            >
              <Text
                style={{
                  color: colors.foregroundMuted,
                  fontSize: 11,
                  fontWeight: "700",
                }}
              >
                {`结构化巡检发现（${rep.findings.length} · ${rep.source === "tool" ? "JSON 上报" : "自动解析"}）`}
              </Text>
              <ActionButton
                icon="Plus"
                label="添加发现"
                compact
                variant="ghost"
                disabled={busy}
                onPress={onAddFinding}
                colors={colors}
              />
            </View>

            {rep.findings.map((f) => {
              const sm = findingSeverityMeta(f.severity, colors);
              const stm = findingStatusMeta(f.status, colors);
              const inactive =
                f.status === "resolved" || f.status === "dismissed";
              return (
                <View
                  key={f.id}
                  style={{
                    backgroundColor: colors.surface2,
                    borderColor: colors.border,
                    borderWidth: 1,
                    borderLeftWidth: 3,
                    borderLeftColor: inactive ? colors.border : sm.color,
                    borderRadius: 8,
                    padding: 10,
                    gap: 6,
                    opacity: inactive ? 0.6 : 1,
                  }}
                >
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
                        icon={sm.icon}
                        label={sm.label}
                        color={sm.color}
                        backgroundColor={colors.surface1}
                        borderColor={sm.color}
                      />
                      {Boolean(f.category && f.category !== "general") && (
                        <Pill
                          label={f.category}
                          color={colors.foregroundMuted}
                          backgroundColor={colors.surface1}
                          borderColor={colors.border}
                        />
                      )}
                      {stm && (
                        <Pill
                          label={stm.label}
                          color={stm.color}
                          backgroundColor={colors.surface1}
                          borderColor={stm.color}
                        />
                      )}
                      <Text
                        style={{
                          color: colors.foreground,
                          fontSize: 13,
                          fontWeight: "700",
                          flexShrink: 1,
                        }}
                      >
                        {f.title}
                      </Text>
                    </View>
                  </View>

                  {Boolean(f.detail) && (
                    <Text
                      style={{
                        color: colors.foregroundMuted,
                        fontSize: 12,
                        lineHeight: 18,
                      }}
                    >
                      {f.detail}
                    </Text>
                  )}

                  {Boolean(f.suggestion) && (
                    <View
                      style={{
                        flexDirection: "row",
                        alignItems: "flex-start",
                        gap: 6,
                        backgroundColor: colors.surface1,
                        borderColor: colors.border,
                        borderWidth: 1,
                        borderRadius: 6,
                        paddingHorizontal: 8,
                        paddingVertical: 5,
                      }}
                    >
                      <Icon name="Lightbulb" size={12} color={colors.accent} />
                      <Text
                        style={{
                          color: colors.foreground,
                          fontSize: 12,
                          lineHeight: 17,
                          flex: 1,
                        }}
                      >
                        {`建议：${f.suggestion}`}
                      </Text>
                    </View>
                  )}

                  <View
                    style={{
                      flexDirection: "row",
                      flexWrap: "wrap",
                      gap: 4,
                      justifyContent: "flex-end",
                    }}
                  >
                    <ActionButton
                      icon="Pencil"
                      label="编辑"
                      compact
                      variant="ghost"
                      disabled={busy}
                      onPress={() => onEditFinding(f)}
                      colors={colors}
                    />
                    {f.status === "open" && (
                      <>
                        <ActionButton
                          icon="ShieldAlert"
                          label="转红牌"
                          compact
                          variant="secondary"
                          disabled={busy}
                          onPress={() => onPromoteFinding(f)}
                          colors={colors}
                        />
                        <ActionButton
                          icon="Check"
                          label="已解决"
                          compact
                          variant="ghost"
                          disabled={busy}
                          onPress={() => onSetFindingStatus(f.id, "resolved")}
                          colors={colors}
                        />
                        <ActionButton
                          icon="EyeOff"
                          label="忽略"
                          compact
                          variant="ghost"
                          disabled={busy}
                          onPress={() => onSetFindingStatus(f.id, "dismissed")}
                          colors={colors}
                        />
                      </>
                    )}
                    {f.status !== "open" && f.status !== "promoted" && (
                      <ActionButton
                        icon="RotateCcw"
                        label="重新打开"
                        compact
                        variant="ghost"
                        disabled={busy}
                        onPress={() => onSetFindingStatus(f.id, "open")}
                        colors={colors}
                      />
                    )}
                    <ActionButton
                      icon="Trash2"
                      label="删除"
                      compact
                      variant="danger"
                      disabled={busy}
                      onPress={() => onDeleteFinding(f.id)}
                      colors={colors}
                    />
                  </View>
                </View>
              );
            })}
          </View>

          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 8,
              flexWrap: "wrap",
            }}
          >
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
              {rep.reportPath && onOpenReport && (
                <ActionButton
                  icon="FileText"
                  label="打开完整报告"
                  compact
                  variant="secondary"
                  onPress={() => onOpenReport(rep.reportPath!)}
                  colors={colors}
                />
              )}
              {rep.agentId && onOpenAgent && (
                <ActionButton
                  icon="ExternalLink"
                  label="查看巡检会话"
                  compact
                  variant="secondary"
                  onPress={() => onOpenAgent(rep.agentId!)}
                  colors={colors}
                />
              )}
            </View>
            {needsAck ? (
              <ActionButton
                icon="CheckCheck"
                label="确认已阅"
                compact
                variant="primary"
                disabled={busy}
                onPress={onAck}
                colors={colors}
              />
            ) : (
              hasIssue && (
                <Pill
                  icon="Check"
                  label="已确认"
                  color={colors.statusSuccess}
                  backgroundColor={colors.surface2}
                  borderColor={colors.border}
                />
              )
            )}
          </View>
        </View>
      )}
    </ItemCard>
  );
}

type ModalKind =
  | ""
  | "hypothesis"
  | "alert"
  | "decision"
  | "supersede"
  | "auditPaths"
  | "preferences"
  | "rotate"
  | "schedule"
  | "finding";

export function TowerBoard({
  workspaceId,
  theme,
  layout,
  navigation,
  headerSlot,
}: Pick<
  PluginWorkspacePanelProps,
  "workspaceId" | "theme" | "layout" | "navigation"
> & { headerSlot?: ReactNode }) {
  const { s, error } = useStateStream(workspaceId);
  const hostSettingsDoc = useSettings(settings);
  const hostPreferences =
    hostSettingsDoc.status === "ready"
      ? hostSettingsDoc.values.chiefPreferences.trim()
      : "";
  const call = useRpc(control);
  const toast = useToast();
  const workspaceLayout = useWorkspaceLayout(workspaceId);
  const c = theme.colors;

  const [busy, setBusy] = useState(false);
  const [modal, setModal] = useState<ModalKind>("");
  const [fields, setFields] = useState<Record<string, string>>({});
  const [alertSeverity, setAlertSeverity] = useState<"critical" | "warning">(
    "critical",
  );
  const [schedulePolicy, setSchedulePolicy] = useState<NotifyPolicy>("on_issue");
  const [scheduleTier, setScheduleTier] = useState<ScheduleTier>("liveness");
  const [editingScheduleId, setEditingScheduleId] = useState<string | null>(
    null,
  );
  const [findingCtx, setFindingCtx] = useState<{
    scheduleId: string;
    findingId: string | null;
  } | null>(null);
  const [findingSeverity, setFindingSeverity] =
    useState<FindingSeverity>("warning");
  const [promotingCtx, setPromotingCtx] = useState<{
    scheduleId: string;
    findingId: string;
  } | null>(null);
  const [archivePrevChief, setArchivePrevChief] = useState(false);
  const [showClosedWorkers, setShowClosedWorkers] = useState(false);
  const [showResolvedAlerts, setShowResolvedAlerts] = useState(false);
  const [showSupersededDecisions, setShowSupersededDecisions] = useState(false);
  const [supersedingId, setSupersedingId] = useState<string | null>(null);

  async function run(action: Action, successMsg = "已保存") {
    setBusy(true);
    try {
      const r = await call({ workspaceId, action });
      if (action.op === "rotate" && r.state.chief)
        navigation?.openAgent({ agentId: r.state.chief.agentId });
      toast.show(successMsg, { variant: "success" });
      setModal("");
      setFields({});
      setPromotingCtx(null);
      setFindingCtx(null);
      return true;
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
      return false;
    } finally {
      setBusy(false);
    }
  }

  function openModal(kind: ModalKind, initial: Record<string, string> = {}) {
    setPromotingCtx(null);
    setFields(initial);
    setAlertSeverity("critical");
    setModal(kind);
  }

  if (!s) {
    if (error) {
      return (
        <View style={{ flex: 1, backgroundColor: c.surface0, padding: 24, gap: 12 }}>
          {headerSlot}
          <EmptyBox text={error} colors={c} />
        </View>
      );
    }
    return <Loading />;
  }

  const chief = s.chief;
  const activeWorkers = s.workers.filter((w) => w.status === "active");
  const closedWorkers = s.workers.filter((w) => w.status === "closed");
  const openAlerts = s.redAlerts.filter((a) => a.status === "open");
  const resolvedAlerts = s.redAlerts.filter((a) => a.status === "resolved");
  const activeDecisions = s.decisions.filter((d) => d.status === "active");
  const supersededDecisions = s.decisions.filter(
    (d) => d.status === "superseded",
  );
  const unackedScheduleIssues = s.schedules.filter(
    (sc) =>
      sc.lastReport &&
      !sc.lastReport.acked &&
      isScheduleIssue(sc.lastReport.verdict),
  ).length;

  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: c.surface0 }}
      contentContainerStyle={{
        padding: layout.compact ? 12 : 24,
        alignItems: "center",
      }}
    >
      <View style={{ width: "100%", maxWidth: 1080, gap: 16 }}>
        {headerSlot}
        {/* 1. Chief Hero Card */}
        {chief ? (
          <ChiefHeroCard
            chief={chief}
            generation={s.generation || 1}
            summary={{
              workers: activeWorkers.length,
              hypotheses: s.hypotheses.length,
              alerts: openAlerts.length,
              schedules: s.schedules.length,
              scheduleIssues: unackedScheduleIssues,
              decisions: activeDecisions.length,
            }}
            colors={c}
            busy={busy}
            onOpen={
              navigation
                ? () => navigation.openAgent({ agentId: chief.agentId })
                : undefined
            }
            onRotate={() => {
              setArchivePrevChief(false);
              openModal("rotate", { notes: s.handoffNotes || "" });
            }}
            onResign={() =>
              void run({ op: "off", agentId: chief.agentId }, "大管家已卸任")
            }
          />
        ) : (
          <View
            style={{
              backgroundColor: c.surface1,
              borderColor: c.border,
              borderWidth: 1,
              borderRadius: 14,
              padding: 20,
              flexDirection: "row",
              alignItems: "center",
              gap: 14,
            }}
          >
            <View
              style={{
                width: 44,
                height: 44,
                borderRadius: 12,
                backgroundColor: c.surface2,
                borderColor: c.border,
                borderWidth: 1,
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              <Icon name="Crown" size={22} color={c.foregroundMuted} />
            </View>
            <View style={{ flex: 1, gap: 4 }}>
              <Text
                style={{
                  color: c.foreground,
                  fontSize: 16,
                  fontWeight: "700",
                }}
              >
                尚未指定大管家
              </Text>
              <Text
                style={{
                  color: c.foregroundMuted,
                  fontSize: 13,
                  lineHeight: 19,
                }}
              >
                在任意会话输入框下方点击「设为大管家」，或输入 /chief 启用项目级总控台。
              </Text>
            </View>
          </View>
        )}
        {chief && (
          <GovernanceSection s={s} colors={c} busy={busy} run={run} />
        )}

        {/* 2. Active Workers & Leases */}
        <SectionCard
          icon="Wrench"
          title="活跃 Worker 与独占租约"
          count={activeWorkers.length}
          colors={c}
          action={
            closedWorkers.length > 0 ? (
              <ActionButton
                icon={showClosedWorkers ? "ChevronUp" : "History"}
                label={
                  showClosedWorkers
                    ? "收起历史"
                    : `历史记录 (${closedWorkers.length})`
                }
                compact
                variant="secondary"
                onPress={() => setShowClosedWorkers(!showClosedWorkers)}
                colors={c}
              />
            ) : undefined
          }
        >
          {!activeWorkers.length && (
            <EmptyBox
              text="当前无活跃 Worker"
              hint="大管家派发写权限/独占资源任务后，会在此实时展示进度与租约锁。"
              colors={c}
            />
          )}
          {activeWorkers.map((w) => (
            <WorkerCard
              key={w.workerId}
              worker={w}
              colors={c}
              busy={busy}
              onOpen={
                navigation
                  ? () => navigation.openAgent({ agentId: w.agentId })
                  : undefined
              }
              onClose={() =>
                void run(
                  {
                    op: "close_worker",
                    data: {
                      workerId: w.workerId,
                      summary: "面板手动释放租约登记",
                    },
                  },
                  "已释放 Worker 租约登记",
                )
              }
            />
          ))}
          {showClosedWorkers && closedWorkers.length > 0 && (
            <View style={{ gap: 8, marginTop: 4 }}>
              <Text
                style={{
                  color: c.foregroundMuted,
                  fontSize: 12,
                  fontWeight: "600",
                }}
              >
                最近已关闭 Worker
              </Text>
              {closedWorkers
                .slice()
                .reverse()
                .slice(0, 8)
                .map((w) => (
                  <View
                    key={w.workerId}
                    style={{
                      backgroundColor: c.surface0,
                      borderColor: c.border,
                      borderWidth: 1,
                      borderRadius: 8,
                      padding: 10,
                      gap: 3,
                    }}
                  >
                    <Text
                      style={{
                        color: c.foreground,
                        fontSize: 13,
                        fontWeight: "600",
                      }}
                    >
                      {`[${w.track}] ${w.goal}`}
                    </Text>
                    <Text style={{ color: c.foregroundMuted, fontSize: 12 }}>
                      {`摘要：${w.summary || "无"} · 结束于 ${w.endedAtUtc ? formatAge(w.endedAtUtc) + "前" : "未知"}`}
                    </Text>
                  </View>
                ))}
            </View>
          )}
        </SectionCard>

        {/* 3. Primary Hypotheses */}
        <SectionCard
          icon="Compass"
          title="当前主假设"
          count={s.hypotheses.length}
          colors={c}
          action={
            <ActionButton
              icon="Plus"
              label="新增 / 更新"
              compact
              variant="secondary"
              disabled={busy}
              onPress={() => openModal("hypothesis")}
              colors={c}
            />
          }
        >
          {!s.hypotheses.length ? (
            <EmptyBox
              text="暂无主假设"
              hint="为每条核心赛道登记主假设与明确的证伪条件，防止研发偏航。"
              colors={c}
            />
          ) : (
            <View
              style={{
                flexDirection: layout.compact ? "column" : "row",
                flexWrap: "wrap",
                gap: 10,
              }}
            >
              {s.hypotheses.map((h) => (
                <ItemCard
                  key={JSON.stringify([h.track, h.key])}
                  colors={c}
                  accentColor={c.accent}
                  style={layout.compact ? undefined : { flex: 1, minWidth: 300 }}
                >
                  <View
                    style={{
                      flexDirection: "row",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 8,
                    }}
                  >
                    <Pill
                      label={`${h.track} / ${h.key}`}
                      color={c.accent}
                      backgroundColor={c.surface1}
                      borderColor={c.border}
                    />
                    <View style={{ flexDirection: "row", gap: 4 }}>
                      <ActionButton
                        icon="Pencil"
                        label="编辑"
                        compact
                        variant="ghost"
                        disabled={busy}
                        onPress={() =>
                          openModal("hypothesis", {
                            track: h.track,
                            key: h.key,
                            claim: h.claim,
                            killCriteria: h.killCriteria,
                          })
                        }
                        colors={c}
                      />
                      <ActionButton
                        icon="Trash2"
                        label="移除"
                        compact
                        variant="danger"
                        disabled={busy}
                        onPress={() =>
                          void run(
                            {
                              op: "manage_hypothesis",
                              data: {
                                action: "remove",
                                track: h.track,
                                key: h.key,
                              },
                            },
                            "已移除主假设",
                          )
                        }
                        colors={c}
                      />
                    </View>
                  </View>

                  <Text
                    style={{
                      color: c.foreground,
                      fontSize: 13,
                      lineHeight: 20,
                    }}
                  >
                    {h.claim}
                  </Text>

                  <View
                    style={{
                      backgroundColor: c.surface1,
                      borderColor: c.border,
                      borderWidth: 1,
                      borderRadius: 8,
                      padding: 10,
                      gap: 4,
                    }}
                  >
                    <Text
                      style={{
                        color: c.statusWarning,
                        fontSize: 11,
                        fontWeight: "700",
                      }}
                    >
                      证伪条件（Kill Criteria）
                    </Text>
                    <Text
                      style={{
                        color: c.foregroundMuted,
                        fontSize: 12,
                        lineHeight: 18,
                      }}
                    >
                      {h.killCriteria}
                    </Text>
                  </View>
                </ItemCard>
              ))}
            </View>
          )}
        </SectionCard>

        {/* 4. Unresolved Red Alerts */}
        <SectionCard
          icon="ShieldAlert"
          title="未闭环红牌"
          count={openAlerts.length}
          colors={c}
          action={
            <View style={{ flexDirection: "row", gap: 8 }}>
              {resolvedAlerts.length > 0 && (
                <ActionButton
                  icon={showResolvedAlerts ? "ChevronUp" : "CheckCircle2"}
                  label={
                    showResolvedAlerts
                      ? "收起已解决"
                      : `已解决 (${resolvedAlerts.length})`
                  }
                  compact
                  variant="secondary"
                  onPress={() => setShowResolvedAlerts(!showResolvedAlerts)}
                  colors={c}
                />
              )}
              <ActionButton
                icon="Plus"
                label="新增红牌"
                compact
                variant="secondary"
                disabled={busy}
                onPress={() => openModal("alert")}
                colors={c}
              />
            </View>
          }
        >
          {!openAlerts.length && (
            <EmptyBox text="当前无未闭环红牌，系统运行正常。" colors={c} />
          )}
          {openAlerts.map((a) => {
            const isCritical = a.severity === "critical";
            const tone = isCritical ? c.statusDanger : c.statusWarning;
            return (
              <ItemCard key={a.alertId} colors={c} accentColor={tone}>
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
                    }}
                  >
                    <Pill
                      icon={isCritical ? "AlertOctagon" : "AlertTriangle"}
                      label={isCritical ? "严重" : "警告"}
                      color={tone}
                      backgroundColor={c.surface1}
                      borderColor={tone}
                    />
                    <Pill
                      label={a.source}
                      color={c.foreground}
                      backgroundColor={c.surface1}
                      borderColor={c.border}
                    />
                    <Pill
                      label={shortId(a.alertId)}
                      color={c.foregroundMuted}
                      backgroundColor={c.surface1}
                      borderColor={c.border}
                    />
                    <Text style={{ color: c.foregroundMuted, fontSize: 12 }}>
                      {`${formatAge(a.openedAtUtc)}前`}
                    </Text>
                  </View>

                  <ActionButton
                    icon="Check"
                    label="标记已解决"
                    compact
                    variant="secondary"
                    disabled={busy}
                    onPress={() =>
                      void run(
                        {
                          op: "manage_alert",
                          data: { action: "resolve", alertId: a.alertId },
                        },
                        "红牌已标记解决",
                      )
                    }
                    colors={c}
                  />
                </View>

                <Text
                  style={{
                    color: c.foreground,
                    fontSize: 13,
                    lineHeight: 20,
                  }}
                >
                  {a.summary}
                </Text>
              </ItemCard>
            );
          })}
          {showResolvedAlerts && resolvedAlerts.length > 0 && (
            <View style={{ gap: 8, marginTop: 4 }}>
              <Text
                style={{
                  color: c.foregroundMuted,
                  fontSize: 12,
                  fontWeight: "600",
                }}
              >
                最近已解决红牌
              </Text>
              {resolvedAlerts
                .slice()
                .reverse()
                .slice(0, 8)
                .map((a) => (
                  <View
                    key={a.alertId}
                    style={{
                      backgroundColor: c.surface0,
                      borderColor: c.border,
                      borderWidth: 1,
                      borderRadius: 8,
                      padding: 10,
                      gap: 3,
                    }}
                  >
                    <Text style={{ color: c.foregroundMuted, fontSize: 12 }}>
                      {`✅ [${shortId(a.alertId)}] ${a.source} · ${a.summary}`}
                    </Text>
                  </View>
                ))}
            </View>
          )}
        </SectionCard>

        {/* 5. Project Schedules & Patrol Findings */}
        <SectionCard
          icon="Clock"
          title="定时计划与巡检发现"
          count={s.schedules.length}
          colors={c}
          action={
            <View style={{ flexDirection: "row", gap: 8 }}>
              <ActionButton
                icon="RefreshCw"
                label="同步计划"
                compact
                variant="secondary"
                disabled={busy}
                onPress={() =>
                  void run({ op: "sync_schedules" }, "已同步项目定时计划")
                }
                colors={c}
              />
              <ActionButton
                icon="Plus"
                label="新建计划"
                compact
                variant="secondary"
                disabled={busy}
                onPress={() => {
                  setEditingScheduleId(null);
                  setScheduleTier("liveness");
                  setSchedulePolicy("on_issue");
                  openModal("schedule", {
                    timezone: "Asia/Shanghai",
                    cron: "0 */2 * * *",
                  });
                }}
                colors={c}
              />
            </View>
          }
        >
          {!s.schedules.length && (
            <EmptyBox
              text="当前项目暂无定时计划"
              hint="点击「新建计划」创建由总控台托管的巡检/审计计划，或点击「同步计划」自动发现本项目已有计划。插件会自动向定时 Agent 注入 ct_submit_report 并把异常路由给现役大管家。"
              colors={c}
            />
          )}
          {s.schedules.map((sc) => (
            <ScheduleCard
              key={sc.scheduleId}
              schedule={sc}
              colors={c}
              busy={busy}
              onRunOnce={() =>
                void run(
                  {
                    op: "manage_schedule",
                    data: { action: "run_once", scheduleId: sc.scheduleId },
                  },
                  `已触发立即执行：${sc.name || sc.scheduleId}`,
                )
              }
              onTogglePause={() =>
                void run(
                  {
                    op: "manage_schedule",
                    data: {
                      action: sc.status === "paused" ? "resume" : "pause",
                      scheduleId: sc.scheduleId,
                    },
                  },
                  sc.status === "paused" ? "计划已恢复" : "计划已暂停",
                )
              }
              onEdit={() => {
                setEditingScheduleId(sc.scheduleId);
                setScheduleTier(sc.tier ?? "liveness");
                setSchedulePolicy(sc.notifyPolicy);
                openModal("schedule", {
                  name: sc.name,
                  cron: sc.cron,
                  timezone: sc.timezone || "Asia/Shanghai",
                  provider: sc.provider,
                  prompt: sc.prompt,
                });
              }}
              onDelete={() =>
                void run(
                  {
                    op: "manage_schedule",
                    data: { action: "delete", scheduleId: sc.scheduleId },
                  },
                  `已删除计划：${sc.name || sc.scheduleId}`,
                )
              }
              onAck={() =>
                void run(
                  {
                    op: "manage_schedule",
                    data: { action: "ack_report", scheduleId: sc.scheduleId },
                  },
                  "已确认该次巡检结果",
                )
              }
              onOpenReport={(path) =>
                workspaceLayout.open({
                  panelId: "paseo/file",
                  params: { path },
                })
              }
              onOpenAgent={
                navigation
                  ? (agentId) => navigation.openAgent({ agentId })
                  : undefined
              }
              onAddFinding={() => {
                setFindingCtx({ scheduleId: sc.scheduleId, findingId: null });
                setFindingSeverity("warning");
                openModal("finding", { category: "ops" });
              }}
              onEditFinding={(f) => {
                setFindingCtx({ scheduleId: sc.scheduleId, findingId: f.id });
                setFindingSeverity(f.severity);
                openModal("finding", {
                  category: f.category,
                  title: f.title,
                  detail: f.detail,
                  suggestion: f.suggestion,
                });
              }}
              onPromoteFinding={(f) => {
                setPromotingCtx({ scheduleId: sc.scheduleId, findingId: f.id });
                setFields({
                  source: sc.name || sc.scheduleId,
                  summary: f.detail ? `${f.title}：${f.detail}` : f.title,
                });
                setAlertSeverity(
                  f.severity === "critical" ? "critical" : "warning",
                );
                setModal("alert");
              }}
              onSetFindingStatus={(findingId, status) =>
                void run(
                  {
                    op: "manage_schedule",
                    data: {
                      action: "set_finding_status",
                      scheduleId: sc.scheduleId,
                      findingId,
                      status,
                    },
                  },
                  status === "resolved"
                    ? "发现已标记解决"
                    : status === "dismissed"
                      ? "发现已忽略"
                      : "发现已重新打开",
                )
              }
              onDeleteFinding={(findingId) =>
                void run(
                  {
                    op: "manage_schedule",
                    data: {
                      action: "delete_finding",
                      scheduleId: sc.scheduleId,
                      findingId,
                    },
                  },
                  "已删除该条发现",
                )
              }
            />
          ))}
        </SectionCard>

        {/* 6. External Audit Reports */}
        <SectionCard
          icon="ClipboardCheck"
          title="外部审计报告"
          count={s.auditFiles.length}
          colors={c}
          action={
            <ActionButton
              icon="SlidersHorizontal"
              label="配置监听路径"
              compact
              variant="secondary"
              disabled={busy}
              onPress={() =>
                openModal("auditPaths", {
                  auditPaths: s.auditPaths.join("\n"),
                })
              }
              colors={c}
            />
          }
        >
          {s.auditPaths.length > 0 && (
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
              {s.auditPaths.map((p) => (
                <Pill
                  key={p}
                  icon="Eye"
                  label={p}
                  color={c.foregroundMuted}
                  backgroundColor={c.surface0}
                  borderColor={c.border}
                />
              ))}
            </View>
          )}
          {!s.auditFiles.length && (
            <EmptyBox
              text="暂无监听到的审计报告"
              hint="点击右上角「配置监听路径」为本项目添加相对路径（例如 docs/audits/LATEST_REPORT.md）。"
              colors={c}
            />
          )}
          {s.auditFiles.map((a) => {
            const stale = Date.now() - Date.parse(a.mtimeUtc) > 4 * 3600000;
            const verdictColor =
              a.verdict === "PREMISE_ALERT"
                ? c.statusDanger
                : a.verdict === "ACTION REQUIRED"
                  ? c.statusWarning
                  : c.statusSuccess;
            return (
              <ItemCard
                key={a.path}
                colors={c}
                accentColor={a.unacked ? verdictColor : c.statusSuccess}
              >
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
                      label={a.verdict}
                      color={verdictColor}
                      backgroundColor={c.surface1}
                      borderColor={verdictColor}
                    />
                    <Text
                      style={{
                        color: c.foreground,
                        fontSize: 13,
                        fontWeight: "600",
                      }}
                    >
                      {a.path}
                    </Text>
                    <Text style={{ color: c.foregroundMuted, fontSize: 12 }}>
                      {`${formatAge(a.mtimeUtc)}前`}
                    </Text>
                    {stale && (
                      <Pill
                        icon="Clock"
                        label="超过 4 小时"
                        color={c.statusWarning}
                        backgroundColor={c.surface1}
                        borderColor={c.statusWarning}
                      />
                    )}
                  </View>

                  <View style={{ flexDirection: "row", gap: 6 }}>
                    <ActionButton
                      icon="FileText"
                      label="打开报告"
                      compact
                      variant="secondary"
                      onPress={() =>
                        workspaceLayout.open({
                          panelId: "paseo/file",
                          params: { path: a.path },
                        })
                      }
                      colors={c}
                    />
                    {a.unacked ? (
                      <ActionButton
                        icon="CheckCheck"
                        label="确认已读"
                        compact
                        variant="primary"
                        disabled={busy}
                        onPress={() =>
                          void run(
                            {
                              op: "ack_audit",
                              data: { path: a.path, sha256: a.sha256 },
                            },
                            "审计报告已确认",
                          )
                        }
                        colors={c}
                      />
                    ) : (
                      <Pill
                        icon="Check"
                        label="已处理"
                        color={c.statusSuccess}
                        backgroundColor={c.surface1}
                        borderColor={c.border}
                      />
                    )}
                  </View>
                </View>
              </ItemCard>
            );
          })}
        </SectionCard>

        {/* 7. Immutable Decisions (Tombstones) */}
        <SectionCard
          icon="Lock"
          title="已定案决策（墓碑）"
          count={activeDecisions.length}
          colors={c}
          action={
            <View style={{ flexDirection: "row", gap: 8 }}>
              {supersededDecisions.length > 0 && (
                <ActionButton
                  icon={showSupersededDecisions ? "ChevronUp" : "Archive"}
                  label={
                    showSupersededDecisions
                      ? "收起已取代"
                      : `已取代 (${supersededDecisions.length})`
                  }
                  compact
                  variant="secondary"
                  onPress={() =>
                    setShowSupersededDecisions(!showSupersededDecisions)
                  }
                  colors={c}
                />
              )}
              <ActionButton
                icon="Plus"
                label="记录决策"
                compact
                variant="secondary"
                disabled={busy}
                onPress={() => openModal("decision")}
                colors={c}
              />
            </View>
          }
        >
          {!activeDecisions.length && (
            <EmptyBox
              text="当前无生效中的定案记录"
              hint="仅将长期避坑禁令或正式证伪结论写入墓碑；被新决策取代的旧墓碑可归档折叠，永不膨胀。"
              colors={c}
            />
          )}
          {s.decisions
            .filter((d) => d.status === "proposed")
            .map((d) => (
              <ItemCard
                key={d.decisionId}
                colors={c}
                accentColor={c.statusWarning}
              >
                <View
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 6,
                    flexWrap: "wrap",
                  }}
                >
                  <Pill
                    label="大管家提议 · 未生效"
                    color={c.statusWarning}
                    backgroundColor={c.surface1}
                    borderColor={c.statusWarning}
                  />
                  <Text
                    style={{
                      color: c.foreground,
                      fontSize: 13,
                      fontWeight: "600",
                      flex: 1,
                    }}
                  >
                    {d.verdict}
                  </Text>
                </View>
                <Text style={{ color: c.foregroundMuted, fontSize: 12 }}>
                  依据：{d.evidence}
                </Text>
                <Text style={{ color: c.foreground, fontSize: 13 }}>
                  禁令：{d.ban}
                </Text>
                <View style={{ flexDirection: "row", gap: 8 }}>
                  <ActionButton
                    compact
                    icon="Check"
                    label="确认生效"
                    variant="primary"
                    disabled={busy}
                    colors={c}
                    onPress={() =>
                      void run(
                        { op: "confirm_decision", decisionId: d.decisionId },
                        "墓碑已生效",
                      )
                    }
                  />
                  <ActionButton
                    compact
                    label="驳回"
                    variant="ghost"
                    disabled={busy}
                    colors={c}
                    onPress={() =>
                      void run(
                        { op: "reject_decision", decisionId: d.decisionId },
                        "提议已驳回",
                      )
                    }
                  />
                </View>
              </ItemCard>
            ))}
          {activeDecisions.map((d) => (
            <ItemCard key={d.decisionId} colors={c}>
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
                    flex: 1,
                    flexWrap: "wrap",
                  }}
                >
                  <Pill
                    label={d.decisionId}
                    color={c.foregroundMuted}
                    backgroundColor={c.surface1}
                    borderColor={c.border}
                  />
                  <Pill
                    label={
                      d.basis === "user"
                        ? "你确认"
                        : d.basis
                          ? "有判决依据"
                          : "旧记录 · 无依据"
                    }
                    color={d.basis ? c.statusSuccess : c.statusWarning}
                    backgroundColor={c.surface1}
                    borderColor={c.border}
                  />
                  {Boolean(d.track && d.track !== "global") && (
                    <Pill
                      label={d.track}
                      color={c.accent}
                      backgroundColor={c.surface1}
                      borderColor={c.border}
                    />
                  )}
                  <Text
                    style={{
                      color: c.foreground,
                      fontSize: 14,
                      fontWeight: "700",
                      flexShrink: 1,
                    }}
                  >
                    {d.verdict}
                  </Text>
                </View>

                <ActionButton
                  icon="Archive"
                  label="标记已取代"
                  compact
                  variant="ghost"
                  disabled={busy}
                  onPress={() => {
                    setSupersedingId(d.decisionId);
                    openModal("supersede");
                  }}
                  colors={c}
                />
              </View>

              <Text
                style={{
                  color: c.foregroundMuted,
                  fontSize: 12,
                  lineHeight: 18,
                }}
              >
                {`依据：${d.evidence}`}
              </Text>

              <View
                style={{
                  flexDirection: "row",
                  alignItems: "flex-start",
                  gap: 6,
                  backgroundColor: c.surface1,
                  borderColor: c.border,
                  borderWidth: 1,
                  borderRadius: 8,
                  paddingHorizontal: 10,
                  paddingVertical: 7,
                }}
              >
                <Icon name="Ban" size={13} color={c.statusDanger} />
                <Text
                  style={{
                    color: c.foreground,
                    fontSize: 12,
                    lineHeight: 18,
                    flex: 1,
                  }}
                >
                  {`禁令：${d.ban}`}
                </Text>
              </View>
            </ItemCard>
          ))}

          {showSupersededDecisions && supersededDecisions.length > 0 && (
            <View style={{ gap: 8, marginTop: 4 }}>
              <Text
                style={{
                  color: c.foregroundMuted,
                  fontSize: 12,
                  fontWeight: "600",
                }}
              >
                已取代 / 归档决策（保留血缘，不再注入大管家上下文）
              </Text>
              {supersededDecisions
                .slice()
                .reverse()
                .map((d) => (
                  <View
                    key={d.decisionId}
                    style={{
                      backgroundColor: c.surface0,
                      borderColor: c.border,
                      borderWidth: 1,
                      borderRadius: 8,
                      padding: 10,
                      gap: 6,
                      opacity: 0.72,
                    }}
                  >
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
                          label={d.decisionId}
                          color={c.foregroundMuted}
                          backgroundColor={c.surface1}
                          borderColor={c.border}
                        />
                        <Pill
                          label={
                            d.supersededBy
                              ? `已被 ${d.supersededBy} 取代`
                              : "已取代"
                          }
                          color={c.foregroundMuted}
                          backgroundColor={c.surface1}
                          borderColor={c.border}
                        />
                        <Text
                          style={{
                            color: c.foregroundMuted,
                            fontSize: 13,
                            fontWeight: "600",
                            flexShrink: 1,
                          }}
                        >
                          {d.verdict}
                        </Text>
                      </View>
                      <ActionButton
                        icon="RotateCcw"
                        label="恢复生效"
                        compact
                        variant="ghost"
                        disabled={busy}
                        onPress={() =>
                          void run(
                            {
                              op: "restore_decision",
                              decisionId: d.decisionId,
                            },
                            `已恢复 ${d.decisionId} 为生效状态`,
                          )
                        }
                        colors={c}
                      />
                    </View>
                    {Boolean(d.supersededReason) && (
                      <Text style={{ color: c.foregroundMuted, fontSize: 11 }}>
                        {`归档说明：${d.supersededReason}`}
                      </Text>
                    )}
                    <Text style={{ color: c.foregroundMuted, fontSize: 12 }}>
                      {`原禁令：${d.ban}`}
                    </Text>
                  </View>
                ))}
            </View>
          )}
        </SectionCard>

        {/* 8. User Preferences & Dispatch Biases (Two-Tier) */}
        <SectionCard
          icon="SlidersHorizontal"
          title="大管家偏好与派单倾向"
          colors={c}
          action={
            <ActionButton
              icon="Pencil"
              label={s.projectPreferences ? "编辑本项目偏好" : "配置本项目偏好"}
              compact
              variant="secondary"
              disabled={busy}
              onPress={() =>
                openModal("preferences", {
                  preferences: s.projectPreferences || "",
                })
              }
              colors={c}
            />
          }
        >
          {!hostPreferences && !s.projectPreferences ? (
            <EmptyBox
              text="尚未配置个人偏好或派单倾向"
              hint="适合填写个人选模型习惯（如检查派 Codex、编码派 Claude）、本机环境约束或汇报偏好。作为软性参考仅注入大管家，不覆盖项目规范与硬性红线；本机全局偏好可在插件设置页配置。"
              colors={c}
            />
          ) : (
            <View style={{ gap: 10 }}>
              {Boolean(hostPreferences) && (
                <ItemCard colors={c}>
                  <View
                    style={{
                      flexDirection: "row",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 8,
                      flexWrap: "wrap",
                    }}
                  >
                    <Pill
                      icon="Server"
                      label="本机全局偏好（生效中）"
                      color={c.foregroundMuted}
                      backgroundColor={c.surface1}
                      borderColor={c.border}
                    />
                    <Text style={{ color: c.foregroundMuted, fontSize: 11 }}>
                      在插件设置页修改，对本机所有项目大管家生效
                    </Text>
                  </View>
                  <Text
                    style={{
                      color: c.foreground,
                      fontSize: 12,
                      lineHeight: 18,
                    }}
                  >
                    {hostPreferences}
                  </Text>
                </ItemCard>
              )}
              {Boolean(s.projectPreferences) ? (
                <ItemCard colors={c} accentColor={c.accent}>
                  <View
                    style={{
                      flexDirection: "row",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 8,
                      flexWrap: "wrap",
                    }}
                  >
                    <Pill
                      icon="SlidersHorizontal"
                      label="本项目补充偏好（换班自动继承）"
                      color={c.accent}
                      backgroundColor={c.surface1}
                      borderColor={c.border}
                    />
                    <ActionButton
                      icon="Trash2"
                      label="清空"
                      compact
                      variant="ghost"
                      disabled={busy}
                      onPress={() =>
                        void run(
                          { op: "set_preferences", preferences: "" },
                          "已清空本项目偏好",
                        )
                      }
                      colors={c}
                    />
                  </View>
                  <Text
                    style={{
                      color: c.foreground,
                      fontSize: 12,
                      lineHeight: 18,
                    }}
                  >
                    {s.projectPreferences}
                  </Text>
                </ItemCard>
              ) : (
                <Text style={{ color: c.foregroundMuted, fontSize: 12 }}>
                  本项目尚未填写补充偏好；当前仅继承上方本机全局偏好。
                </Text>
              )}
            </View>
          )}
        </SectionCard>

        {/* Footer Scope Bar */}
        <View
          style={{
            flexDirection: "row",
            flexWrap: "wrap",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 8,
            paddingHorizontal: 4,
            paddingBottom: 8,
          }}
        >
          <Text style={{ color: c.foregroundMuted, fontSize: 11 }}>
            {`共享作用域：${s.workspaceId}`}
          </Text>
          {Boolean(s.root) && (
            <Text style={{ color: c.foregroundMuted, fontSize: 11 }}>
              {`项目根目录：${s.root}`}
            </Text>
          )}
        </View>
      </View>

      {/* Modals */}
      <Modal
        title="新增 / 更新主假设"
        open={modal === "hypothesis"}
        onOpenChange={(open) => !open && setModal("")}
      >
        <Modal.Content>
          <FormField
            label="赛道（Track）"
            placeholder="例如 backend / frontend / ops"
            value={fields.track ?? ""}
            onChangeText={(v) => setFields({ ...fields, track: v })}
            colors={c}
          />
          <FormField
            label="标识（Key）"
            placeholder="例如 core-primary"
            value={fields.key ?? ""}
            onChangeText={(v) => setFields({ ...fields, key: v })}
            colors={c}
          />
          <FormField
            label="核心假设"
            placeholder="简明陈述当前押注的核心假设"
            multiline
            value={fields.claim ?? ""}
            onChangeText={(v) => setFields({ ...fields, claim: v })}
            colors={c}
          />
          <FormField
            label="证伪条件（Kill Criteria）"
            placeholder="满足什么量化/实证条件即正式证伪并冻结"
            multiline
            value={fields.killCriteria ?? ""}
            onChangeText={(v) => setFields({ ...fields, killCriteria: v })}
            colors={c}
          />
          <View
            style={{
              flexDirection: "row",
              justifyContent: "flex-end",
              gap: 8,
              marginTop: 6,
            }}
          >
            <ActionButton
              label="取消"
              variant="secondary"
              onPress={() => setModal("")}
              colors={c}
            />
            <ActionButton
              icon="Check"
              label="保存假设"
              variant="primary"
              disabled={busy}
              onPress={() =>
                void run({
                  op: "manage_hypothesis",
                  data: {
                    action: "set",
                    track: fields.track,
                    key: fields.key,
                    claim: fields.claim,
                    killCriteria: fields.killCriteria,
                  },
                })
              }
              colors={c}
            />
          </View>
        </Modal.Content>
      </Modal>

      <Modal
        title="新增红牌告警"
        open={modal === "alert"}
        onOpenChange={(open) => !open && setModal("")}
      >
        <Modal.Content>
          <View style={{ gap: 6 }}>
            <Text
              style={{ color: c.foreground, fontSize: 13, fontWeight: "600" }}
            >
              严重等级
            </Text>
            <View style={{ flexDirection: "row", gap: 8 }}>
              {(
                [
                  ["critical", "严重（Critical）", c.statusDanger],
                  ["warning", "警告（Warning）", c.statusWarning],
                ] as const
              ).map(([sev, label, tone]) => {
                const selected = alertSeverity === sev;
                return (
                  <Pressable
                    key={sev}
                    accessibilityRole="button"
                    onPress={() => setAlertSeverity(sev)}
                    style={{
                      flex: 1,
                      paddingVertical: 8,
                      paddingHorizontal: 12,
                      borderRadius: 8,
                      borderWidth: 1,
                      borderColor: selected ? tone : c.border,
                      backgroundColor: selected ? c.surface2 : c.surface0,
                      alignItems: "center",
                    }}
                  >
                    <Text
                      style={{
                        color: selected ? tone : c.foregroundMuted,
                        fontSize: 13,
                        fontWeight: selected ? "700" : "500",
                      }}
                    >
                      {label}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          </View>
          <FormField
            label="红牌编号（可选）"
            placeholder="例如 ALERT-API-LATENCY，留空自动生成"
            value={fields.alertId ?? ""}
            onChangeText={(v) => setFields({ ...fields, alertId: v })}
            colors={c}
          />
          <FormField
            label="来源"
            placeholder="例如 audit-daily / ops / manual"
            value={fields.source ?? ""}
            onChangeText={(v) => setFields({ ...fields, source: v })}
            colors={c}
          />
          <FormField
            label="问题描述"
            placeholder="清晰描述阻塞风险与必须满足的闭环条件"
            multiline
            value={fields.summary ?? ""}
            onChangeText={(v) => setFields({ ...fields, summary: v })}
            colors={c}
          />
          <View
            style={{
              flexDirection: "row",
              justifyContent: "flex-end",
              gap: 8,
              marginTop: 6,
            }}
          >
            <ActionButton
              label="取消"
              variant="secondary"
              onPress={() => setModal("")}
              colors={c}
            />
            <ActionButton
              icon="ShieldAlert"
              label={promotingCtx ? "确认转为红牌" : "提交红牌"}
              variant="primary"
              disabled={busy}
              onPress={() => {
                if (promotingCtx) {
                  void run(
                    {
                      op: "manage_schedule",
                      data: {
                        action: "promote_finding",
                        scheduleId: promotingCtx.scheduleId,
                        findingId: promotingCtx.findingId,
                        severity: alertSeverity,
                        ...(fields.alertId?.trim()
                          ? { alertId: fields.alertId.trim() }
                          : {}),
                        source: fields.source,
                        summary: fields.summary,
                      },
                    },
                    "已转为红牌并关联追踪",
                  );
                } else {
                  void run(
                    {
                      op: "manage_alert",
                      data: {
                        action: "open",
                        severity: alertSeverity,
                        ...(fields.alertId?.trim()
                          ? { alertId: fields.alertId.trim() }
                          : {}),
                        source: fields.source,
                        summary: fields.summary,
                      },
                    },
                    "已开出红牌",
                  );
                }
              }}
              colors={c}
            />
          </View>
        </Modal.Content>
      </Modal>

      <Modal
        title="记录不可推翻决策（墓碑）"
        open={modal === "decision"}
        onOpenChange={(open) => !open && setModal("")}
      >
        <Modal.Content>
          <FormField
            label="赛道（可选）"
            placeholder="例如 backend / frontend / ops，留空为 global"
            value={fields.track ?? ""}
            onChangeText={(v) => setFields({ ...fields, track: v })}
            colors={c}
          />
          <FormField
            label="最终裁决"
            placeholder="例如：证伪并淘汰某方案"
            value={fields.verdict ?? ""}
            onChangeText={(v) => setFields({ ...fields, verdict: v })}
            colors={c}
          />
          <FormField
            label="实证依据"
            placeholder="给出具体报告路径与关键指标证据"
            multiline
            value={fields.evidence ?? ""}
            onChangeText={(v) => setFields({ ...fields, evidence: v })}
            colors={c}
          />
          <FormField
            label="永久禁令"
            placeholder="明确禁止重复投入的方向或操作"
            multiline
            value={fields.ban ?? ""}
            onChangeText={(v) => setFields({ ...fields, ban: v })}
            colors={c}
          />
          <FormField
            label="同时取代的旧决策编号（可选，逗号分隔）"
            placeholder="例如 DEC-2, DEC-5（旧决策将自动折叠归档）"
            value={fields.supersedes ?? ""}
            onChangeText={(v) => setFields({ ...fields, supersedes: v })}
            colors={c}
          />
          <View
            style={{
              flexDirection: "row",
              justifyContent: "flex-end",
              gap: 8,
              marginTop: 6,
            }}
          >
            <ActionButton
              label="取消"
              variant="secondary"
              onPress={() => setModal("")}
              colors={c}
            />
            <ActionButton
              icon="Lock"
              label="永久写入墓碑"
              variant="primary"
              disabled={busy}
              onPress={() =>
                void run(
                  {
                    op: "add_decision",
                    data: {
                      track: fields.track?.trim() || "global",
                      verdict: fields.verdict,
                      evidence: fields.evidence,
                      ban: fields.ban,
                      supersedes: (fields.supersedes ?? "")
                        .split(/[,，\s]+/)
                        .map((v) => v.trim())
                        .filter(Boolean),
                    },
                  },
                  "决策已永久记录",
                )
              }
              colors={c}
            />
          </View>
        </Modal.Content>
      </Modal>

      <Modal
        title={`归档决策 ${supersedingId ?? ""} 为「已取代」`}
        open={modal === "supersede" && Boolean(supersedingId)}
        onOpenChange={(open) => !open && setModal("")}
      >
        <Modal.Content>
          <Text style={{ color: c.foregroundMuted, fontSize: 13, lineHeight: 19 }}>
            归档后历史记录永久保留在「已取代」折叠区可随时查看或恢复，但不再占用大管家 `ct_get_status` 与换班简报上下文。
          </Text>
          <FormField
            label="被哪条新决策取代（可选）"
            placeholder="例如 DEC-6"
            value={fields.supersededBy ?? ""}
            onChangeText={(v) => setFields({ ...fields, supersededBy: v })}
            colors={c}
          />
          <FormField
            label="归档原因（可选）"
            placeholder="例如：已被正式切向纯微观结构的定案 DEC-6 完全覆盖"
            multiline
            value={fields.reason ?? ""}
            onChangeText={(v) => setFields({ ...fields, reason: v })}
            colors={c}
          />
          <View
            style={{
              flexDirection: "row",
              justifyContent: "flex-end",
              gap: 8,
              marginTop: 6,
            }}
          >
            <ActionButton
              label="取消"
              variant="secondary"
              onPress={() => setModal("")}
              colors={c}
            />
            <ActionButton
              icon="Archive"
              label="确认归档"
              variant="primary"
              disabled={busy || !supersedingId}
              onPress={() => {
                if (!supersedingId) return;
                void run(
                  {
                    op: "supersede_decision",
                    data: {
                      decisionId: supersedingId,
                      ...(fields.supersededBy?.trim()
                        ? { supersededBy: fields.supersededBy.trim() }
                        : {}),
                      ...(fields.reason?.trim()
                        ? { reason: fields.reason.trim() }
                        : {}),
                    },
                  },
                  `已将 ${supersedingId} 归档为已取代`,
                );
              }}
              colors={c}
            />
          </View>
        </Modal.Content>
      </Modal>

      <Modal
        title="配置本项目审计监听路径"
        open={modal === "auditPaths"}
        onOpenChange={(open) => !open && setModal("")}
      >
        <Modal.Content>
          <FormField
            label="相对路径列表（每行一条）"
            placeholder={"docs/audits/LATEST_REPORT.md\ndocs/audits/LATEST_OPS.md"}
            multiline
            value={fields.auditPaths ?? ""}
            onChangeText={(v) => setFields({ ...fields, auditPaths: v })}
            colors={c}
          />
          <View
            style={{
              flexDirection: "row",
              justifyContent: "flex-end",
              gap: 8,
              marginTop: 6,
            }}
          >
            <ActionButton
              label="取消"
              variant="secondary"
              onPress={() => setModal("")}
              colors={c}
            />
            <ActionButton
              icon="Check"
              label="保存监听路径"
              variant="primary"
              disabled={busy}
              onPress={() =>
                void run(
                  {
                    op: "set_audit_paths",
                    paths: (fields.auditPaths ?? "")
                      .split("\n")
                      .map((v) => v.trim().replace(/\\/g, "/"))
                      .filter(Boolean),
                  },
                  "监听路径已保存并触发扫描",
                )
              }
              colors={c}
            />
          </View>
        </Modal.Content>
      </Modal>
      <Modal
        title="生成交接简报并换班"
        open={modal === "rotate" && Boolean(chief)}
        onOpenChange={(open) => !open && setModal("")}
      >
        <Modal.Content>
          <Text style={{ color: c.foregroundMuted, fontSize: 13, lineHeight: 19 }}>
            新任大管家将自动继承当前模型/思考档位与权限模式，获取全量台账、最近已收官 Worker 摘要，并引导先精读项目规范文档（如 AGENTS.md）。
          </Text>
          <FormField
            label="交接备注（可选，会随简报置顶传给新大管家）"
            placeholder="例如：汇报请用大白话少堆术语；已口头授权某项发版；优先关注某赛道…"
            multiline
            value={fields.notes ?? ""}
            onChangeText={(v) => setFields({ ...fields, notes: v })}
            colors={c}
          />
          <Pressable
            accessibilityRole="button"
            onPress={() => setArchivePrevChief(!archivePrevChief)}
            style={{
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
              backgroundColor: c.surface2,
              borderColor: archivePrevChief ? c.accent : c.border,
              borderWidth: 1,
              borderRadius: 8,
              paddingHorizontal: 12,
              paddingVertical: 10,
            }}
          >
            <View style={{ flex: 1, gap: 2 }}>
              <Text style={{ color: c.foreground, fontSize: 13, fontWeight: "600" }}>
                换班后自动归档前任大管家会话
              </Text>
              <Text style={{ color: c.foregroundMuted, fontSize: 12 }}>
                开启后可减少侧边栏旧会话干扰（仍可通过历史记录回溯）
              </Text>
            </View>
            <Text
              style={{
                color: archivePrevChief ? c.accent : c.foregroundMuted,
                fontSize: 13,
                fontWeight: "700",
              }}
            >
              {archivePrevChief ? "开" : "关"}
            </Text>
          </Pressable>
          <View
            style={{
              flexDirection: "row",
              justifyContent: "flex-end",
              gap: 8,
              marginTop: 6,
            }}
          >
            <ActionButton
              label="取消"
              variant="secondary"
              onPress={() => setModal("")}
              colors={c}
            />
            <ActionButton
              icon="RefreshCw"
              label="确认换班"
              variant="primary"
              disabled={busy || !chief}
              onPress={() => {
                if (!chief) return;
                void run(
                  {
                    op: "rotate",
                    agentId: chief.agentId,
                    ...(fields.notes?.trim()
                      ? { notes: fields.notes.trim() }
                      : {}),
                    archivePrevious: archivePrevChief,
                  },
                  "已生成交接简报并切换新任大管家",
                );
              }}
              colors={c}
            />
          </View>
        </Modal.Content>
      </Modal>
      <Modal
        title={editingScheduleId ? "编辑项目定时计划" : "新建项目定时计划"}
        open={modal === "schedule"}
        onOpenChange={(open) => !open && setModal("")}
      >
        <Modal.Content>
          <View style={{ gap: 6 }}>
            <Text
              style={{ color: c.foreground, fontSize: 13, fontWeight: "600" }}
            >
              巡检层级
            </Text>
            <View style={{ flexDirection: "row", gap: 6 }}>
              {(
                [
                  ["liveness", "活性巡检"],
                  ["quality", "产出抽检"],
                  ["meta", "协作体检"],
                ] as const
              ).map(([tier, label]) => {
                const selected = scheduleTier === tier;
                return (
                  <Pressable
                    key={tier}
                    accessibilityRole="button"
                    onPress={() => {
                      setScheduleTier(tier);
                      if (!editingScheduleId) {
                        const preset = SCHEDULE_PRESETS[tier];
                        const isPresetPrompt =
                          !fields.prompt?.trim() ||
                          Object.values(SCHEDULE_PRESETS).some(
                            (p) => p.prompt === fields.prompt,
                          );
                        const isPresetName =
                          !fields.name?.trim() ||
                          Object.values(SCHEDULE_PRESETS).some(
                            (p) => p.name === fields.name,
                          );
                        setSchedulePolicy(preset.notifyPolicy);
                        setFields({
                          ...fields,
                          name: isPresetName ? preset.name : fields.name,
                          cron: preset.cron,
                          timezone: fields.timezone || "Asia/Shanghai",
                          prompt: isPresetPrompt
                            ? preset.prompt
                            : fields.prompt,
                        });
                      }
                    }}
                    style={{
                      flex: 1,
                      paddingVertical: 7,
                      paddingHorizontal: 8,
                      borderRadius: 8,
                      borderWidth: 1,
                      borderColor: selected ? c.accent : c.border,
                      backgroundColor: selected ? c.surface2 : c.surface0,
                      alignItems: "center",
                    }}
                  >
                    <Text
                      style={{
                        color: selected ? c.accent : c.foregroundMuted,
                        fontSize: 12,
                        fontWeight: selected ? "700" : "500",
                      }}
                    >
                      {label}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 8,
                flexWrap: "wrap",
              }}
            >
              <Text
                style={{
                  color: c.foregroundMuted,
                  fontSize: 11,
                  flex: 1,
                }}
              >
                {scheduleTier === "meta"
                  ? "外部监理视角：建议执行模型选择与大管家不同的模型家族，避免同源盲区"
                  : scheduleTier === "quality"
                    ? "肉眼抽检真实产出头部与边缘样本，报告原文会直接呈现在大管家对话中"
                    : "高频盯系统存活、延迟与错误率，发现异常自动路由大管家处置"}
              </Text>
              {!editingScheduleId && (
                <ActionButton
                  icon="Sparkles"
                  label="套用模板"
                  compact
                  variant="secondary"
                  onPress={() => {
                    const preset = SCHEDULE_PRESETS[scheduleTier];
                    setSchedulePolicy(preset.notifyPolicy);
                    setFields({
                      ...fields,
                      name: preset.name,
                      cron: preset.cron,
                      timezone: fields.timezone || "Asia/Shanghai",
                      prompt: preset.prompt,
                    });
                  }}
                  colors={c}
                />
              )}
            </View>
          </View>
          <FormField
            label="计划名称"
            placeholder="例如 ops-and-sanity-4h"
            value={fields.name ?? ""}
            onChangeText={(v) => setFields({ ...fields, name: v })}
            colors={c}
          />
          <FormField
            label="Cron 表达式"
            placeholder="例如 0 0,4,8,12,16,20 * * *"
            value={fields.cron ?? ""}
            onChangeText={(v) => setFields({ ...fields, cron: v })}
            colors={c}
          />
          <FormField
            label="时区（IANA）"
            placeholder="Asia/Shanghai"
            value={fields.timezone ?? ""}
            onChangeText={(v) => setFields({ ...fields, timezone: v })}
            colors={c}
          />
          <FormField
            label="执行模型（可选，留空沿用默认）"
            placeholder="例如 provider/model（留空沿用默认配置）"
            value={fields.provider ?? ""}
            onChangeText={(v) => setFields({ ...fields, provider: v })}
            colors={c}
          />
          <View style={{ gap: 6 }}>
            <Text
              style={{ color: c.foreground, fontSize: 13, fontWeight: "600" }}
            >
              通知现役大管家策略
            </Text>
            <View style={{ flexDirection: "row", gap: 6 }}>
              {(
                [
                  ["on_issue", "仅异常/失败提醒"],
                  ["always", "每次都提醒"],
                  ["off", "静默关闭"],
                ] as const
              ).map(([pol, label]) => {
                const selected = schedulePolicy === pol;
                return (
                  <Pressable
                    key={pol}
                    accessibilityRole="button"
                    onPress={() => setSchedulePolicy(pol)}
                    style={{
                      flex: 1,
                      paddingVertical: 7,
                      paddingHorizontal: 8,
                      borderRadius: 8,
                      borderWidth: 1,
                      borderColor: selected ? c.accent : c.border,
                      backgroundColor: selected ? c.surface2 : c.surface0,
                      alignItems: "center",
                    }}
                  >
                    <Text
                      style={{
                        color: selected ? c.accent : c.foregroundMuted,
                        fontSize: 12,
                        fontWeight: selected ? "700" : "500",
                      }}
                    >
                      {label}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          </View>
          <FormField
            label="巡检 / 审计任务 Prompt"
            placeholder="写清检查目标与只读红线；插件会自动向该定时 Agent 注入 ct_submit_report 汇报工具并路由给最新现役大管家"
            multiline
            value={fields.prompt ?? ""}
            onChangeText={(v) => setFields({ ...fields, prompt: v })}
            colors={c}
          />
          <View
            style={{
              flexDirection: "row",
              justifyContent: "flex-end",
              gap: 8,
              marginTop: 6,
            }}
          >
            <ActionButton
              label="取消"
              variant="secondary"
              onPress={() => setModal("")}
              colors={c}
            />
            <ActionButton
              icon="Check"
              label={editingScheduleId ? "保存修改" : "创建计划"}
              variant="primary"
              disabled={busy}
              onPress={() => {
                if (editingScheduleId) {
                  void run(
                    {
                      op: "manage_schedule",
                      data: {
                        action: "update",
                        scheduleId: editingScheduleId,
                        name: fields.name,
                        tier: scheduleTier,
                        cron: fields.cron,
                        timezone: fields.timezone || "Asia/Shanghai",
                        ...(fields.provider?.trim()
                          ? { provider: fields.provider.trim() }
                          : {}),
                        prompt: fields.prompt,
                        notifyPolicy: schedulePolicy,
                      },
                    },
                    "定时计划已更新",
                  );
                } else {
                  void run(
                    {
                      op: "manage_schedule",
                      data: {
                        action: "create",
                        name: fields.name,
                        tier: scheduleTier,
                        cron: fields.cron,
                        timezone: fields.timezone || "Asia/Shanghai",
                        ...(fields.provider?.trim()
                          ? { provider: fields.provider.trim() }
                          : {}),
                        prompt: fields.prompt,
                        notifyPolicy: schedulePolicy,
                      },
                    },
                    "定时计划已创建",
                  );
                }
              }}
              colors={c}
            />
          </View>
        </Modal.Content>
      </Modal>
      <Modal
        title={findingCtx?.findingId ? "编辑巡检发现卡片" : "添加巡检发现卡片"}
        open={modal === "finding" && Boolean(findingCtx)}
        onOpenChange={(open) => !open && setModal("")}
      >
        <Modal.Content>
          <View style={{ gap: 6 }}>
            <Text
              style={{ color: c.foreground, fontSize: 13, fontWeight: "600" }}
            >
              严重级别
            </Text>
            <View style={{ flexDirection: "row", gap: 6 }}>
              {(
                [
                  ["critical", "严重", c.statusDanger],
                  ["warning", "警告", c.statusWarning],
                  ["info", "提示", c.accent],
                ] as const
              ).map(([sev, label, tone]) => {
                const selected = findingSeverity === sev;
                return (
                  <Pressable
                    key={sev}
                    accessibilityRole="button"
                    onPress={() => setFindingSeverity(sev)}
                    style={{
                      flex: 1,
                      paddingVertical: 7,
                      paddingHorizontal: 8,
                      borderRadius: 8,
                      borderWidth: 1,
                      borderColor: selected ? tone : c.border,
                      backgroundColor: selected ? c.surface2 : c.surface0,
                      alignItems: "center",
                    }}
                  >
                    <Text
                      style={{
                        color: selected ? tone : c.foregroundMuted,
                        fontSize: 12,
                        fontWeight: selected ? "700" : "500",
                      }}
                    >
                      {label}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          </View>
          <FormField
            label="分类标签"
            placeholder="例如 ops / strategy / data / general"
            value={fields.category ?? ""}
            onChangeText={(v) => setFields({ ...fields, category: v })}
            colors={c}
          />
          <FormField
            label="问题标题（人话概括）"
            placeholder="例如：每日定时备份任务执行失败"
            value={fields.title ?? ""}
            onChangeText={(v) => setFields({ ...fields, title: v })}
            colors={c}
          />
          <FormField
            label="详细说明（背景与影响）"
            placeholder="例如：最新加密备份仍停留在昨天，已超 24 小时"
            multiline
            value={fields.detail ?? ""}
            onChangeText={(v) => setFields({ ...fields, detail: v })}
            colors={c}
          />
          <FormField
            label="建议动作"
            placeholder="例如：在终端手动执行备份脚本排查报错原因"
            multiline
            value={fields.suggestion ?? ""}
            onChangeText={(v) => setFields({ ...fields, suggestion: v })}
            colors={c}
          />
          <View
            style={{
              flexDirection: "row",
              justifyContent: "flex-end",
              gap: 8,
              marginTop: 6,
            }}
          >
            <ActionButton
              label="取消"
              variant="secondary"
              onPress={() => setModal("")}
              colors={c}
            />
            <ActionButton
              icon="Check"
              label="保存发现"
              variant="primary"
              disabled={busy || !findingCtx}
              onPress={() => {
                if (!findingCtx) return;
                void run(
                  {
                    op: "manage_schedule",
                    data: {
                      action: "upsert_finding",
                      scheduleId: findingCtx.scheduleId,
                      finding: {
                        ...(findingCtx.findingId
                          ? { id: findingCtx.findingId }
                          : {}),
                        severity: findingSeverity,
                        category: fields.category?.trim() || "general",
                        title: fields.title,
                        detail: fields.detail ?? "",
                        suggestion: fields.suggestion ?? "",
                      },
                    },
                  },
                  "巡检发现已保存",
                );
              }}
              colors={c}
            />
          </View>
        </Modal.Content>
      </Modal>
      <Modal
        title="配置本项目大管家偏好"
        open={modal === "preferences"}
        onOpenChange={(open) => !open && setModal("")}
      >
        <Modal.Content>
          <Text
            style={{
              color: c.foregroundMuted,
              fontSize: 12,
              lineHeight: 18,
            }}
          >
            仅作用于当前项目的大管家（与本机全局偏好自动叠加，换班后永久继承），作为软性参考，不覆盖项目规范、安全红线和已定案墓碑。
          </Text>
          <FormField
            label="本项目补充偏好 / 派单倾向"
            placeholder={
              "例如：\n- 本项目代码审稿和单测优先派给 Codex GPT\n- 本项目核心业务/前端编码优先派给 Claude\n- 跑测试请优先在指定环境或隔离目录执行"
            }
            multiline
            value={fields.preferences ?? ""}
            onChangeText={(v) => setFields({ ...fields, preferences: v })}
            colors={c}
          />
          <View
            style={{
              flexDirection: "row",
              justifyContent: "flex-end",
              gap: 8,
              marginTop: 6,
            }}
          >
            <ActionButton
              label="取消"
              variant="secondary"
              onPress={() => setModal("")}
              colors={c}
            />
            <ActionButton
              icon="Check"
              label="保存偏好"
              variant="primary"
              disabled={busy}
              onPress={() =>
                void run(
                  {
                    op: "set_preferences",
                    preferences: (fields.preferences ?? "").trim(),
                  },
                  "本项目偏好已保存（大管家下次检查状态或新会话生效）",
                )
              }
              colors={c}
            />
          </View>
        </Modal.Content>
      </Modal>
    </ScrollView>
  );
}

export function Panel(props: PluginWorkspacePanelProps) {
  return (
    <TowerBoard
      workspaceId={props.workspaceId}
      theme={props.theme}
      layout={props.layout}
      navigation={props.navigation}
    />
  );
}
