import { useState } from "react";
import { Text, View, Pressable } from "react-native";
import { useRpc, type PluginTimelineItemProps } from "@getpaseo/plugin/client";
import {
  control,
  type DraftCard,
  type Action,
  type Contract,
  type ContractFields,
  type RepoState,
  type State,
  type Tier,
  type Verdict,
} from "../shared/contracts";
import { computeSignals } from "../shared/signals";
import {
  ActionButton,
  EmptyBox,
  FormField,
  ItemCard,
  Pill,
  SectionCard,
  type Colors,
} from "./ui";

// The intent contract is the one thing only the user writes. This file is its form,
// the verdicts measured against it, and the repository status the harness maintains.

type Run = (action: Action, successMsg?: string) => Promise<boolean>;
type EvidenceRow = { id?: string; text: string; noopFails: boolean };
type Form = {
  track: string;
  goal: string;
  boundary: string;
  evidence: EvidenceRow[];
  redLines: string;
  tier: Tier;
};

const TIERS: { value: Tier; label: string; hint: string }[] = [
  { value: "low", label: "低", hint: "只验目标与红线，其余都是观察项" },
  { value: "mid", label: "中", hint: "验目标、声称、边界内缺陷、红线" },
  { value: "high", label: "高", hint: "同上，并允许对抗性挑战" },
];

function toForm(track: string, f: ContractFields | null): Form {
  return {
    track,
    goal: f?.goal ?? "",
    boundary: f?.boundary ?? "",
    evidence: f?.evidence.length
      ? f.evidence.map((e) => ({ ...e }))
      : [{ text: "", noopFails: true }],
    redLines: f?.redLines.join("\n") ?? "",
    tier: f?.tier ?? "mid",
  };
}

function fromForm(form: Form) {
  return {
    goal: form.goal,
    boundary: form.boundary,
    evidence: form.evidence
      .filter((e) => e.text.trim())
      .map((e) => ({ id: e.id, text: e.text.trim(), noopFails: e.noopFails })),
    redLines: form.redLines
      .split("\n")
      .map((r) => r.trim())
      .filter(Boolean),
    tier: form.tier,
  };
}

/** Mirrors the server's lock rule so the user sees why a lock would be refused. */
function blockers(form: Form) {
  const out: string[] = [];
  if (!form.track.trim()) out.push("轨道名为空");
  if (!form.goal.trim()) out.push("目标为空");
  if (!form.boundary.trim()) out.push("使用边界为空");
  const ev = form.evidence.filter((e) => e.text.trim());
  if (!ev.length) out.push("至少一条成功证据");
  else if (!ev.some((e) => e.noopFails))
    out.push("至少一条证据要勾选「什么都不改时不成立」");
  return out;
}

function overallColor(overall: Verdict["overall"], c: Colors) {
  return overall === "PASS"
    ? c.statusSuccess
    : overall === "FAIL"
      ? c.statusDanger
      : c.statusWarning;
}

function Label({ text, colors }: { text: string; colors: Colors }) {
  return (
    <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>{text}</Text>
  );
}

function Body({ text, colors }: { text: string; colors: Colors }) {
  return (
    <Text style={{ color: colors.foreground, fontSize: 13, lineHeight: 19 }}>
      {text}
    </Text>
  );
}

function Check({
  on,
  label,
  onPress,
  colors,
}: {
  on: boolean;
  label: string;
  onPress: () => void;
  colors: Colors;
}) {
  return (
    <Pressable
      accessibilityRole="checkbox"
      accessibilityState={{ checked: on }}
      accessibilityLabel={label}
      onPress={onPress}
      style={{ flexDirection: "row", alignItems: "center", gap: 6 }}
    >
      <View
        style={{
          width: 16,
          height: 16,
          borderRadius: 4,
          borderWidth: 1,
          borderColor: on ? colors.accent : colors.border,
          backgroundColor: on ? colors.accent : "transparent",
        }}
      />
      <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>
        {label}
      </Text>
    </Pressable>
  );
}

