import { useState } from "react";
import { View, Text } from "react-native";
import { useSettings, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import {
  Loading,
  ScrollView,
  SettingsCard,
  SettingsInput,
  SettingsRow,
  SettingsSection,
  SettingsSwitch,
  TextInput,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { settings, configSchema, type Config } from "../shared/contracts";
import { ActionButton } from "./ui";

type SaveSettings = (values: Config) => Promise<boolean>;

export function SettingsPage(p: PluginSurfaceProps) {
  const doc = useSettings(settings);
  if (doc.status === "loading") return <Loading />;
  if (doc.status !== "ready")
    return (
      <View style={{ padding: 24 }}>
        <Text style={{ color: p.theme.colors.statusDanger }}>{doc.error}</Text>
      </View>
    );
  return (
    <Editor
      key={doc.revision}
      {...p}
      initial={doc.values}
      save={(v) => doc.save(v, doc.revision)}
      error={doc.saveError}
    />
  );
}

function Editor({
  theme,
  layout,
  initial,
  save,
  error,
}: PluginSurfaceProps & {
  initial: Config;
  save: SaveSettings;
  error: string | null;
}) {
  const toast = useToast();
  const c = theme.colors;
  const [values, set] = useState({
    maxAgeHours: String(initial.maxAgeHours),
    warnTurns: String(initial.warnTurns),
    hardTurns: String(initial.hardTurns),
    failStreakHalt: String(initial.failStreakHalt),
    maxCompacts: String(initial.maxCompacts),
    chiefPreferences: initial.chiefPreferences,
    auditPaths: initial.auditPaths.join("\n"),
    deniedCommandPatterns: initial.deniedCommandPatterns.join("\n"),
    autoRename: initial.autoRename,
    autoRotate: initial.autoRotate,
    archiveOnPass: initial.archiveOnPass,
    largeChangeFiles: String(initial.largeChangeFiles),
    largeChangeLines: String(initial.largeChangeLines),
    autoPin: initial.autoPin,
    notifyChief: initial.notifyChief,
    requireContract: initial.requireContract,
    reviewerProviderMustDiffer: initial.reviewerProviderMustDiffer,
    autoSyncMain: initial.autoSyncMain,
    forceRemoteBase: initial.forceRemoteBase,
    reviewerProvider: initial.reviewerProvider,
    reviewerModeId: initial.reviewerModeId,
  });
  const [saving, setSaving] = useState(false);

  const [customMode, setCustomMode] = useState("");
  const modeSetting = values.reviewerModeId.trim().toLowerCase();
  const reviewerModeKind =
    !modeSetting || modeSetting === "unattended"
      ? "unattended"
      : modeSetting === "default"
        ? "default"
        : "custom";
  const lines = (text: string) =>
    text
      .split("\n")
      .map((v) => v.trim())
      .filter(Boolean);

  async function submit() {
    const parsed = configSchema.safeParse({
      maxAgeHours: Number(values.maxAgeHours),
      warnTurns: Number(values.warnTurns),
      hardTurns: Number(values.hardTurns),
      maxCompacts: Number(values.maxCompacts),
      chiefPreferences: values.chiefPreferences.trim(),
      auditPaths: lines(values.auditPaths),
      deniedCommandPatterns: lines(values.deniedCommandPatterns),
      autoRename: values.autoRename,
      autoRotate: values.autoRotate,
      archiveOnPass: values.archiveOnPass,
      largeChangeFiles: Math.max(1, Math.round(Number(values.largeChangeFiles)) || 5),
      largeChangeLines: Math.max(1, Math.round(Number(values.largeChangeLines)) || 150),
      autoPin: values.autoPin,
      notifyChief: values.notifyChief,
      requireContract: values.requireContract,
      reviewerProviderMustDiffer: values.reviewerProviderMustDiffer,
      failStreakHalt: Math.max(1, Math.round(Number(values.failStreakHalt)) || 5),
      autoSyncMain: values.autoSyncMain,
      forceRemoteBase: values.forceRemoteBase,
      reviewerProvider: values.reviewerProvider.trim(),
      reviewerModeId: values.reviewerModeId.trim(),
    });
    if (!parsed.success) {
      toast.error(
        parsed.error.issues
          .map((i) => i.path.join(".") + ": " + i.message)
          .join("；"),
      );
      return;
    }
    setSaving(true);
    try {
      const ok = await save(parsed.data);
      if (ok) toast.show("总控台设置已保存", { variant: "success" });
      else toast.error("保存失败，请检查设置版本冲突");
    } finally {
      setSaving(false);
    }
  }

  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: c.surface0 }}
      contentContainerStyle={{
        padding: layout.compact ? 12 : 24,
        alignItems: "center",
      }}
    >
      <View style={{ width: "100%", maxWidth: 820, gap: 18 }}>
        <SettingsSection title="大管家偏好与派单倾向（本机全局）">
          <SettingsCard>
            <SettingsRow
              label="个人偏好与环境约束（软性参考）"
              hint="仅注入给本机所有项目的大管家，作为软性参考（不覆盖项目规范、安全红线和墓碑禁令）；可在各项目总控台再做项目级补充"
            >
              <TextInput
                multiline
                value={values.chiefPreferences}
                onChangeText={(v) => set({ ...values, chiefPreferences: v })}
                placeholder={
                  "例如：\n- 代码审查、巡检、单测优先派给 Codex GPT\n- 复杂功能实现、前端改造优先派给 Claude\n- 本机某个模型额度紧张时，轻量查询优先用省额度模型\n- 汇报时先给结论和风险，再展开细节"
                }
                placeholderTextColor={c.foregroundMuted}
                style={{
                  color: c.foreground,
                  backgroundColor: c.surface2,
                  borderColor: c.border,
                  borderWidth: 1,
                  borderRadius: 8,
                  padding: 10,
                  minHeight: 112,
                  fontSize: 13,
                  lineHeight: 20,
                  textAlignVertical: "top",
                }}
              />
            </SettingsRow>
          </SettingsCard>
        </SettingsSection>

        <SettingsSection title="大管家换班水位">
          <SettingsCard>
            <SettingsInput
              label="上下文压缩次数上限"
              hint="每次压缩后总控台会向大管家补发台账事实；达到上限才换班。对已在任的大管家，下次换班后生效"
              initialValue={values.maxCompacts}
              onChangeText={(v) => set({ ...values, maxCompacts: v })}
            />
            <SettingsSwitch
              label="达到上限后自动换班"
              hint="大管家当前回合结束后，由总控台按台账事实生成简报并换班，完成后通知你；关闭则锁定大管家并等你在面板手动换班"
              value={values.autoRotate}
              onValueChange={(v) => set({ ...values, autoRotate: v })}
            />
          </SettingsCard>
        </SettingsSection>

        <SettingsSection title="审计监听与命令红线">
          <SettingsCard>
            <SettingsRow
              label="全局默认审计监听路径"
              hint="每行一条工作区相对路径，留空关闭；推荐优先在各项目「总控台」面板按项目单独配置"
            >
              <TextInput
                multiline
                value={values.auditPaths}
                onChangeText={(v) => set({ ...values, auditPaths: v })}
                placeholder="docs/audits/LATEST_REPORT.md"
                placeholderTextColor={c.foregroundMuted}
                style={{
                  color: c.foreground,
                  backgroundColor: c.surface2,
                  borderColor: c.border,
                  borderWidth: 1,
                  borderRadius: 8,
                  padding: 10,
                  minHeight: 72,
                  fontSize: 13,
                  textAlignVertical: "top",
                }}
              />
            </SettingsRow>
            <SettingsRow
              label="默认禁止命令正则"
              hint="每行一条正则，对新建项目工作区生效"
            >
              <TextInput
                multiline
                value={values.deniedCommandPatterns}
                onChangeText={(v) =>
                  set({ ...values, deniedCommandPatterns: v })
                }
                placeholder="rm\s+-rf"
                placeholderTextColor={c.foregroundMuted}
                style={{
                  color: c.foreground,
                  backgroundColor: c.surface2,
                  borderColor: c.border,
                  borderWidth: 1,
                  borderRadius: 8,
                  padding: 10,
                  minHeight: 72,
                  fontSize: 13,
                  textAlignVertical: "top",
                }}
              />
            </SettingsRow>
          </SettingsCard>
        </SettingsSection>

        <SettingsSection title="契约与审查">
          <SettingsCard>
            <SettingsInput
              label="默认审查模型"
              hint="总控台派出审查者时使用，写法如 codex/gpt-5.4。留空则由大管家每次指定；须与执行者不同来源"
              initialValue={values.reviewerProvider}
              onChangeText={(v) => set({ ...values, reviewerProvider: v })}
            />
            <SettingsRow
              label="审查者权限模式"
              hint="免确认：审查全程不会停下来问你（Claude 用 bypassPermissions，其余模型用 full-access）。模型默认：沿用该模型自己的起始权限，可能中途等你批准。"
            >
              <View style={{ gap: 8 }}>
                <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
                  {(
                    [
                      ["unattended", "免确认（推荐）"],
                      ["default", "模型默认"],
                      ["custom", "指定模式名"],
                    ] as const
                  ).map(([key, label]) => (
                    <ActionButton
                      key={key}
                      compact
                      label={label}
                      variant={reviewerModeKind === key ? "primary" : "secondary"}
                      colors={c}
                      onPress={() =>
                        set({
                          ...values,
                          reviewerModeId:
                            key === "unattended" ? "" : key === "default" ? "default" : customMode || "auto",
                        })
                      }
                    />
                  ))}
                </View>
                {reviewerModeKind === "custom" && (
                  <TextInput
                    value={values.reviewerModeId}
                    onChangeText={(v) => {
                      setCustomMode(v);
                      set({ ...values, reviewerModeId: v });
                    }}
                    placeholder="模式名，例如 auto"
                    placeholderTextColor={c.foregroundMuted}
                    autoCapitalize="none"
                    style={{
                      color: c.foreground,
                      backgroundColor: c.surface2,
                      borderColor: c.border,
                      borderWidth: 1,
                      borderRadius: 8,
                      paddingHorizontal: 10,
                      paddingVertical: 8,
                      fontSize: 13,
                    }}
                  />
                )}
              </View>
            </SettingsRow>
            <SettingsSwitch
              label="没有锁定的契约不能派单"
              hint="关闭时：只有建了契约的轨道受约束，其余轨道照旧。开启后所有轨道都必须先由你锁定契约"
              value={values.requireContract}
              onValueChange={(v) => set({ ...values, requireContract: v })}
            />
            <SettingsSwitch
              label="验收通过后自动归档契约"
              hint="归档的契约不再进入大管家的提示词、状态与交接简报；可在总控台恢复，起草并锁定新一版也会重新启用"
              value={values.archiveOnPass}
              onValueChange={(v) => set({ ...values, archiveOnPass: v })}
            />
            <SettingsInput
              label="未验收改动的提醒线：文件数"
              hint="日常需求默认不走契约和验收。一次交付改动的文件数超过它时通知你"
              initialValue={values.largeChangeFiles}
              onChangeText={(v) => set({ ...values, largeChangeFiles: v })}
            />
            <SettingsInput
              label="未验收改动的提醒线：行数"
              hint="新增加删除的总行数超过它时通知你；只提醒，不阻止收工"
              initialValue={values.largeChangeLines}
              onChangeText={(v) => set({ ...values, largeChangeLines: v })}
            />
            <SettingsInput
              label="修复与验收最多来回几轮"
              hint="默认 5。连续这么多次未通过后该轨道暂停派单，同一位审查者也最多复验到这一轮；暂停后等你在契约卡片上点「原契约继续」或修订契约；不改契约也能继续"
              initialValue={values.failStreakHalt}
              onChangeText={(v) => set({ ...values, failStreakHalt: v })}
            />
            <SettingsSwitch
              label="审查者与执行者必须来自不同模型"
              hint="默认关闭：审查者已有独立的会话、检出和任务书。打开后，同一模型来源的会话给同轨道产出下的判决不被接受"
              value={values.reviewerProviderMustDiffer}
              onValueChange={(v) =>
                set({ ...values, reviewerProviderMustDiffer: v })
              }
            />
          </SettingsCard>
        </SettingsSection>

        <SettingsSection title="仓库卫生">
          <SettingsCard>
            <SettingsSwitch
              label="主目录自动跟进远端主干"
              hint="每 5 分钟拉取一次；仅当主目录在主干分支、没有未提交改动、没有未推送提交时才快进，否则只提示"
              value={values.autoSyncMain}
              onValueChange={(v) => set({ ...values, autoSyncMain: v })}
            />
            <SettingsSwitch
              label="新工作树从远端主干切出"
              hint="派单时写 main 会被改为 origin/main，避免从过期的本地主干开工"
              value={values.forceRemoteBase}
              onValueChange={(v) => set({ ...values, forceRemoteBase: v })}
            />
          </SettingsCard>
        </SettingsSection>

        <SettingsSection title="自动化选项">
          <SettingsCard>
            <SettingsSwitch
              label="自动置顶大管家所在工作区"
              hint="设为大管家或换班时自动在 Paseo 侧边栏置顶该工作区"
              value={values.autoPin}
              onValueChange={(v) => set({ ...values, autoPin: v })}
            />
            <SettingsSwitch
              label="自动重命名大管家会话"
              hint="设为大管家或换班时自动冠名会话标题"
              value={values.autoRename}
              onValueChange={(v) => set({ ...values, autoRename: v })}
            />
            <SettingsSwitch
              label="新审计告警自动排队提醒大管家"
              hint="监听到 PREMISE_ALERT / ACTION REQUIRED 更新时自动发消息唤醒大管家"
              value={values.notifyChief}
              onValueChange={(v) => set({ ...values, notifyChief: v })}
            />
          </SettingsCard>
        </SettingsSection>

        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "flex-end",
            gap: 12,
          }}
        >
          {Boolean(error) && (
            <Text style={{ color: c.statusDanger, fontSize: 13, flex: 1 }}>
              {error}
            </Text>
          )}
          <ActionButton
            icon="Save"
            label={saving ? "保存中…" : "保存设置"}
            variant="primary"
            disabled={saving}
            onPress={() => void submit()}
            colors={c}
          />
        </View>
      </View>
    </ScrollView>
  );
}
