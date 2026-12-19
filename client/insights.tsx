import { useState } from "react";
import { Text, View } from "react-native";
import type { PluginTimelineItemProps } from "@getpaseo/plugin/client";
import type { Action, Insight, Sentinel, State } from "../shared/contracts";
import {
  ActionButton,
  EmptyBox,
  FormField,
  ItemCard,
  Pill,
  SectionCard,
  type Colors,
} from "./ui";

type Run = (action: Action, successMsg?: string) => Promise<boolean>;

const CONFIDENCE = { confident: "较确定", signs: "有迹象", guess: "仅猜测" } as const;

function Part({ label, text, colors }: { label: string; text: string; colors: Colors }) {
  return (
    <Text style={{ color: colors.foreground, fontSize: 13, lineHeight: 19 }}>
      <Text style={{ color: colors.foregroundMuted }}>{label}　</Text>
      {text}
    </Text>
  );
}

/** One insight in the four parts the user reads: conclusion, evidence, meaning, suggestion. */
export function InsightView({
  i,
  colors,
  children,
}: {
  i: Insight;
  colors: Colors;
  children?: React.ReactNode;
}) {
  return (
    <ItemCard colors={colors} accentColor={colors.accent}>
      <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
        <Text style={{ color: colors.foreground, fontSize: 14, fontWeight: "600", flexShrink: 1 }}>
          💡 {i.headline}
        </Text>
        <Pill
          label={CONFIDENCE[i.confidence]}
          color={colors.foregroundMuted}
          backgroundColor={colors.surface0}
          borderColor={colors.border}
        />
      </View>
      <Part label="看到了什么" text={i.observed} colors={colors} />
      <Part label="如果属实" text={i.implication} colors={colors} />
      <Part label="建议考虑" text={i.suggestion} colors={colors} />
      {children}
    </ItemCard>
  );
}

export function InsightTimelineItem({ item, theme }: PluginTimelineItemProps<Insight>) {
  return (
    <View style={{ paddingVertical: 6 }}>
      <InsightView i={item.data} colors={theme.colors} />
    </View>
  );
}

/** The user's inbox: what patrols thought worth a decision, with the three things to do about it. */
export function InsightSection({
  s,
  colors,
  busy,
  run,
  onOpenAgent,
}: {
  s: State;
  colors: Colors;
  busy: boolean;
  run: Run;
  onOpenAgent?: (agentId: string) => void;
}) {
  const [showDone, setShowDone] = useState(false);
  const pending = s.insights
    .filter((i) => i.status === "new" || i.status === "kept")
    .reverse();
  const done = s.insights
    .filter((i) => i.status === "adopted" || i.status === "dismissed")
    .reverse();
  if (!s.insights.length) return null;
  const decide = (i: Insight, decision: "adopt" | "keep" | "dismiss" | "reopen", msg: string) =>
    void run({ op: "decide_insight", insightId: i.insightId, decision }, msg);
  return (
    <SectionCard icon="Lightbulb" title="巡检洞见" count={pending.length} colors={colors}>
      {pending.length === 0 && (
        <EmptyBox colors={colors} text="没有待你处理的洞见。" hint="巡检每次最多提 2 条，没有就不提。" />
      )}
      {pending.map((i) => (
        <InsightView key={i.insightId} i={i} colors={colors}>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8, marginTop: 4 }}>
            <ActionButton
              compact
              icon="ArrowRight"
              label="采纳，交给大管家"
              variant="primary"
              colors={colors}
              disabled={busy}
              onPress={() => decide(i, "adopt", "已转给大管家起草契约")}
            />
            {i.status === "new" && (
              <ActionButton
                compact
                label="留着"
                colors={colors}
                disabled={busy}
                onPress={() => decide(i, "keep", "已留存")}
              />
            )}
            <ActionButton
              compact
              label="没用"
              variant="ghost"
              colors={colors}
              disabled={busy}
              onPress={() => decide(i, "dismiss", "已归档，后续巡检会避开同类")}
            />
            {i.agentId && onOpenAgent && (
              <ActionButton
                compact
                icon="MessageSquare"
                label="去巡检会话追问"
                variant="ghost"
                colors={colors}
                onPress={() => onOpenAgent(i.agentId!)}
              />
            )}
          </View>
        </InsightView>
      ))}
      {done.length > 0 && (
        <ItemCard colors={colors}>
          <ActionButton
            compact
            icon={showDone ? "ChevronUp" : "ChevronDown"}
            label={`已处理 ${done.length} 条`}
            variant="ghost"
            colors={colors}
            onPress={() => setShowDone(!showDone)}
          />
          {showDone &&
            done.slice(0, 30).map((i) => (
              <View
                key={i.insightId}
                style={{ flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap" }}
              >
                <Text style={{ color: colors.foregroundMuted, fontSize: 12, flex: 1, minWidth: 160 }}>
                  {i.status === "adopted" ? "已采纳" : "没用"} · {i.headline}
                </Text>
                <ActionButton
                  compact
                  label="放回待处理"
                  variant="ghost"
                  colors={colors}
                  disabled={busy}
                  onPress={() => decide(i, "reopen", "已放回待处理")}
                />
              </View>
            ))}
        </ItemCard>
      )}
    </SectionCard>
  );
}