export function VerdictView({ v, colors }: { v: Verdict; colors: Colors }) {
  const color = overallColor(v.overall, colors);
  const observations = v.findings.filter((f) => !f.blocking);
  const mark = { pass: "✓", fail: "✗", not_tested: "?" } as const;
  return (
    <ItemCard colors={colors} accentColor={color}>
      <View
        style={{
          flexDirection: "row",
          flexWrap: "wrap",
          alignItems: "center",
          gap: 8,
        }}
      >
        <Pill label={v.overall} color={color} backgroundColor={colors.surface0} borderColor={color} />
        <Text style={{ color: colors.foreground, fontSize: 13, fontWeight: "600" }}>
          {v.track} · 契约第 {v.revision} 版 · 第 {v.attempt} 次
          {v.kind === "challenge" ? "挑战" : "验收"}
        </Text>
        {v.postFailRevision && (
          <Pill
            label="契约为未通过后修订"
            color={colors.statusWarning}
            backgroundColor={colors.surface0}
            borderColor={colors.statusWarning}
          />
        )}
      </View>
      <Label
        colors={colors}
        text={`审查者 ${v.reviewerProvider ?? "未知来源"} · 对象 ${v.subject.commit ? "提交 " + v.subject.commit.slice(0, 10) : "未指明提交"} · ${v.submittedAtUtc.slice(0, 16).replace("T", " ")} UTC`}
      />
      {v.criteria.map((cr) => (
        <View key={cr.evidenceId} style={{ gap: 2 }}>
          <Text
            style={{
              color:
                cr.result === "pass"
                  ? colors.foreground
                  : cr.result === "fail"
                    ? colors.statusDanger
                    : colors.statusWarning,
              fontSize: 13,
            }}
          >
            {mark[cr.result]} {cr.evidenceId} {cr.text}
          </Text>
          {(cr.measured || cr.baseline) && (
            <Label
              colors={colors}
              text={[
                cr.measured && `实测 ${cr.measured}`,
                cr.baseline && `什么都不改 ${cr.baseline}`,
              ]
                .filter(Boolean)
                .join(" ｜ ")}
            />
          )}
        </View>
      ))}
      {v.reasons.length > 0 && (
        <View style={{ gap: 2 }}>
          {v.reasons.map((r, i) => (
            <Text key={i} style={{ color, fontSize: 12 }}>
              · {r}
            </Text>
          ))}
        </View>
      )}
      {v.summary !== "" && <Label colors={colors} text={`审查者说明：${v.summary}`} />}
      {observations.length > 0 && (
        <Label
          colors={colors}
          text={`观察项 ${observations.length} 条（未关联契约，不构成阻断）：${observations.map((f) => f.title).join("；")}`}
        />
      )}
    </ItemCard>
  );
}

/** The verdict as it appears in the Chief's conversation, drawn from the stored record. */
export function VerdictTimelineItem({ item, theme }: PluginTimelineItemProps<Verdict>) {
  return (
    <View style={{ paddingVertical: 6 }}>
      <VerdictView v={item.data} colors={theme.colors} />
    </View>
  );
}

/** The full draft, in the conversation where the user is, with the one control that makes it binding. */
export function DraftTimelineItem({ item, theme }: PluginTimelineItemProps<DraftCard>) {
  const c = theme.colors;
  const d = item.data;
  const call = useRpc(control);
  const [status, setStatus] = useState<"idle" | "busy" | "done" | "gone">("idle");
  const [error, setError] = useState("");
  const prev = d.previous;
  const prevEvidence = new Set((prev?.evidence ?? []).map((e) => e.text));
  const prevLines = new Set(prev?.redLines ?? []);
  const mark = (changed: boolean) => (prev && changed ? "〔改〕" : "");
  const act = async (action: Action, next: "done" | "gone") => {
    setStatus("busy");
    setError("");
    try {
      await call({ workspaceId: d.workspaceId, action });
      setStatus(next);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setStatus("idle");
    }
  };
  const tier = TIERS.find((x) => x.value === d.fields.tier)?.label ?? d.fields.tier;
  return (
    <View style={{ paddingVertical: 6 }}>
      <ItemCard colors={c} accentColor={status === "done" ? c.statusSuccess : c.statusWarning}>
        <Text style={{ color: c.foreground, fontSize: 15, fontWeight: "700" }}>
          {`契约草稿 · ${d.track}${prev ? ` · 拟替换第 ${d.revision} 版` : ""}`}
        </Text>
        {d.note !== "" && <Label colors={c} text={`大管家的理由：${d.note}`} />}
        <Label colors={c} text={`目标 ${mark(prev?.goal !== d.fields.goal)}`} />
        <DraftText colors={c} text={d.fields.goal} />
        <Label colors={c} text={`使用边界 ${mark(prev?.boundary !== d.fields.boundary)}`} />
        <DraftText colors={c} text={d.fields.boundary} />
        <Label colors={c} text="成功证据" />
        {d.fields.evidence.map((e) => (
          <DraftText
            key={e.id}
            colors={c}
            text={`${mark(!prevEvidence.has(e.text))}${e.id}  ${e.text}${e.noopFails ? "（什么都不改时不成立）" : ""}`}
          />
        ))}
        {prev &&
          prev.evidence
            .filter((e) => !d.fields.evidence.some((x) => x.text === e.text))
            .map((e) => (
              <Text
                key={"del-" + e.id}
                style={{ color: c.foregroundMuted, fontSize: 14, lineHeight: 21, textDecorationLine: "line-through" }}
              >
                {`〔删〕${e.text}`}
              </Text>
            ))}
        <Label colors={c} text="红线" />
        {d.fields.redLines.length ? (
          d.fields.redLines.map((r) => (
            <DraftText key={r} colors={c} text={`${mark(!prevLines.has(r))}${r}`} />
          ))
        ) : (
          <DraftText colors={c} text="未列" />
        )}
        <Label colors={c} text={`档位 ${mark(prev?.tier !== d.fields.tier)}${tier}`} />
        {status === "done" ? (
          <Text style={{ color: c.statusSuccess, fontSize: 14, fontWeight: "600" }}>
            已生效，大管家已收到通知
          </Text>
        ) : status === "gone" ? (
          <Text style={{ color: c.foregroundMuted, fontSize: 14 }}>草稿已丢弃</Text>
        ) : (
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
            <ActionButton
              label="契约生效"
              icon="Check"
              variant="primary"
              colors={c}
              disabled={status === "busy"}
              onPress={() =>
                void act({ op: "lock_contract", track: d.track, expect: d.stamp }, "done")
              }
            />
            <ActionButton
              label="不采纳"
              variant="ghost"
              colors={c}
              disabled={status === "busy"}
              onPress={() => void act({ op: "discard_draft", track: d.track }, "gone")}
            />
          </View>
        )}
        {error !== "" && (
          <Text style={{ color: c.statusDanger, fontSize: 13 }}>{error}</Text>
        )}
        <Label
          colors={c}
          text="也可以在输入框输入 /lock 让它生效。想改内容就直接告诉大管家，它会重新出一张卡片。"
        />
      </ItemCard>
    </View>
  );
}

function DraftText({ text, colors }: { text: string; colors: Colors }) {
  return (
    <Text style={{ color: colors.foreground, fontSize: 14, lineHeight: 21 }}>{text}</Text>
  );
}

function RepoLine({ repo, colors }: { repo: RepoState; colors: Colors }) {
  const problems = [
    repo.error && `检查失败：${repo.error}`,
    repo.behind > 0 && `落后 ${repo.defaultBranch} ${repo.behind} 个提交`,
    repo.dirty > 0 && `${repo.dirty} 处未提交改动`,
    repo.ahead > 0 && `${repo.ahead} 个提交未推送`,
  ].filter(Boolean) as string[];
  const blocked = repo.behind > 0 && (repo.dirty > 0 || repo.ahead > 0);
  const color = repo.error
    ? colors.statusDanger
    : problems.length
      ? colors.statusWarning
      : colors.statusSuccess;
  return (
    <ItemCard colors={colors} accentColor={color}>
      <Text style={{ color: colors.foreground, fontSize: 13, fontWeight: "600" }}>
        主目录 · {repo.branch || "未在分支上"}
        {problems.length ? " · " + problems.join("，") : ` · 与 ${repo.defaultBranch || "远端"} 一致`}
      </Text>
      <Label
        colors={colors}
        text={
          (blocked
            ? "有本地改动，插件不会自动同步，需要你处理（提交、暂存或移走）。"
            : repo.lastSyncResult
              ? `${repo.lastSyncResult}（${repo.lastSyncAtUtc?.slice(0, 16).replace("T", " ")} UTC）。`
              : "") + ` 上次检查 ${repo.checkedAtUtc.slice(11, 16)} UTC`
        }
      />
    </ItemCard>
  );
}