type SentinelForm = {
  sentinelId?: string;
  name: string;
  command: string;
  when: Sentinel["when"];
  severity: Sentinel["severity"];
  everyMinutes: string;
  timeoutSeconds: string;
  failThreshold: string;
};
const blank: SentinelForm = {
  name: "",
  command: "",
  when: "interval",
  severity: "critical",
  everyMinutes: "60",
  timeoutSeconds: "300",
  failThreshold: "1",
};

/** Hard invariants: a command the plugin runs itself. Exit code 0 is healthy; no model is involved. */
export function SentinelSection({
  s,
  colors,
  busy,
  run,
}: {
  s: State;
  colors: Colors;
  busy: boolean;
  run: Run;
}) {
  const [form, setForm] = useState<SentinelForm | null>(null);
  const [openOutput, setOpenOutput] = useState<string | null>(null);
  const failing = s.sentinels.filter((t) => t.enabled && t.lastOk === false).length;
  const upsert = (t: Sentinel, patch: Partial<Sentinel>, msg: string) =>
    run(
      {
        op: "manage_sentinel",
        data: {
          action: "upsert",
          sentinel: {
            sentinelId: t.sentinelId,
            name: t.name,
            command: t.command,
            when: t.when,
            severity: t.severity,
            everyMinutes: t.everyMinutes,
            timeoutSeconds: t.timeoutSeconds,
            failThreshold: t.failThreshold ?? 1,
            enabled: t.enabled,
            ...patch,
          },
        },
      },
      msg,
    );
  async function save() {
    if (!form) return;
    const ok = await run(
      {
        op: "manage_sentinel",
        data: {
          action: "upsert",
          sentinel: {
            sentinelId: form.sentinelId,
            name: form.name.trim(),
            command: form.command.trim(),
            when: form.when,
            severity: form.severity,
            everyMinutes: Math.max(1, Math.round(Number(form.everyMinutes)) || 60),
            timeoutSeconds: Math.max(1, Math.round(Number(form.timeoutSeconds)) || 300),
            failThreshold: Math.min(10, Math.max(1, Math.round(Number(form.failThreshold)) || 1)),
            enabled: true,
          },
        },
      },
      "哨兵已保存",
    );
    if (ok) setForm(null);
  }
  return (
    <SectionCard
      icon="ShieldCheck"
      title="哨兵（硬指标检查）"
      count={failing || undefined}
      colors={colors}
      action={
        <ActionButton
          compact
          icon="Plus"
          label="新建哨兵"
          colors={colors}
          disabled={busy || form !== null}
          onPress={() => setForm(blank)}
        />
      }
    >
      {form && (
        <ItemCard colors={colors} accentColor={colors.accent}>
          <FormField
            label="名称"
            placeholder="例如：备份不超过 24 小时"
            value={form.name}
            onChangeText={(v) => setForm({ ...form, name: v })}
            colors={colors}
          />
          <FormField
            label="命令（退出码为 0 表示正常）"
            placeholder="例如：npm test --silent，或 ./scripts/check-backup.sh"
            value={form.command}
            onChangeText={(v) => setForm({ ...form, command: v })}
            colors={colors}
            multiline
          />
          <View style={{ flexDirection: "row", gap: 8, flexWrap: "wrap" }}>
            <ActionButton
              compact
              label="定时检查（在项目主目录运行）"
              variant={form.when === "interval" ? "primary" : "secondary"}
              colors={colors}
              onPress={() => setForm({ ...form, when: "interval" })}
            />
            <ActionButton
              compact
              label="Worker 收工时检查（不通过不能收工）"
              variant={form.when === "worker_close" ? "primary" : "secondary"}
              colors={colors}
              onPress={() => setForm({ ...form, when: "worker_close" })}
            />
          </View>
          {form.when === "interval" && (
            <View style={{ flexDirection: "row", gap: 8, flexWrap: "wrap" }}>
              <ActionButton
                compact
                label="严重：失败时通知我，并开严重红牌"
                variant={form.severity === "critical" ? "primary" : "secondary"}
                colors={colors}
                onPress={() => setForm({ ...form, severity: "critical" })}
              />
              <ActionButton
                compact
                label="警告：只告知大管家，不打扰我"
                variant={form.severity === "warning" ? "primary" : "secondary"}
                colors={colors}
                onPress={() => setForm({ ...form, severity: "warning" })}
              />
            </View>
          )}
          {form.when === "interval" && (
            <FormField
              label="间隔（分钟）"
              value={form.everyMinutes}
              onChangeText={(v) => setForm({ ...form, everyMinutes: v })}
              colors={colors}
            />
          )}
          <FormField
            label="超时（秒）"
            value={form.timeoutSeconds}
            onChangeText={(v) => setForm({ ...form, timeoutSeconds: v })}
            colors={colors}
          />
          {form.when === "interval" && (
            <FormField
              label="连续失败几次才告警（1~10，默认 1；偶发网络抖动可设 2~3）"
              value={form.failThreshold}
              onChangeText={(v) => setForm({ ...form, failThreshold: v })}
              colors={colors}
            />
          )}
          <Text style={{ color: colors.foregroundMuted, fontSize: 12, lineHeight: 17 }}>
            命令由本机的 Paseo 守护进程直接执行；大管家提议的新命令也须经你批准后才会生效。
          </Text>
          <View style={{ flexDirection: "row", gap: 8 }}>
            <ActionButton
              compact
              label="保存"
              variant="primary"
              colors={colors}
              disabled={busy || !form.name.trim() || !form.command.trim()}
              onPress={() => void save()}
            />
            <ActionButton compact label="取消" variant="ghost" colors={colors} onPress={() => setForm(null)} />
          </View>
        </ItemCard>
      )}
      {s.sentinels.length === 0 && !form && (
        <EmptyBox
          colors={colors}
          text="还没有哨兵。"
          hint="绝不能漏的硬指标放在这里：总控台按时运行你给的命令，失败就通知你并给大管家开红牌，恢复后自动关闭。不经过任何模型。"
        />
      )}
      {s.sentinels.map((t) => {
        const tone = !t.enabled
          ? colors.foregroundMuted
          : t.lastOk === false
            ? t.severity === "warning" && t.when === "interval"
              ? colors.statusWarning
              : colors.statusDanger
            : t.lastOk
              ? colors.statusSuccess
              : colors.foregroundMuted;
        const state = !t.enabled
          ? "已停用"
          : t.lastOk === false
            ? "未通过"
            : t.lastOk
              ? "通过"
              : "尚未运行";
        return (
          <ItemCard key={t.sentinelId} colors={colors} accentColor={tone}>
            <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
              <Pill label={state} color={tone} backgroundColor={colors.surface0} borderColor={tone} />
              <Text style={{ color: colors.foreground, fontSize: 13, fontWeight: "600", flexShrink: 1 }}>
                {t.name}
              </Text>
            </View>
            <Text style={{ color: colors.foregroundMuted, fontSize: 12, lineHeight: 17 }}>
              {t.when === "interval"
                ? `每 ${t.everyMinutes} 分钟 · ${t.severity === "critical" ? "严重" : "警告"}级${(t.failThreshold ?? 1) > 1 ? ` · 连续 ${t.failThreshold} 次失败告警${t.failCount ? `（已连续失败 ${t.failCount} 次）` : ""}` : ""}`
                : "Worker 收工时"}{" "}
              · {t.command}
              {t.lastRunAtUtc
                ? ` · 上次 ${t.lastRunAtUtc.slice(5, 16).replace("T", " ")} UTC`
                : ""}
              {t.failingSinceUtc
                ? ` · 自 ${t.failingSinceUtc.slice(5, 16).replace("T", " ")} UTC 起未通过`
                : ""}
            </Text>
            {t.proposedCommand ? (
              <View
                style={{
                  backgroundColor: colors.surface0,
                  borderColor: colors.accent,
                  borderWidth: 1,
                  borderRadius: 8,
                  padding: 8,
                  gap: 6,
                }}
              >
                <Text style={{ color: colors.foreground, fontSize: 12, fontWeight: "600" }}>
                  {`大管家提议更新命令${t.proposedReason ? `（${t.proposedReason}）` : ""}：`}
                </Text>
                <Text style={{ color: colors.accent, fontSize: 12, lineHeight: 17 }}>
                  {t.proposedCommand}
                </Text>
                <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
                  <ActionButton
                    compact
                    icon="Check"
                    label="批准并重跑"
                    variant="primary"
                    colors={colors}
                    disabled={busy}
                    onPress={() =>
                      void run(
                        {
                          op: "manage_sentinel",
                          data: { action: "approve_proposal", sentinelId: t.sentinelId },
                        },
                        "已批准新命令并触发检查",
                      )
                    }
                  />
                  <ActionButton
                    compact
                    label="驳回提议"
                    variant="ghost"
                    colors={colors}
                    disabled={busy}
                    onPress={() =>
                      void run(
                        {
                          op: "manage_sentinel",
                          data: { action: "reject_proposal", sentinelId: t.sentinelId },
                        },
                        "已驳回命令修改提议",
                      )
                    }
                  />
                </View>
              </View>
            ) : null}
            {openOutput === t.sentinelId && t.lastOutput ? (
              <Text
                style={{
                  color: colors.foreground,
                  backgroundColor: colors.surface0,
                  fontSize: 12,
                  lineHeight: 17,
                  padding: 8,
                  borderRadius: 6,
                }}
              >
                {t.lastOutput}
              </Text>
            ) : null}
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
              {t.when === "interval" && (
                <ActionButton
                  compact
                  icon="Play"
                  label="立即运行"
                  colors={colors}
                  disabled={busy}
                  onPress={() =>
                    void run(
                      { op: "manage_sentinel", data: { action: "run", sentinelId: t.sentinelId } },
                      "已运行",
                    )
                  }
                />
              )}
              {t.lastOutput ? (
                <ActionButton
                  compact
                  label={openOutput === t.sentinelId ? "收起输出" : "查看输出"}
                  variant="ghost"
                  colors={colors}
                  onPress={() => setOpenOutput(openOutput === t.sentinelId ? null : t.sentinelId)}
                />
              ) : null}
              <ActionButton
                compact
                label="编辑"
                variant="ghost"
                colors={colors}
                disabled={busy || form !== null}
                onPress={() =>
                  setForm({
                    sentinelId: t.sentinelId,
                    name: t.name,
                    command: t.command,
                    when: t.when,
                    severity: t.severity,
                    everyMinutes: String(t.everyMinutes),
                    timeoutSeconds: String(t.timeoutSeconds),
                    failThreshold: String(t.failThreshold ?? 1),
                  })
                }
              />
              <ActionButton
                compact
                label={t.enabled ? "停用" : "启用"}
                variant="ghost"
                colors={colors}
                disabled={busy}
                onPress={() => void upsert(t, { enabled: !t.enabled }, t.enabled ? "已停用" : "已启用")}
              />
              <ActionButton
                compact
                label="删除"
                variant="ghost"
                colors={colors}
                disabled={busy}
                onPress={() =>
                  void run(
                    { op: "manage_sentinel", data: { action: "delete", sentinelId: t.sentinelId } },
                    "哨兵已删除",
                  )
                }
              />
            </View>
          </ItemCard>
        );
      })}
    </SectionCard>
  );
}