function ContractCard({
  contract,
  verdicts,
  colors,
  busy,
  run,
  onEdit,
  reviewers,
  suggestedCommit,
  onOpenAgent,
}: {
  reviewers: State["reviewers"];
  suggestedCommit: string;
  onOpenAgent?: (agentId: string) => void;
  contract: Contract;
  verdicts: Verdict[];
  colors: Colors;
  busy: boolean;
  run: Run;
  onEdit: (form: Form) => void;
}) {
  const [showAll, setShowAll] = useState(false);
  // Collapsed by default: on a phone the full text pushes the buttons and the verdict off screen.
  const [open, setOpen] = useState(false);
  const [review, setReview] = useState<{ commit: string; provider: string } | null>(null);
  const pending = reviewers.filter((r) => !r.verdictId);
  const f = contract.locked;
  const draft = contract.draft;
  const accent = contract.halted
    ? colors.statusDanger
    : f
      ? colors.statusSuccess
      : colors.statusWarning;
  const tierLabel = (t: Tier) => TIERS.find((x) => x.value === t)!.label;
  const shown = showAll ? [...verdicts].reverse() : verdicts.slice(-1);
  return (
    <ItemCard colors={colors} accentColor={accent}>
      <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
        <Text style={{ color: colors.foreground, fontSize: 14, fontWeight: "700" }}>
          {contract.track}
        </Text>
        {f ? (
          <Pill
            label={`已锁定 · 第 ${contract.revision} 版 · 档位${tierLabel(f.tier)}`}
            color={colors.statusSuccess}
            backgroundColor={colors.surface0}
            borderColor={colors.statusSuccess}
          />
        ) : (
          <Pill
            label="未锁定 · 不能派单"
            color={colors.statusWarning}
            backgroundColor={colors.surface0}
            borderColor={colors.statusWarning}
          />
        )}
        {contract.postFailRevision && (
          <Pill
            label="未通过后修订"
            color={colors.statusWarning}
            backgroundColor={colors.surface0}
            borderColor={colors.statusWarning}
          />
        )}
        {contract.halted && (
          <Pill
            label={`连续 ${contract.failStreak} 次未通过 · 派单已暂停`}
            color={colors.statusDanger}
            backgroundColor={colors.surface0}
            borderColor={colors.statusDanger}
          />
        )}
        {f && (
          <Label
            colors={colors}
            text={`已验收 ${contract.attempts} 次 · 历史版本 ${contract.history.length}`}
          />
        )}
      </View>
      {f && !open && (
        <Text
          numberOfLines={2}
          style={{ color: colors.foreground, fontSize: 13, lineHeight: 19 }}
        >
          {f.goal}
        </Text>
      )}
      {f && open && (
        <View style={{ gap: 6 }}>
          <Label colors={colors} text="目标" />
          <Body colors={colors} text={f.goal} />
          <Label colors={colors} text="使用边界" />
          <Body colors={colors} text={f.boundary} />
          <Label colors={colors} text="成功证据" />
          {f.evidence.map((e) => (
            <Body
              key={e.id}
              colors={colors}
              text={`${e.id}  ${e.text}${e.noopFails ? "  （什么都不改时不成立）" : ""}`}
            />
          ))}
          <Label colors={colors} text="红线" />
          <Body colors={colors} text={f.redLines.length ? f.redLines.join("；") : "未列"} />
        </View>
      )}
      {draft && (
        <View
          style={{
            borderColor: colors.statusWarning,
            borderWidth: 1,
            borderRadius: 8,
            padding: 10,
            gap: 4,
          }}
        >
          <Text style={{ color: colors.statusWarning, fontSize: 12, fontWeight: "600" }}>
            {contract.draftBy === "user" ? "你的草稿" : "大管家提出的草稿"}
            {f ? "（修订提议，尚未生效）" : "（尚未生效）"}
          </Text>
          {contract.draftNote !== "" && (
            <Label colors={colors} text={`理由：${contract.draftNote}`} />
          )}
          <Body colors={colors} text={`目标：${draft.goal || "（空）"}`} />
          <Body colors={colors} text={`使用边界：${draft.boundary || "（空）"}`} />
          {draft.evidence.map((e) => (
            <Body
              key={e.id}
              colors={colors}
              text={`${e.id}  ${e.text}${e.noopFails ? "  （什么都不改时不成立）" : ""}`}
            />
          ))}
          <Body
            colors={colors}
            text={`红线：${draft.redLines.join("；") || "未列"} · 档位${tierLabel(draft.tier)}`}
          />
        </View>
      )}
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
        <ActionButton
          compact
          icon="Pencil"
          label={draft ? "审阅并锁定草稿" : "修订"}
          variant={draft ? "primary" : "secondary"}
          colors={colors}
          disabled={busy}
          onPress={() => onEdit(toForm(contract.track, draft ?? f))}
        />
        {draft && (
          <ActionButton
            compact
            label="丢弃草稿"
            variant="ghost"
            colors={colors}
            disabled={busy}
            onPress={() => void run({ op: "discard_draft", track: contract.track }, "草稿已丢弃")}
          />
        )}
        {f && (
          <ActionButton
            compact
            icon={open ? "ChevronUp" : "ChevronDown"}
            label={open ? "收起契约" : `展开契约（证据 ${f.evidence.length} 条）`}
            variant="ghost"
            colors={colors}
            onPress={() => setOpen(!open)}
          />
        )}
        {contract.halted && (
          <ActionButton
            compact
            icon="Play"
            label="原契约继续（不用改）"
            variant="primary"
            colors={colors}
            disabled={busy}
            onPress={() => void run({ op: "resume_contract", track: contract.track }, "已恢复派单")}
          />
        )}
        {f && !contract.halted && !review && (
          <ActionButton
            compact
            icon="ScanSearch"
            label="发起审查"
            colors={colors}
            disabled={busy}
            onPress={() => setReview({ commit: suggestedCommit, provider: "" })}
          />
        )}
        {verdicts.length > 1 && (
          <ActionButton
            compact
            label={showAll ? "只看最新判决" : `全部判决（${verdicts.length}）`}
            variant="ghost"
            colors={colors}
            onPress={() => setShowAll(!showAll)}
          />
        )}
      </View>
      {review && (
        <View
          style={{
            borderColor: colors.border,
            borderWidth: 1,
            borderRadius: 8,
            padding: 10,
            gap: 8,
          }}
        >
          <FormField
            label="待审的提交或分支"
            placeholder="提交号或分支名"
            value={review.commit}
            onChangeText={(commit) => setReview({ ...review, commit })}
            colors={colors}
          />
          <FormField
            label="审查模型（留空用设置里的默认审查模型）"
            placeholder="例如 codex/gpt-5.4，须与执行者不同来源"
            value={review.provider}
            onChangeText={(provider) => setReview({ ...review, provider })}
            colors={colors}
          />
          <Label
            colors={colors}
            text="任务书由总控台按这份契约生成，你和大管家都不用写。"
          />
          <View style={{ flexDirection: "row", gap: 8 }}>
            <ActionButton
              compact
              label="派出审查者"
              variant="primary"
              colors={colors}
              disabled={busy || !review.commit.trim()}
              onPress={async () => {
                const ok = await run(
                  {
                    op: "request_review",
                    data: {
                      track: contract.track,
                      kind: "acceptance",
                      commit: review.commit.trim(),
                      ...(review.provider.trim()
                        ? { provider: review.provider.trim() }
                        : {}),
                    },
                  },
                  "审查者已派出",
                );
                if (ok) setReview(null);
              }}
            />
            <ActionButton
              compact
              label="取消"
              variant="ghost"
              colors={colors}
              onPress={() => setReview(null)}
            />
          </View>
        </View>
      )}
      {pending.map((r) => {
        const minutes = Math.max(
          0,
          Math.round((Date.now() - Date.parse(r.createdAtUtc)) / 60000),
        );
        const late = minutes > 60;
        return (
          <View
            key={r.agentId}
            style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 }}
          >
            <Pill
              label={late ? "审查超时未出结论" : "审查进行中"}
              color={late ? colors.statusWarning : colors.accent}
              backgroundColor={colors.surface0}
              borderColor={late ? colors.statusWarning : colors.accent}
            />
            <Label
              colors={colors}
              text={`${r.provider || "未知模型"} · 对象 ${r.commit.slice(0, 12)} · 已 ${minutes} 分钟`}
            />
            {onOpenAgent && (
              <ActionButton
                compact
                label="打开审查会话"
                variant="ghost"
                colors={colors}
                onPress={() => onOpenAgent(r.agentId)}
              />
            )}
          </View>
        );
      })}
      {shown.map((v) => (
        <VerdictView key={v.verdictId} v={v} colors={colors} />
      ))}
    </ItemCard>
  );
}

function ContractEditor({
  form,
  setForm,
  isNew,
  colors,
  busy,
  onCancel,
  onSave,
}: {
  form: Form;
  setForm: (f: Form) => void;
  isNew: boolean;
  colors: Colors;
  busy: boolean;
  onCancel: () => void;
  onSave: (lock: boolean) => void;
}) {
  const problems = blockers(form);
  const setEvidence = (i: number, patch: Partial<EvidenceRow>) =>
    setForm({
      ...form,
      evidence: form.evidence.map((e, j) => (j === i ? { ...e, ...patch } : e)),
    });
  return (
    <ItemCard colors={colors} accentColor={colors.accent}>
      {isNew ? (
        <FormField
          label="轨道名（派单时的 track，与之对应）"
          placeholder="例如 heat-v42 / onboarding-mvp"
          value={form.track}
          onChangeText={(track) => setForm({ ...form, track })}
          colors={colors}
        />
      ) : (
        <Text style={{ color: colors.foreground, fontSize: 14, fontWeight: "700" }}>
          {form.track}
        </Text>
      )}
      <FormField
        label="目标 — 做成了，对谁有什么不同"
        placeholder="一句话。写结果，不写做法。"
        value={form.goal}
        onChangeText={(goal) => setForm({ ...form, goal })}
        colors={colors}
        multiline
      />
      <FormField
        label="使用边界 — 谁用、怎么用、什么输入算正常"
        placeholder="边界之外的情况，审查提出来也只算观察项。"
        value={form.boundary}
        onChangeText={(boundary) => setForm({ ...form, boundary })}
        colors={colors}
        multiline
      />
      <View style={{ gap: 8 }}>
        <Text style={{ color: colors.foreground, fontSize: 13, fontWeight: "600" }}>
          成功证据 — 看到什么才算成
        </Text>
        {form.evidence.map((e, i) => (
          <View key={i} style={{ gap: 6 }}>
            <FormField
              label={e.id ?? `E${i + 1}`}
              placeholder="可检验的一条：数字、行为或可演示的结果"
              value={e.text}
              onChangeText={(text) => setEvidence(i, { text })}
              colors={colors}
            />
            <View style={{ flexDirection: "row", alignItems: "center", gap: 16 }}>
              <Check
                on={e.noopFails}
                label="什么都不改时，这条不成立"
                onPress={() => setEvidence(i, { noopFails: !e.noopFails })}
                colors={colors}
              />
              {form.evidence.length > 1 && (
                <ActionButton
                  compact
                  label="删除"
                  variant="ghost"
                  colors={colors}
                  onPress={() =>
                    setForm({ ...form, evidence: form.evidence.filter((_, j) => j !== i) })
                  }
                />
              )}
            </View>
          </View>
        ))}
        <View style={{ flexDirection: "row" }}>
          <ActionButton
            compact
            icon="Plus"
            label="加一条证据"
            colors={colors}
            onPress={() =>
              setForm({ ...form, evidence: [...form.evidence, { text: "", noopFails: false }] })
            }
          />
        </View>
      </View>
      <FormField
        label="红线 — 无论如何不能发生的事（每行一条）"
        placeholder="例如：不得放宽安全阈值"
        value={form.redLines}
        onChangeText={(redLines) => setForm({ ...form, redLines })}
        colors={colors}
        multiline
      />
      <View style={{ gap: 6 }}>
        <Text style={{ color: colors.foreground, fontSize: 13, fontWeight: "600" }}>
          档位 — 出错的代价
        </Text>
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
          {TIERS.map((t) => (
            <ActionButton
              key={t.value}
              compact
              label={t.label}
              variant={form.tier === t.value ? "primary" : "secondary"}
              colors={colors}
              onPress={() => setForm({ ...form, tier: t.value })}
            />
          ))}
        </View>
        <Label colors={colors} text={TIERS.find((t) => t.value === form.tier)!.hint} />
      </View>
      {problems.length > 0 && (
        <Text style={{ color: colors.statusWarning, fontSize: 12 }}>
          还不能锁定：{problems.join("；")}
        </Text>
      )}
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
        <ActionButton
          icon="Lock"
          label="锁定生效"
          variant="primary"
          colors={colors}
          disabled={busy || problems.length > 0}
          onPress={() => onSave(true)}
        />
        <ActionButton
          label="存为草稿"
          colors={colors}
          disabled={busy || !form.track.trim()}
          onPress={() => onSave(false)}
        />
        <ActionButton label="取消" variant="ghost" colors={colors} onPress={onCancel} />
      </View>
    </ItemCard>
  );
}

export function GovernanceSection({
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
  const [form, setForm] = useState<Form | null>(null);
  const [isNew, setIsNew] = useState(false);
  const uncommitted = s.workers.filter(
    (w) => (w.status === "active" && (w.repoDirty ?? 0) > 0) || w.uncommittedAtClose,
  );
  async function save(lock: boolean) {
    if (!form) return;
    const track = form.track.trim();
    // Keep the form open when either step is refused, so nothing typed is lost.
    if (!(await run({ op: "edit_contract", track, fields: fromForm(form) }, "草稿已保存")))
      return;
    if (lock && !(await run({ op: "lock_contract", track }, "契约已锁定"))) return;
    setForm(null);
  }
  return (
    <SectionCard
      icon="FileCheck"
      title="意图契约与判决"
      count={s.contracts.length}
      colors={colors}
      action={
        <ActionButton
          compact
          icon="Plus"
          label="新建契约"
          colors={colors}
          disabled={busy || form !== null}
          onPress={() => {
            setIsNew(true);
            setForm(toForm("", null));
          }}
        />
      }
    >
      {s.repo && <RepoLine repo={s.repo} colors={colors} />}
      {uncommitted.length > 0 && (
        <ItemCard colors={colors} accentColor={colors.statusWarning}>
          <Text style={{ color: colors.foreground, fontSize: 13, fontWeight: "600" }}>
            未提交的工作 {uncommitted.length} 处
          </Text>
          {uncommitted.slice(-6).map((w) => (
            <Label
              key={w.workerId}
              colors={colors}
              text={
                w.status === "active"
                  ? `${w.track} · ${w.worktree} · ${w.repoDirty} 处改动还没提交`
                  : `${w.track} · ${w.worktree} · 关闭时留下 ${w.uncommittedAtClose} 处未提交（${w.uncommittedReason || "未说明"}）`
              }
            />
          ))}
        </ItemCard>
      )}
      {form && (
        <ContractEditor
          form={form}
          setForm={setForm}
          isNew={isNew}
          colors={colors}
          busy={busy}
          onCancel={() => setForm(null)}
          onSave={(lock) => void save(lock)}
        />
      )}
      {s.contracts.length === 0 && !form && (
        <EmptyBox
          colors={colors}
          text="还没有意图契约。"
          hint="契约由你填写并锁定：目标、使用边界、成功证据、红线、档位。大管家只能起草；锁定后，验收只对照这五项，判决原文直接显示在这里。"
        />
      )}
      {s.contracts
        .filter((c) => !form || isNew || c.track !== form.track)
        .map((c) => (
          <ContractCard
            key={c.track}
            contract={c}
            verdicts={s.verdicts.filter((v) => v.track === c.track)}
            reviewers={s.reviewers.filter((r) => r.track === c.track)}
            suggestedCommit={
              s.workers
                .filter((w) => w.track === c.track && w.deliveredCommit)
                .at(-1)?.deliveredCommit ?? ""
            }
            onOpenAgent={onOpenAgent}
            colors={colors}
            busy={busy}
            run={run}
            onEdit={(f) => {
              setIsNew(false);
              setForm(f);
            }}
          />
        ))}
    </SectionCard>
  );
}

/** Health of the collaboration itself, from the plugin's own records. */
export function SignalsSection({ s, colors }: { s: State; colors: Colors }) {
  const signals = computeSignals(s);
  if (!signals.length) return null;
  const tone = { ok: colors.statusSuccess, warn: colors.statusWarning, bad: colors.statusDanger };
  const attention = signals.filter((x) => x.level !== "ok").length;
  return (
    <SectionCard icon="Activity" title="协作健康信号" count={attention} colors={colors}>
      <Label
        colors={colors}
        text="全部由插件从自己的记录里统计，不采信任何会话的自述。右上角数字是需要留意的项数。"
      />
      {signals.map((x) => (
        <ItemCard key={x.key} colors={colors} accentColor={tone[x.level]}>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8, alignItems: "center" }}>
            <Text style={{ color: colors.foreground, fontSize: 13, fontWeight: "600" }}>
              {x.label}
            </Text>
            <Text style={{ color: tone[x.level], fontSize: 13 }}>{x.value}</Text>
          </View>
          <Label colors={colors} text={x.hint} />
        </ItemCard>
      ))}
    </SectionCard>
  );
}
